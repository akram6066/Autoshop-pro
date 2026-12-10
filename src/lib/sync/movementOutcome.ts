/**
 * What a FAILED RECORD_INVENTORY_MOVEMENT entry really tells us (pure: no Dexie,
 * store or network imports).
 *
 * Why this exists: "failed" does not always mean "the server refused it".
 *
 *   refused   the server ANSWERED with one of the few refusals that depend on
 *             nothing but the movement's own payload (PROVEN_NOT_RECORDED_REFUSALS
 *             below). Such an answer proves the movement was never recorded and
 *             can never be, whenever any earlier request for it runs.
 *   unknown   anything else, INCLUDING refusals such as "Insufficient stock":
 *             they were true only at the moment they were evaluated, and an
 *             earlier request that is still outstanding may commit later. Also
 *             lost / unreadable replies, opaque errors, authorization refusals.
 *
 * A discard reverses local stock. For an unknown outcome that is NEVER decided
 * from a clock or from an empty ledger read (neither proves that an earlier
 * request cannot still commit). The only evidence accepted is the SERVER'S OWN
 * answer to a replay of the exact original command (same movement id and
 * idempotency key): success = it is recorded; a PROVEN refusal (payload-only, see
 * PROVEN_NOT_RECORDED_REFUSALS) = it was not recorded; anything else, including
 * "Insufficient stock", = still unknown. See lib/sync/discard.ts.
 */
import type { SyncCommand } from "@/types/app";

export type MovementFailureKind = "refused" | "unknown";

// ─── Which refusals PROVE the movement was never (and can never be) recorded ───
//
// Established against the real record_inventory_movement (PostgreSQL 17.6, the
// full migration chain, separate connections; see the report for this change):
//
//   * Every content check runs under the product row lock against the state AT
//     THAT MOMENT. A replay refused with "Insufficient stock" says only that the
//     check failed then. An earlier request for the same movement that is still
//     outstanding can take the lock after the stock changes and COMMIT.
//   * So a refusal proves "never recorded" ONLY when its outcome cannot depend on
//     database state at all: it comes from the movement's own payload, which the
//     earlier request shares, AND it is raised after the function's replay check
//     (so the ledger was already looked at and held no such movement).
//
// That is this list, nothing else. These messages pass through the server's
// friendlyError unchanged. Everything not matched here is UNRESOLVED:
//   Insufficient stock*, Product / Variant / Reference not found, Choose which
//   size / a location, Location does not belong to this shop, the resulting stock
//   would be too large (all depend on current data); "Sync conflict" (depends on
//   another ledger row, which a product / shop hard-delete removes); the
//   not-authorized / membership / unauthenticated family; transient and opaque
//   errors; and every error that carries a code.
// Messages are matched in full (anchored), case-sensitively.
export const PROVEN_NOT_RECORDED_REFUSALS: ReadonlyArray<{
  pattern: RegExp;
  why: string;
}> = [
  {
    pattern: /^Invalid movement_type: [^\n]{1,100}$/,
    why: "the movement type is not one a client may record (payload only)",
  },
  {
    pattern: /^Reason is too long \(max 500 characters\)$/,
    why: "the reason text is over the limit (payload only)",
  },
  {
    pattern: /^Invalid reference_type: [^\n]{1,100}$/,
    why: "the reference type is unknown or too long (payload only)",
  },
  {
    pattern:
      /^Invalid movement: quantity must be a whole number greater than 0$/,
    why: "the quantity is negative or not a whole number (payload only; raised after the replay check)",
  },
  {
    pattern: /^Invalid reference: a reference id needs a reference_type$/,
    why: "a reference id was sent without its type (payload only)",
  },
];

/** True only for a refusal in the list above: it proves the movement was never recorded. */
export function isProvenNotRecordedRefusal(
  message: string | null | undefined,
): boolean {
  const m = (message ?? "").trim();
  return PROVEN_NOT_RECORDED_REFUSALS.some((r) => r.pattern.test(m));
}

/**
 * The kind to record when the server's answer for a movement is a PERMANENT
 * failure. `exhausted` = the entry ran out of retries on non-definitive errors.
 * "refused" ONLY for a proven refusal; a result with any code (not_authorized,
 * owner_mismatch, recovery codes), a transient result, or any other text is
 * "unknown".
 */
export function classifyMovementResult(
  res: { error?: string | null; code?: string; transient?: boolean },
  opts: { exhausted?: boolean } = {},
): MovementFailureKind {
  if (opts.exhausted) return "unknown";
  if (res.code || res.transient) return "unknown";
  return isProvenNotRecordedRefusal(res.error) ? "refused" : "unknown";
}

/**
 * The effective kind. A recorded "unknown" stays unknown. A recorded "refused"
 * (or no kind at all, for an entry that failed before kinds existed) is trusted
 * only if the stored error is itself a proven refusal: a state-dependent refusal
 * recorded as "refused" by an earlier build is demoted to "unknown".
 */
export function failureKindOf(
  entry: Pick<SyncCommand, "attempts" | "error"> &
    Partial<Pick<SyncCommand, "failure_kind">>,
): MovementFailureKind {
  if (entry.failure_kind === "unknown") return "unknown";
  return isProvenNotRecordedRefusal(entry.error) ? "refused" : "unknown";
}

export function isUnknownOutcomeMovement(entry: SyncCommand): boolean {
  return (
    entry.command === "RECORD_INVENTORY_MOVEMENT" &&
    entry.status === "failed" &&
    failureKindOf(entry) === "unknown"
  );
}

// ─── Matching the server ledger ───────────────────────────────────────────────

/** The columns read from public.inventory_movements. */
export const LEDGER_COLUMNS =
  "id, shop_id, product_id, variant_id, movement_type, quantity, idempotency_key, performed_by";

export interface LedgerRow {
  id: string;
  shop_id: string;
  product_id: string | null;
  variant_id: string | null;
  movement_type: string;
  quantity: number;
  idempotency_key: string | null;
  performed_by: string | null;
}

export interface ExpectedMovement {
  id: string;
  shopId: string;
  productId: string;
  variantId: string | null;
  movementType: string;
  /** Requested quantity (positive); the ledger stores it signed. */
  quantity: number;
  idempotencyKey: string;
  creatorId: string;
}

/** What the server must hold if this entry's movement was applied; null if the entry cannot say. */
export function expectedMovement(entry: SyncCommand): ExpectedMovement | null {
  const m = entry.payload?.movement as Record<string, unknown> | undefined;
  const id = typeof m?.id === "string" ? m.id : "";
  const productId = typeof m?.product_id === "string" ? m.product_id : "";
  const type =
    typeof m?.movement_type === "string" ? m.movement_type.toUpperCase() : "";
  const quantity = Math.abs(Number(m?.quantity));
  const key =
    (typeof m?.idempotency_key === "string" && m.idempotency_key) || entry.id;
  const variantId =
    typeof m?.variant_id === "string" && m.variant_id ? m.variant_id : null;
  if (
    !id ||
    !productId ||
    !type ||
    !Number.isFinite(quantity) ||
    quantity <= 0 ||
    !entry.user_id
  ) {
    return null;
  }
  return {
    id,
    shopId: entry.shop_id,
    productId,
    variantId,
    movementType: type,
    quantity,
    idempotencyKey: key,
    creatorId: entry.user_id,
  };
}

/** The first field of `row` that differs from what the entry expects, or null when it is the same movement. */
export function firstLedgerDifference(
  row: LedgerRow,
  exp: ExpectedMovement,
): string | null {
  if (row.id !== exp.id) return "its id";
  if (row.shop_id !== exp.shopId) return "its shop";
  if (row.product_id !== exp.productId) return "its product";
  if ((row.variant_id ?? null) !== exp.variantId) return "its size";
  if (String(row.movement_type).toUpperCase() !== exp.movementType)
    return "its type";
  if (Math.abs(Number(row.quantity)) !== exp.quantity) return "its quantity";
  if (row.idempotency_key !== exp.idempotencyKey) return "its idempotency key";
  if (row.performed_by !== exp.creatorId) return "the person who recorded it";
  return null;
}

/**
 * `confirmed` is POSITIVE evidence only. `inconclusive` covers everything else:
 * an empty answer (the movement may be absent, may not be visible to this
 * account under row-level security, or may still be committing), an unreadable
 * answer, and a row that is not exactly this movement. It never means "absent".
 */
export type LedgerVerdict =
  | { kind: "confirmed" }
  | { kind: "inconclusive"; reason: string };

/**
 * `rows` = everything the ledger returned for this entry's movement id and for
 * its (shop, idempotency key). Confirmed ONLY by a row that is the same
 * movement in every identifying field. Anything else is inconclusive.
 */
export function judgeLedgerRows(
  rows: readonly LedgerRow[],
  entry: SyncCommand,
): LedgerVerdict {
  const exp = expectedMovement(entry);
  if (!exp) {
    return {
      kind: "inconclusive",
      reason:
        "this entry has no readable movement identity (id, item, type, quantity or owner), so the server record cannot be matched to it",
    };
  }
  const unique = [...new Map(rows.map((r) => [r.id, r])).values()];
  if (unique.some((r) => firstLedgerDifference(r, exp) === null)) {
    return { kind: "confirmed" };
  }
  if (unique.length === 0) {
    return {
      kind: "inconclusive",
      reason:
        "no matching record is visible; that does not show the movement is absent",
    };
  }
  const candidate = unique.find((r) => r.id === exp.id) ?? unique[0];
  const field = firstLedgerDifference(candidate, exp) ?? "its details";
  return {
    kind: "inconclusive",
    reason: `the server has a movement with this ${candidate.id === exp.id ? "id" : "idempotency key"} but it differs in ${field}`,
  };
}

// ─── The error a blocked discard raises ───────────────────────────────────────

export type MovementDiscardBlockReason =
  | "in_flight" // a sync is running in this or another tab: wait
  | "uncertain" // the server's answer to the replay was not definite
  | "changed"; // the entry changed while it was being resolved

export class MovementDiscardBlockedError extends Error {
  constructor(
    readonly reason: MovementDiscardBlockReason,
    message: string,
  ) {
    super(message);
    this.name = "MovementDiscardBlockedError";
  }
}
