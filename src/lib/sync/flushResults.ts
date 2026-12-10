/**
 * How /api/sync outcomes are written back to the local queue:
 *   markSynced            success: mark the entry + its local rows synced
 *   applyFailedResult     per-command failure: hold, retry later, or fail
 *   holdEntries           whole-batch infrastructure / auth failure
 *   failEntries           whole-batch PERMANENT refusal (not a member)
 *   countFailedAttempt    unexpected chunk error
 *
 * Every failure path is ONE read-check-write Dexie transaction
 * (updateIfUnsynced): another tab may have sent the same entry and recorded
 * success, and a late failure from the losing request must never un-sync it.
 * markSynced's status write is a transaction too, so the two cannot interleave.
 */
import { getDb } from "@/lib/db/instance";
import type { SyncCommand, SyncCommandType } from "@/types/app";
import {
  isDeterministicBusinessError,
  isTransientCommandError,
} from "@/lib/sync/syncProtocol";
import { isQuarantinedEntry } from "@/lib/sync/quarantineMarkers";
import {
  RECOVERY_ERROR_CODES,
  isRecoveryEntry,
} from "@/lib/sync/recoveryProtocol";
import { classifyMovementResult } from "@/lib/sync/movementOutcome";
import {
  applyRecoveryFailure,
  completeRecovery,
  failRecoveryEntry,
} from "@/lib/sync/recoveryOutcomes";

export const MAX_ATTEMPTS = 5;

/** One per-command result returned by /api/sync. */
export interface SyncResult {
  id: string;
  success: boolean;
  error?: string;
  transient?: boolean;
  code?: string;
}

/**
 * Commands whose success changes server stock or server-decided values (UI
 * re-fetches inventory). CREATE_VARIANTS is here because it adds stock AND
 * because the server may have replayed a legacy batch with the product's
 * price instead of the queued one: the local rows must be replaced by the
 * server's.
 */
const INVENTORY_COMMANDS = new Set<SyncCommandType>([
  "RECORD_SALE",
  "CREATE_VARIANTS",
  "TRANSFER_STOCK",
  "RECORD_STOCK_MOVEMENT",
  "RECORD_INVENTORY_MOVEMENT",
  "PROCESS_CUSTOMER_RETURN",
]);

/**
 * Current row of a queue entry, or null if it was synced, removed or
 * quarantined since this flush read it. Quarantined rows are never written
 * by the flush (never promoted back to pending).
 */
async function stillUnsynced(id: string): Promise<SyncCommand | null> {
  const current = await getDb().sync_queue.get(id);
  return current && current.status !== "synced" && !isQuarantinedEntry(current)
    ? current
    : null;
}

/**
 * Atomically: re-read the queue row and, only if it is not synced, removed or
 * quarantined, write the patch `build` derives from THAT fresh row. Read, check
 * and write are one transaction, so a success recorded by another tab can never
 * fall between them and be overwritten by a late failure. Returns whether it wrote.
 */
async function updateIfUnsynced(
  id: string,
  build: (current: SyncCommand) => Partial<SyncCommand> | null,
): Promise<boolean> {
  const db = getDb();
  return db.transaction("rw", db.sync_queue, async () => {
    const current = await db.sync_queue.get(id);
    if (
      !current ||
      current.status === "synced" ||
      isQuarantinedEntry(current)
    ) {
      return false;
    }
    const patch = build(current);
    if (!patch) return false;
    await db.sync_queue.update(id, patch as never);
    return true;
  });
}

/** An ordinary (non-recovery) inventory movement entry: the only kind that records attempts and failure kinds. */
const isMovementEntry = (e: SyncCommand): boolean =>
  e.command === "RECORD_INVENTORY_MOVEMENT" && !isRecoveryEntry(e);

/**
 * Record, BEFORE the request goes out, that these movement entries are on the
 * wire. Until a processed answer settles the attempt, it may still commit on
 * the server (lost reply, timeout, dropped connection): a discard must wait.
 */
export async function markMovementAttempts(
  entries: SyncCommand[],
): Promise<void> {
  const db = getDb();
  const now = new Date().toISOString();
  for (const e of entries) {
    if (!isMovementEntry(e)) continue;
    await db.sync_queue.update(e.id, {
      last_attempt_at: now,
      attempt_settled: false,
    });
  }
}

// ─── Success ──────────────────────────────────────────────────────────────────

/**
 * Mark an entry synced, plus the local rows it created. Returns true when
 * the command changed server stock.
 */
export async function markSynced(entry: SyncCommand): Promise<boolean> {
  const db = getDb();
  if (isRecoveryEntry(entry)) {
    // The recovery entry and its original finish together, atomically.
    await completeRecovery(entry);
  } else {
    // a transaction, like every failure write: they cannot interleave with it
    await db.transaction("rw", db.sync_queue, () =>
      db.sync_queue.update(entry.id, { status: "synced", error: null }),
    );
  }

  if (entry.command === "RECORD_SALE") {
    await markSaleRowsSynced(entry);
  } else if (
    entry.command === "RECORD_STOCK_MOVEMENT" ||
    entry.command === "RECORD_INVENTORY_MOVEMENT"
  ) {
    await markMovementRowsSynced(entry);
  }
  return INVENTORY_COMMANDS.has(entry.command);
}

/** The local sale and its OUT stock movements (same created_at). */
async function markSaleRowsSynced(entry: SyncCommand): Promise<void> {
  const db = getDb();
  const sale = entry.payload.sale as Record<string, unknown> | undefined;
  const saleId = sale?.id as string | undefined;
  if (!saleId) return;

  await db.sales.update(saleId, { synced: true });

  const items = (entry.payload.items as Record<string, unknown>[]) ?? [];
  const productIds = items.map((item) => item.product_id as string);
  const createdAt = sale?.created_at as string | undefined;
  if (productIds.length > 0 && createdAt) {
    await db.stock_movements
      .where("created_at")
      .equals(createdAt)
      .modify((m) => {
        if (productIds.includes(m.product_id)) {
          m.synced = true;
        }
      });
  }
}

/** The movement row, in whichever local table holds it. */
async function markMovementRowsSynced(entry: SyncCommand): Promise<void> {
  const db = getDb();
  const movement = entry.payload.movement as
    | Record<string, unknown>
    | undefined;
  const movementId = movement?.id as string | undefined;
  if (!movementId) return;

  if (await db.stock_movements.get(movementId)) {
    await db.stock_movements.update(movementId, { synced: true });
  }
  if (await db.inventory_movements.get(movementId)) {
    await db.inventory_movements.update(movementId, {
      synced: true,
    } as never);
  }
}

// ─── Failures ─────────────────────────────────────────────────────────────────

/**
 * Apply one per-command failure result to its queue row. `entry` is the row
 * the result was matched to (by OPERATION id, see wireIdOf): every write uses
 * its LOCAL key, which differs from the server's id for a recovery entry.
 */
export async function applyFailedResult(
  entry: SyncCommand,
  res: SyncResult,
): Promise<void> {
  const current = await stillUnsynced(entry.id);
  if (!current) return;

  // A recovery entry's failure also decides its ORIGINAL's state (conflict is
  // terminal; other permanent failures need an explicit re-approval).
  if (isRecoveryEntry(current)) {
    await applyRecoveryFailure(current, res, MAX_ATTEMPTS);
    return;
  }

  if (res.code === "owner_mismatch") {
    // Server refused: this entry belongs to another user. Hold it.
    await updateIfUnsynced(entry.id, (cur) => ({
      status: "pending",
      error: "Waiting for the user who created this to sign in",
      // the batch was refused before anything ran: that attempt is over
      ...(isMovementEntry(cur) ? { attempt_settled: true } : {}),
    }));
    return;
  }

  if (res.code === "not_authorized") {
    // The RPC refused it (42501) for this user: permanent and visible, never
    // retried automatically.
    await updateIfUnsynced(entry.id, (cur) => ({
      attempts: (cur.attempts || 0) + 1,
      status: "failed",
      error: res.error || "You are not allowed to do this in this shop.",
      ...(isMovementEntry(cur)
        ? {
            failure_kind: classifyMovementResult(res),
            attempt_settled: true, // the RPC answered: that attempt is over
          }
        : {}),
    }));
    return;
  }

  if (res.code === RECOVERY_ERROR_CODES.mismatch) {
    // The server holds a DIFFERENT operation under this id / key (same creator). Permanent
    // and visible, never retried (the same payload can only give the same answer), and the
    // queued entry is KEPT. For a movement it is an UNKNOWN outcome, never a proven refusal:
    // classifyMovementResult answers "unknown" for any result that carries a code.
    await updateIfUnsynced(entry.id, (cur) => ({
      attempts: (cur.attempts || 0) + 1,
      status: "failed",
      error:
        res.error ||
        "The server already has a different operation under this id, so this one was not applied.",
      ...(isMovementEntry(cur)
        ? {
            failure_kind: classifyMovementResult(res),
            attempt_settled: true,
          }
        : {}),
    }));
    return;
  }

  const permanent = isDeterministicBusinessError(res.error);
  if (
    !permanent &&
    (res.transient === true || isTransientCommandError(res.error))
  ) {
    // Per-command infrastructure failure (timeout, DB unavailable):
    // keep pending, do not count an attempt.
    await updateIfUnsynced(entry.id, () => ({
      status: "pending",
      error: res.error || "Temporary server error; will retry",
    }));
    return;
  }

  await updateIfUnsynced(entry.id, (cur) => {
    const attempts = (cur.attempts || 0) + 1;
    const nowFailed = permanent || attempts >= MAX_ATTEMPTS;
    return {
      attempts,
      status: nowFailed ? "failed" : "pending",
      error: res.error || "Unknown server error",
      ...(isMovementEntry(cur) && nowFailed
        ? {
            // "refused" only for a PROVEN refusal (movementOutcome.ts); retries that ran
            // out on opaque errors prove nothing about the earlier attempts
            failure_kind: permanent
              ? classifyMovementResult(res)
              : classifyMovementResult(res, { exhausted: true }),
            ...(permanent ? { attempt_settled: true } : {}),
          }
        : {}),
    };
  });
}

/** Keep entries pending without counting an attempt (infrastructure/auth). */
export async function holdEntries(
  entries: SyncCommand[],
  reason: string,
): Promise<void> {
  for (const e of entries) {
    await updateIfUnsynced(e.id, () => ({ status: "pending", error: reason }));
  }
}

/**
 * The server permanently refused the whole batch (e.g. the user is no longer
 * a member of the shop): mark the entries failed and visible so they are not
 * re-sent forever. The user (or a verified owner) decides what to do next.
 */
export async function failEntries(
  entries: SyncCommand[],
  reason: string,
): Promise<void> {
  for (const e of entries) {
    const current = await stillUnsynced(e.id);
    if (!current) continue;
    if (isRecoveryEntry(current)) {
      // Permanent refusal of the whole batch (e.g. no longer a member).
      await failRecoveryEntry(current, "blocked", reason, "not_a_member");
      continue;
    }
    await updateIfUnsynced(e.id, (cur) => ({
      attempts: (cur.attempts || 0) + 1,
      status: "failed",
      error: reason,
      // an earlier attempt may have been applied before access was revoked
      ...(isMovementEntry(cur) ? { failure_kind: "unknown" as const } : {}),
    }));
  }
}

/** Unexpected error for a whole chunk: count one attempt per entry. */
export async function countFailedAttempt(
  entries: SyncCommand[],
  error: string,
): Promise<void> {
  for (const e of entries) {
    const current = await stillUnsynced(e.id);
    if (!current) continue;
    if (
      isRecoveryEntry(current) &&
      (current.attempts || 0) + 1 >= MAX_ATTEMPTS
    ) {
      await failRecoveryEntry(current, "retryable", error, "exhausted");
      continue;
    }
    await updateIfUnsynced(e.id, (cur) => {
      const attempts = (cur.attempts || 0) + 1;
      return {
        attempts,
        status: attempts >= MAX_ATTEMPTS ? "failed" : "pending",
        error,
        // lost / unreadable replies: the server may have applied it every time
        ...(isMovementEntry(cur) && attempts >= MAX_ATTEMPTS
          ? { failure_kind: "unknown" as const }
          : {}),
      };
    });
  }
}
