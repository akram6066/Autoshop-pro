/**
 * Owner-reviewed recovery of a quarantined offline operation: the APPROVAL.
 *
 * A quarantined entry is held because nobody can prove who created it. A
 * server-verified shop OWNER may review it and approve it, one entry at a
 * time. Approving does NOT edit the original: it creates a separate recovery
 * entry (local key `recovery:<original id>`) that
 *   * is sent under the ORIGINAL operation id (wire_id), never a new one, so
 *     the server's creator-scoped idempotency decides replay vs conflict;
 *   * is stamped with the verified approving owner (never the original staff
 *     member: the original actor hint is only recorded for the audit trail);
 *   * carries the original payload verbatim.
 * The original stays quarantined, payload and markers intact, until the
 * server accepts the recovery.
 *
 * Only the four creator-scoped commands are recoverable (recoveryProtocol.ts).
 * Everything here is a LOCAL-DEVICE protection (one Dexie transaction, a
 * deterministic local key): it does not stop a second owner on another device.
 * That is the server's job (the creator-scoped RPCs raise "Sync conflict:" for
 * anyone but the creator, and /api/sync re-verifies the owner role).
 */
import { getDb } from "@/lib/db/instance";
import type { SyncCommand } from "@/types/app";
import {
  SyncNotAuthorizedError,
  assertVerifiedShopOwner,
  getAuthenticatedUserId,
  verifyShopRole,
} from "@/lib/sync/ownership";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  isRecoveryEntry,
  recoveryFacts,
  recoveryLocalKey,
  refsWithoutQueueProvider,
  unmetQueueDependencies,
  type RecoveryFacts,
  type RecoveryRefs,
  type RefKind,
  type UnmetDependency,
} from "@/lib/sync/recoveryProtocol";
import { reconcileRecoveries } from "@/lib/sync/recoveryOutcomes";

export type RecoveryErrorCode =
  | "not_found"
  | "not_held"
  | "not_recoverable"
  | "terminal_conflict"
  | "terminal_mismatch"
  | "already_in_progress"
  | "already_completed"
  | "attribution_not_confirmed"
  | "confirmation_required"
  | "dependency"
  | "verification_failed"
  | "approver_mismatch"
  | "dismiss_not_allowed";

export class RecoveryError extends Error {
  constructor(
    readonly code: RecoveryErrorCode,
    message: string,
    readonly review?: RecoveryReview,
  ) {
    super(message);
    this.name = "RecoveryError";
  }
}

export interface RecoveryConfirmation {
  /**
   * The owner confirmed that the operation will be recorded under THEIR name
   * (the original creator is unknown). Required for every approval.
   */
  acknowledgedAttribution: boolean;
  /**
   * Required when the previous attempt was blocked by a permanent failure: the
   * owner confirms the underlying cause (stock, missing data...) was fixed.
   */
  causeFixed?: boolean;
}

// ─── Review (dependencies) ────────────────────────────────────────────────────

export interface RecoveryReview {
  recoverable: boolean;
  /** Why it cannot be recovered at all. */
  reason?: string;
  facts?: RecoveryFacts;
  /** Other QUEUED work this operation needs that has not been applied yet. */
  unmetQueue: UnmetDependency[];
  /** Rows no queue entry creates and the server does not have. */
  missingRemote: Array<{ kind: RefKind; id: string }>;
  /** False when the server could not be asked (offline): approval is refused. */
  remoteChecked: boolean;
}

const REMOTE_TABLES: Record<RefKind, { table: string; shopScoped: boolean }> = {
  products: { table: "products", shopScoped: true },
  variants: { table: "product_variants", shopScoped: false },
  customers: { table: "customers", shopScoped: true },
  sales: { table: "sales", shopScoped: true },
  saleItems: { table: "sale_items", shopScoped: false },
};

async function withTimeout<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms),
    ),
  ]);
}

/**
 * Rows the operation needs that NO queue entry creates must already exist on
 * the server (read through RLS with the owner's own session, scoped to this
 * shop). Throws when the server cannot be asked.
 */
async function findMissingRemote(
  shopId: string,
  refs: RecoveryRefs,
): Promise<Array<{ kind: RefKind; id: string }>> {
  const { createClient } = await import("@/lib/supabase/client");
  // The table is chosen at run time, so the generated per-table typing does
  // not apply: use the minimal builder surface this function needs.
  type Rows = PromiseLike<{
    data: Array<{ id: string }> | null;
    error: { message: string } | null;
  }>;
  interface Loose {
    from(table: string): {
      select(cols: string): {
        in(
          col: string,
          values: string[],
        ): Rows & {
          eq(col: string, value: string): Rows;
        };
      };
    };
  }
  const client = createClient() as unknown as Loose;
  const missing: Array<{ kind: RefKind; id: string }> = [];
  for (const kind of Object.keys(refs) as RefKind[]) {
    const ids = refs[kind];
    if (ids.length === 0) continue;
    const { table, shopScoped } = REMOTE_TABLES[kind];
    const base = client.from(table).select("id").in("id", ids);
    const { data, error } = await withTimeout(
      shopScoped ? base.eq("shop_id", shopId) : base,
      8000,
    );
    if (error) throw new Error(error.message);
    const present = new Set((data ?? []).map((r) => r.id));
    for (const id of ids) if (!present.has(id)) missing.push({ kind, id });
  }
  return missing;
}

/**
 * Everything the owner must see before approving: whether the operation is
 * well formed, which queued work it waits on, and which rows are missing on
 * the server. created_at order is deliberately NOT used: a dependency counts
 * only once its entry has actually been applied.
 */
export async function reviewRecovery(
  shopId: string,
  original: SyncCommand,
): Promise<RecoveryReview> {
  const parsed = recoveryFacts(original);
  if (!parsed.ok) {
    return {
      recoverable: false,
      reason: parsed.reason,
      unmetQueue: [],
      missingRemote: [],
      remoteChecked: true,
    };
  }
  const queue = await getDb()
    .sync_queue.where("shop_id")
    .equals(shopId)
    .toArray();
  const unmetQueue = unmetQueueDependencies(original, parsed.facts.refs, queue);
  const needsServer = refsWithoutQueueProvider(
    original,
    parsed.facts.refs,
    queue,
  );

  let missingRemote: Array<{ kind: RefKind; id: string }> = [];
  let remoteChecked = true;
  try {
    missingRemote = await findMissingRemote(shopId, needsServer);
  } catch {
    remoteChecked = false;
  }
  return {
    recoverable: true,
    facts: parsed.facts,
    unmetQueue,
    missingRemote,
    remoteChecked,
  };
}

// ─── Approval ─────────────────────────────────────────────────────────────────

/**
 * May this original be (re-)approved right now? Throws RecoveryError if not.
 * Pure on its inputs so the same rules run before AND inside the transaction.
 */
function assertApprovable(
  original: SyncCommand | undefined,
  shopId: string,
  confirmation: RecoveryConfirmation,
): asserts original is SyncCommand {
  if (!original || original.shop_id !== shopId) {
    throw new RecoveryError(
      "not_found",
      "That held operation no longer exists.",
    );
  }
  if (!isQuarantinedEntry(original) || isRecoveryEntry(original)) {
    throw new RecoveryError(
      "not_held",
      "That operation is not a held operation.",
    );
  }
  if (original.recovered_at || original.recovery?.state === "completed") {
    throw new RecoveryError(
      "already_completed",
      "That operation was already recovered.",
    );
  }
  switch (original.recovery?.state) {
    case "conflict":
      throw new RecoveryError(
        "terminal_conflict",
        "The server already has this operation from a different user or shop. Recovery cannot be repeated.",
      );
    case "mismatch":
      throw new RecoveryError(
        "terminal_mismatch",
        original.recovery.error ??
          "The server already has a different operation recorded under this id. Recovery cannot be repeated.",
      );
    case "in_progress":
      throw new RecoveryError(
        "already_in_progress",
        "Recovery of this operation is already in progress.",
      );
    case "blocked":
      if (confirmation.causeFixed !== true) {
        throw new RecoveryError(
          "confirmation_required",
          "The last attempt was refused. Confirm that the cause has been fixed before approving again.",
        );
      }
      break;
    default:
      break; // held (never approved) or retryable
  }
}

/**
 * Approve ONE held operation. Throws SyncNotAuthorizedError unless the caller
 * is a server-verified owner of the shop, and RecoveryError for every other
 * refusal. Returns the local key of the new recovery entry; the caller then
 * triggers a flush (this module does not import the flush code).
 */
export async function approveRecovery(
  shopId: string,
  originalId: string,
  confirmation: RecoveryConfirmation,
): Promise<{ recoveryEntryId: string }> {
  if (confirmation.acknowledgedAttribution !== true) {
    throw new RecoveryError(
      "attribution_not_confirmed",
      "Confirm that this operation will be recorded under your name.",
    );
  }

  // Identity comes from the Auth server, never from anything stored locally.
  const verified = await verifyShopRole(shopId);
  if (!verified || verified.role !== "owner") {
    throw new SyncNotAuthorizedError(
      "Only a verified shop owner can approve held operations. Connect to the internet and try again.",
    );
  }
  const approver = verified.userId;
  // The recovery entry is only ever sent by its approver's live session.
  if ((await getAuthenticatedUserId()) !== approver) {
    throw new RecoveryError(
      "approver_mismatch",
      "Your session changed while approving. Sign in again and retry.",
    );
  }

  const db = getDb();
  await reconcileRecoveries(shopId);

  const preflight = await db.sync_queue.get(originalId);
  assertApprovable(preflight, shopId, confirmation);

  const review = await reviewRecovery(shopId, preflight);
  if (!review.recoverable) {
    throw new RecoveryError(
      "not_recoverable",
      review.reason ?? "This operation cannot be recovered.",
      review,
    );
  }
  if (!review.remoteChecked) {
    throw new RecoveryError(
      "verification_failed",
      "Could not check the server for the rows this operation needs. Connect to the internet and try again.",
      review,
    );
  }
  if (review.unmetQueue.length > 0 || review.missingRemote.length > 0) {
    throw new RecoveryError(
      "dependency",
      "This operation depends on work that has not been applied yet.",
      review,
    );
  }

  const key = recoveryLocalKey(originalId);
  const approvedAt = new Date().toISOString();

  await db.transaction("rw", db.sync_queue, async () => {
    const original = await db.sync_queue.get(originalId);
    assertApprovable(original, shopId, confirmation);
    const parsed = recoveryFacts(original);
    if (!parsed.ok) {
      throw new RecoveryError("not_recoverable", parsed.reason);
    }

    // Local-queue dependencies are re-checked against the rows as they are
    // NOW (a provider may have changed since the preflight read).
    const queue = await db.sync_queue.where("shop_id").equals(shopId).toArray();
    const unmet = unmetQueueDependencies(original, parsed.facts.refs, queue);
    if (unmet.length > 0) {
      throw new RecoveryError(
        "dependency",
        "This operation depends on work that has not been applied yet.",
        { ...review, unmetQueue: unmet },
      );
    }

    const existing = await db.sync_queue.get(key);
    if (existing && existing.status !== "failed") {
      // Never replace a live (pending / synced) recovery entry.
      throw new RecoveryError(
        "already_in_progress",
        "Recovery of this operation is already in progress.",
      );
    }

    // Built field by field: NOTHING is spread from the original, so no
    // quarantine marker (status, quarantine_reason, quarantined_from, or even
    // an empty legacy_actor_id key) can leak into a sendable entry.
    const recovery: SyncCommand = {
      id: key,
      shop_id: original.shop_id,
      command: original.command,
      payload: JSON.parse(JSON.stringify(original.payload)),
      status: "pending",
      error: null,
      attempts: 0,
      created_at: original.created_at,
      user_id: approver,
      owner_source: "session",
      wire_id: original.id,
      recovered_from: original.id,
      recovery_approved_by: approver,
      recovery_approved_at: approvedAt,
      recovery_legacy_actor_id: original.legacy_actor_id ?? null,
    };
    await db.sync_queue.put(recovery);
    await db.sync_queue.update(original.id, {
      recovery: {
        state: "in_progress",
        entry_id: key,
        approved_by: approver,
        approved_at: approvedAt,
        approvals: (original.recovery?.approvals ?? 0) + 1,
      },
    });
  });

  return { recoveryEntryId: key };
}

// ─── Clean-up ─────────────────────────────────────────────────────────────────

/**
 * Remove a FAILED recovery entry from the queue (owner only). Touches only
 * that entry: the original stays held with its recovery state, and no local
 * stock is rolled back (the optimistic rows belong to the original).
 */
export async function dismissFailedRecovery(
  shopId: string,
  recoveryEntryId: string,
): Promise<void> {
  await assertVerifiedShopOwner(shopId);
  const db = getDb();
  await reconcileRecoveries(shopId);
  await db.transaction("rw", db.sync_queue, async () => {
    const r = await db.sync_queue.get(recoveryEntryId);
    const original = r?.recovered_from
      ? await db.sync_queue.get(r.recovered_from)
      : undefined;
    const state = original?.recovery?.state;
    if (
      !r ||
      r.shop_id !== shopId ||
      !isRecoveryEntry(r) ||
      r.status !== "failed" ||
      (state !== "conflict" &&
        state !== "mismatch" &&
        state !== "blocked" &&
        state !== "retryable")
    ) {
      throw new RecoveryError(
        "dismiss_not_allowed",
        "Only a failed recovery attempt can be dismissed.",
      );
    }
    await db.sync_queue.delete(r.id);
  });
}
