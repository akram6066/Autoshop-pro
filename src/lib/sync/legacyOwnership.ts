/**
 * Pure helpers for offline sync-queue ownership. No store, network or Dexie
 * imports, so the Dexie schema upgrade and the tests can use them directly.
 *
 * Ownership rules
 *   * New entries are stamped with the Supabase user that created them.
 *   * Legacy entries (written before ownership existed) are NEVER assigned to
 *     anyone and are NEVER promoted automatically. Their payloads live in
 *     client-controlled IndexedDB, so an actor id found there (or a match with
 *     the current session / shop membership) proves nothing about who created
 *     them, and the server holds no record of unsynced work to check against.
 *     They are quarantined permanently: never synced, retried, discarded or
 *     deleted automatically. A recorded actor id is kept only as an
 *     informational hint (legacy_actor_id) for the owner's JSON export.
 */
import type {
  QuarantineReason,
  SyncCommand,
  SyncCommandType,
} from "@/types/app";

// Dependency collection moved to queueDependencies.ts; re-exported so
// existing imports keep working.
export {
  RETAINED_STATUSES,
  collectQueueDependencies,
  type QueueDependencies,
} from "./queueDependencies";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

type Obj = Record<string, unknown>;
const asObj = (v: unknown): Obj | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : null;

interface ActorEvidence {
  actorId: unknown;
  payloadShopId: unknown;
  wellFormed: boolean;
}

/**
 * The only payload locations where the client recorded the acting user at
 * enqueue time (useSales sale.user_id, useCustomers payment.user_id,
 * useProducts restock movement.user_id). Informational only (export hint):
 * it is client-controlled data and is never used to assign ownership.
 */
const ACTOR_EVIDENCE: Partial<
  Record<SyncCommandType, (payload: Obj) => ActorEvidence | null>
> = {
  RECORD_SALE: (p) => {
    const sale = asObj(p.sale);
    if (!sale) return null;
    return {
      actorId: sale.user_id,
      payloadShopId: sale.shop_id,
      wellFormed: isUuid(sale.id) && Array.isArray(p.items),
    };
  },
  RECORD_CUSTOMER_PAYMENT: (p) => {
    const payment = asObj(p.payment);
    if (!payment) return null;
    return {
      actorId: payment.user_id,
      payloadShopId: payment.shop_id,
      wellFormed: isUuid(payment.id) && isUuid(payment.customer_id),
    };
  },
  RECORD_STOCK_MOVEMENT: (p) => {
    const movement = asObj(p.movement);
    if (!movement) return null;
    return {
      actorId: movement.user_id,
      payloadShopId: movement.shop_id,
      wellFormed: isUuid(movement.id) && isUuid(movement.product_id),
    };
  },
};

/**
 * Re-derive the candidate actor from the payload itself. Returns the actor id
 * only if the payload is well formed, the id is a UUID, and the payload's own
 * shop matches the entry's shop.
 */
export function extractLegacyActor(entry: SyncCommand): string | null {
  const extract = ACTOR_EVIDENCE[entry.command];
  const payload = asObj(entry.payload);
  if (!extract || !payload) return null;
  const ev = extract(payload);
  if (!ev || !ev.wellFormed) return null;
  if (!isUuid(ev.actorId)) return null;
  if (ev.payloadShopId !== entry.shop_id) return null;
  return ev.actorId;
}

export type LegacyClassificationPatch = Pick<
  SyncCommand,
  | "status"
  | "quarantined_from"
  | "quarantine_reason"
  | "legacy_actor_id"
  | "user_id"
>;

/**
 * Classify one entry that has no owner. Returns null when the entry needs no
 * change (already owned, already quarantined, or already synced).
 */
export function classifyLegacyEntry(
  entry: SyncCommand,
): LegacyClassificationPatch | null {
  if (entry.user_id) return null;
  if (entry.status === "synced" || entry.status === "quarantined") return null;
  const actor = extractLegacyActor(entry);
  const reason: QuarantineReason = actor
    ? "legacy_actor_unverified"
    : "legacy_owner_unknown";
  return {
    status: "quarantined",
    quarantined_from: entry.status,
    quarantine_reason: reason,
    legacy_actor_id: actor,
    user_id: null,
  };
}

/** Dexie upgrade body: quarantine every legacy entry, exactly once. */
export function classifyLegacyQueue(table: {
  toCollection: () => {
    modify: (fn: (e: SyncCommand) => void) => PromiseLike<unknown>;
  };
}): PromiseLike<unknown> {
  return table.toCollection().modify((entry) => {
    const patch = classifyLegacyEntry(entry);
    if (patch) Object.assign(entry, patch);
  });
}
