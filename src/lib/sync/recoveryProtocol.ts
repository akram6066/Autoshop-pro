/**
 * Owner-reviewed recovery of quarantined queue entries: the PURE rules.
 * No Dexie, store, network or Supabase imports, so the client approval code,
 * the flush code and the /api/sync route share exactly one definition.
 *
 * Only the four commands whose RPCs have verified creator-scoped idempotency
 * (20261113170000: record_sale, record_customer_payment,
 * record_inventory_movement, process_customer_return) can be recovered. A
 * recovered operation is re-sent under its ORIGINAL id, so the server decides
 * replay (same creator) versus conflict (anyone else): the client never
 * generates a replacement id.
 */
import type { SyncCommand, SyncCommandType } from "@/types/app";
import { isUuid } from "@/lib/sync/legacyOwnership";

export const RECOVERABLE_COMMANDS = [
  "RECORD_SALE",
  "RECORD_CUSTOMER_PAYMENT",
  "RECORD_INVENTORY_MOVEMENT",
  "PROCESS_CUSTOMER_RETURN",
] as const satisfies readonly SyncCommandType[];

export type RecoverableCommand = (typeof RECOVERABLE_COMMANDS)[number];

export function isRecoverableCommand(c: unknown): c is RecoverableCommand {
  return (
    typeof c === "string" &&
    (RECOVERABLE_COMMANDS as readonly string[]).includes(c)
  );
}

// ─── Ids ──────────────────────────────────────────────────────────────────────

/** Local queue key of the recovery entry for an original entry id. */
export const recoveryLocalKey = (originalId: string) =>
  `recovery:${originalId}`;

/**
 * The id the server sees for a queue entry: the operation id. For a recovery
 * entry that is the ORIGINAL id (`wire_id`); for every other entry it is the
 * local key. Everything that talks to /api/sync, and everything that maps a
 * server result back to a queue row, must go through this.
 */
export const wireIdOf = (e: Pick<SyncCommand, "id" | "wire_id">): string =>
  e.wire_id ?? e.id;

export const isRecoveryEntry = (
  e: Pick<SyncCommand, "recovered_from">,
): boolean => typeof e.recovered_from === "string" && e.recovered_from !== "";

/**
 * A recovery attempt that FAILED (conflict, refusal, retries used up). It was
 * not applied by the server and nothing will retry it, so it must not count as
 * unsynced work, nor change displayed stock or balances: the original held
 * entry carries the reason, and the attempt only waits to be removed or
 * replaced by an explicit re-approval. A PENDING recovery entry is real work
 * that will be applied, and is treated like any pending entry.
 */
export const isFailedRecoveryEntry = (
  e: Pick<SyncCommand, "recovered_from" | "status">,
): boolean => isRecoveryEntry(e) && e.status === "failed";

// ─── Payload facts ────────────────────────────────────────────────────────────

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;
const optUuid = (v: unknown): boolean =>
  v === undefined || v === null || v === "" || isUuid(v);
const positive = (v: unknown): boolean => typeof v === "number" && v > 0;

export interface RecoveryRefs {
  products: string[];
  variants: string[];
  customers: string[];
  sales: string[];
  saleItems: string[];
}

export interface RecoveryFacts {
  command: RecoverableCommand;
  /** The operation's own id inside the payload (sale / payment / movement / return). */
  operationId: string;
  /** Rows the operation needs to exist already. */
  refs: RecoveryRefs;
}

export type FactsResult =
  | { ok: true; facts: RecoveryFacts }
  | { ok: false; reason: string };

const noRefs = (): RecoveryRefs => ({
  products: [],
  variants: [],
  customers: [],
  sales: [],
  saleItems: [],
});

const add = (list: string[], v: unknown) => {
  if (typeof v === "string" && v !== "" && !list.includes(v)) list.push(v);
};

/**
 * Is this entry safe to even offer for recovery? Strict on purpose: the
 * operation id must be a real uuid (otherwise the server cannot recognise a
 * replay), the payload must name THIS shop, and every id the operation relies
 * on must be well formed. Nothing here trusts the (client-editable) hint
 * fields: it only inspects the operation itself.
 */
export function recoveryFacts(
  entry: Pick<SyncCommand, "id" | "shop_id" | "command" | "payload">,
): FactsResult {
  const { command } = entry;
  if (!isRecoverableCommand(command)) {
    return { ok: false, reason: "This kind of operation cannot be recovered." };
  }
  if (!isUuid(entry.id)) {
    return { ok: false, reason: "The operation id is not a valid id." };
  }
  const p = asObj(entry.payload);
  if (!p) return { ok: false, reason: "The operation has no data." };
  const refs = noRefs();

  switch (command) {
    case "RECORD_SALE": {
      const sale = asObj(p.sale);
      const items = Array.isArray(p.items) ? p.items : [];
      if (!sale || !isUuid(sale.id)) {
        return { ok: false, reason: "The sale has no valid id." };
      }
      if (sale.shop_id !== entry.shop_id) {
        return { ok: false, reason: "The sale belongs to a different shop." };
      }
      if (items.length === 0) {
        return { ok: false, reason: "The sale has no items." };
      }
      if (!optUuid(sale.customer_id)) {
        return { ok: false, reason: "The sale names an invalid customer." };
      }
      add(refs.customers, sale.customer_id);
      for (const raw of items) {
        const item = asObj(raw);
        if (
          !item ||
          !isUuid(item.product_id) ||
          !optUuid(item.variant_id) ||
          !optUuid(item.id) ||
          !positive(item.quantity)
        ) {
          return { ok: false, reason: "A sale item is incomplete." };
        }
        add(refs.products, item.product_id);
        add(refs.variants, item.variant_id);
      }
      return {
        ok: true,
        facts: { command, operationId: sale.id as string, refs },
      };
    }

    case "RECORD_CUSTOMER_PAYMENT": {
      const pay = asObj(p.payment);
      if (!pay || !isUuid(pay.id)) {
        return { ok: false, reason: "The payment has no valid id." };
      }
      if (pay.shop_id !== entry.shop_id) {
        return {
          ok: false,
          reason: "The payment belongs to a different shop.",
        };
      }
      if (!isUuid(pay.customer_id) || !positive(pay.amount)) {
        return { ok: false, reason: "The payment is incomplete." };
      }
      add(refs.customers, pay.customer_id);
      return {
        ok: true,
        facts: { command, operationId: pay.id as string, refs },
      };
    }

    case "RECORD_INVENTORY_MOVEMENT": {
      const mv = asObj(p.movement);
      if (!mv || !isUuid(mv.id)) {
        return { ok: false, reason: "The stock movement has no valid id." };
      }
      if (mv.shop_id !== entry.shop_id) {
        return {
          ok: false,
          reason: "The stock movement belongs to a different shop.",
        };
      }
      if (
        !isUuid(mv.product_id) ||
        !optUuid(mv.variant_id) ||
        typeof mv.quantity !== "number" ||
        mv.quantity === 0
      ) {
        return { ok: false, reason: "The stock movement is incomplete." };
      }
      add(refs.products, mv.product_id);
      add(refs.variants, mv.variant_id);
      return {
        ok: true,
        facts: { command, operationId: mv.id as string, refs },
      };
    }

    case "PROCESS_CUSTOMER_RETURN": {
      // The handler passes `payload.return ?? payload` to the RPC.
      const ret = asObj(p.return) ?? p;
      if (!isUuid(ret.id)) {
        return { ok: false, reason: "The return has no valid id." };
      }
      if (ret.shop_id !== entry.shop_id) {
        return { ok: false, reason: "The return belongs to a different shop." };
      }
      if (
        !isUuid(ret.sale_id) ||
        !isUuid(ret.sale_item_id) ||
        !isUuid(ret.product_id) ||
        !optUuid(ret.variant_id) ||
        !optUuid(ret.customer_id) ||
        !positive(ret.quantity)
      ) {
        return { ok: false, reason: "The return is incomplete." };
      }
      add(refs.sales, ret.sale_id);
      add(refs.saleItems, ret.sale_item_id);
      add(refs.products, ret.product_id);
      add(refs.variants, ret.variant_id);
      add(refs.customers, ret.customer_id);
      return {
        ok: true,
        facts: { command, operationId: ret.id as string, refs },
      };
    }
  }
}

// ─── Dependencies ─────────────────────────────────────────────────────────────

/** Row kinds a recovered operation can depend on. */
export type RefKind = keyof RecoveryRefs;

/** Ids a QUEUED entry will create server-side when it is applied. */
export function idsCreatedBy(
  entry: Pick<SyncCommand, "command" | "payload">,
): RecoveryRefs {
  const out = noRefs();
  const p = asObj(entry.payload) ?? {};
  switch (entry.command) {
    case "MANAGE_PRODUCT":
      if (p.op === "INSERT") add(out.products, asObj(p.product)?.id);
      break;
    case "MANAGE_CUSTOMER":
      if (p.op === "INSERT") add(out.customers, asObj(p.customer)?.id);
      break;
    case "CREATE_VARIANTS":
      for (const v of Array.isArray(p.variants) ? p.variants : []) {
        add(out.variants, asObj(v)?.id);
      }
      break;
    case "RECORD_SALE": {
      add(out.sales, asObj(p.sale)?.id);
      for (const i of Array.isArray(p.items) ? p.items : []) {
        add(out.saleItems, asObj(i)?.id);
      }
      break;
    }
    default:
      break;
  }
  return out;
}

/** An entry that has finished its job: applied, or recovered by its recovery entry. */
const isSettled = (e: SyncCommand): boolean =>
  e.status === "synced" || typeof e.recovered_at === "string";

export interface UnmetDependency {
  kind: RefKind;
  id: string;
  /** The queue entry that has not been applied yet, and so blocks this one. */
  waitingOn: { entryId: string; command: SyncCommandType; status: string };
}

/**
 * Dependencies on OTHER QUEUED work. For every row the operation relies on
 * that some other entry of the shop creates, that entry must already be
 * applied. created_at order is NOT used: an entry that is older but still
 * pending, failed or held does not count as satisfied. Rows no entry creates
 * are assumed to exist on the server and are checked there separately.
 */
export function unmetQueueDependencies(
  self: Pick<SyncCommand, "id" | "shop_id">,
  refs: RecoveryRefs,
  queue: readonly SyncCommand[],
): UnmetDependency[] {
  const unmet: UnmetDependency[] = [];
  const kinds = Object.keys(refs) as RefKind[];
  for (const e of queue) {
    if (e.shop_id !== self.shop_id) continue;
    if (e.id === self.id || e.recovered_from === self.id) continue;
    if (isSettled(e)) continue;
    const created = idsCreatedBy(e);
    for (const kind of kinds) {
      for (const id of refs[kind]) {
        if (created[kind].includes(id)) {
          unmet.push({
            kind,
            id,
            waitingOn: { entryId: e.id, command: e.command, status: e.status },
          });
        }
      }
    }
  }
  return unmet;
}

/** Ids no queue entry creates: these must already exist on the server. */
export function refsWithoutQueueProvider(
  self: Pick<SyncCommand, "id" | "shop_id">,
  refs: RecoveryRefs,
  queue: readonly SyncCommand[],
): RecoveryRefs {
  const provided = noRefs();
  for (const e of queue) {
    if (e.shop_id !== self.shop_id) continue;
    if (e.id === self.id || e.recovered_from === self.id) continue;
    const created = idsCreatedBy(e);
    for (const kind of Object.keys(provided) as RefKind[]) {
      provided[kind].push(...created[kind]);
    }
  }
  const out = noRefs();
  for (const kind of Object.keys(refs) as RefKind[]) {
    out[kind] = refs[kind].filter((id) => !provided[kind].includes(id));
  }
  return out;
}

// ─── Failure classification ───────────────────────────────────────────────────

/** Server error codes that mean the recovery itself was refused. */
export const RECOVERY_REFUSAL_CODES = [
  "recovery_not_authorized",
  "recovery_not_supported",
  "recovery_invalid",
] as const;

/**
 * STABLE error codes /api/sync returns for a command that carries a
 * `recovery` block, derived from the database's SQLSTATE and DETAIL (never
 * from the wording of a message, which is for people):
 *
 *   idempotency_conflict  TERMINAL. The database PROVED that another creator
 *                         or shop already owns the operation id / key (the
 *                         sync RPCs raise SQLSTATE 23505 with
 *                         DETAIL = 'sync_conflict'). Never retried, never
 *                         re-approved, never given a new id.
 *   duplicate_key         any OTHER unique violation (e.g. an item id that
 *                         collides). It cannot be told apart from a harmless
 *                         race with the same creator, so it is NOT terminal:
 *                         permanent, an owner may re-approve after confirming
 *                         the cause is fixed (a same-creator replay then
 *                         succeeds idempotently).
 *   rejected              a business or data rule refused the operation
 *                         (SQLSTATE P0001 / P0002 / class 22 / class 23).
 *                         Permanent: re-approval needs the same confirmation.
 *
 * Authorization refusals keep their existing codes (not_authorized,
 * recovery_*); infrastructure failures are `transient`, with no code.
 */
export const RECOVERY_ERROR_CODES = {
  conflict: "idempotency_conflict",
  duplicateKey: "duplicate_key",
  rejected: "rejected",
  /**
   * The SAME shop and creator already recorded an operation under this id (or key) with DIFFERENT
   * content (20261205100000). Never a duplicate-key retry and never a proof that nothing was
   * recorded: the server holds a different operation. Terminal for a recovery.
   */
  mismatch: "idempotency_mismatch",
} as const;

/** DETAIL the sync RPCs attach to their explicit creator-scoped conflicts. */
export const SYNC_CONFLICT_DETAIL = "sync_conflict";

/** DETAIL of the explicit content mismatch (same id / key, same creator, different request). */
export const IDEMPOTENCY_MISMATCH_DETAIL = "idempotency_mismatch";

/** Codes that stop a recovery until an owner re-approves WITH confirmation. */
export const PERMANENT_RECOVERY_CODES: readonly string[] = [
  RECOVERY_ERROR_CODES.duplicateKey,
  RECOVERY_ERROR_CODES.rejected,
  "not_authorized",
  ...RECOVERY_REFUSAL_CODES,
];

export interface DbErrorInfo {
  /** SQLSTATE. */
  code?: string | null;
  /** PostgreSQL DETAIL (PostgREST: `details`). */
  details?: string | null;
  message?: string | null;
}

/**
 * Classify the database error of a recovery command into a stable code, or
 * undefined when it is none of the three (authorization errors and
 * infrastructure failures are handled elsewhere). The "Sync conflict:" prefix
 * is only a FALLBACK for a database that predates the DETAIL marker, and only
 * ever together with SQLSTATE 23505.
 */
export function classifyRecoveryDbError(
  err: DbErrorInfo,
):
  | (typeof RECOVERY_ERROR_CODES)[keyof typeof RECOVERY_ERROR_CODES]
  | undefined {
  const sqlstate = err.code ?? "";
  if (sqlstate === "23505") {
    // Checked FIRST: a mismatch is a unique-violation SQLSTATE too, and must never fall
    // through to the ordinary duplicate-key class below.
    if (err.details === IDEMPOTENCY_MISMATCH_DETAIL) {
      return RECOVERY_ERROR_CODES.mismatch;
    }
    return err.details === SYNC_CONFLICT_DETAIL ||
      /^Sync conflict:/i.test((err.message ?? "").trim())
      ? RECOVERY_ERROR_CODES.conflict
      : RECOVERY_ERROR_CODES.duplicateKey;
  }
  if (
    sqlstate === "P0001" ||
    sqlstate === "P0002" ||
    sqlstate.startsWith("22") ||
    sqlstate.startsWith("23")
  ) {
    return RECOVERY_ERROR_CODES.rejected;
  }
  return undefined;
}

/**
 * Message-based conflict check. Only a FALLBACK for results that carry no
 * structured code (an older server); a result WITH a code is classified by
 * the code alone.
 */
export const isRecoveryConflict = (error?: string): boolean =>
  typeof error === "string" && /^Sync conflict:/i.test(error.trim());

/** FALLBACK only (a result that carries the code but no message): normally the SERVER's own
 *  message is shown. For a DIFFERENT operation under the recovered entry's id. */
export const RECOVERY_MISMATCH_MESSAGE =
  "The server already has a different operation recorded under this id, so this one was not applied. Recovery has stopped for good; nothing was changed. You can export the original for manual review.";

/** Messages shown to the owner. */
export const RECOVERY_CONFLICT_MESSAGE =
  "The server already has an operation with this id from a different user or shop, so it was not applied again. Recovery has stopped for good; nothing was changed. You can export the original for manual review.";
