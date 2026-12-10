/**
 * What a FAILED RECORD_INVENTORY_MOVEMENT queue entry was, in words staff can
 * act on (pure, no Dexie / store imports). Shown by the failed-sync panel so an
 * unresolved stock operation is recognisable: what kind, how many, of which
 * item, and whether this device still counts it.
 *
 * It does NOT change any stock figure or what discard does: a failed movement
 * keeps being counted on this device until the user retries or discards it.
 */
import { signedMovementQuantity } from "@/lib/db/levelReplay";
import { failureKindOf } from "@/lib/sync/movementOutcome";
import type { SyncCommand } from "@/types/app";

export interface FailedMovementInfo {
  /** e.g. "Damage", "Restock". */
  typeLabel: string;
  /** Always positive; see direction. */
  quantity: number;
  direction: "in" | "out";
  /** Product name, with the size when the movement names one; null if unknown. */
  itemName: string | null;
  /**
   * True while this device still shows the change in its stock figures (it was
   * applied locally and not yet reversed), so the numbers here may differ from
   * the server's until the entry is retried or discarded.
   */
  stillCounted: boolean;
  /**
   * True unless the failure is a PROVEN refusal (movementOutcome.ts): the server
   * may already have recorded this movement, or may still record it (lost
   * replies, opaque / authorization errors, refusals like "Insufficient stock"
   * that depend on current data). Retry first; a discard asks the server again.
   */
  outcomeUnknown: boolean;
}

const TYPE_LABELS: Record<string, string> = {
  RECEIVE: "Receive",
  RESTOCK: "Restock",
  ADJUSTMENT_IN: "Adjustment (in)",
  ADJUSTMENT_OUT: "Adjustment (out)",
  RETURN: "Return",
  FOUND: "Found",
  DAMAGE: "Damage",
  LOSS: "Loss",
};

export function movementTypeLabel(type: string | undefined): string {
  const key = String(type ?? "").toUpperCase();
  return (
    TYPE_LABELS[key] ??
    (key
      ? key.charAt(0) + key.slice(1).toLowerCase().replace(/_/g, " ")
      : "Movement")
  );
}

/** null when the entry is not an inventory movement. */
export function describeFailedMovement(
  entry: Pick<SyncCommand, "command" | "payload"> &
    Partial<Pick<SyncCommand, "failure_kind" | "attempts" | "error">>,
  names: { productName?: string | null; size?: string | null } = {},
): FailedMovementInfo | null {
  if (entry.command !== "RECORD_INVENTORY_MOVEMENT") return null;
  const movement = entry.payload?.movement as
    | Record<string, unknown>
    | undefined;
  const signed = signedMovementQuantity(
    movement?.movement_type as string | undefined,
    movement?.quantity,
  );
  const applied = entry.payload?.__appliedDeltas;
  const stillCounted =
    entry.payload?.__localDeltaApplied === true &&
    entry.payload?.__rolledBack !== true &&
    Array.isArray(applied) &&
    applied.some((d) => Number((d as { delta?: unknown })?.delta ?? 0) !== 0);

  const name = names.productName?.trim() || null;
  const size = names.size?.trim() || null;
  return {
    typeLabel: movementTypeLabel(movement?.movement_type as string | undefined),
    quantity:
      Math.abs(signed) || Math.abs(Number(movement?.quantity ?? 0)) || 0,
    direction: signed < 0 ? "out" : "in",
    itemName: name ? (size ? `${name} (${size})` : name) : null,
    stillCounted,
    outcomeUnknown:
      failureKindOf({
        attempts: entry.attempts ?? 0,
        error: entry.error ?? null,
        failure_kind: entry.failure_kind,
      }) === "unknown",
  };
}

/** The one-line summary: "Damage −99 · Tyre (205/55)". */
export function summarizeFailedMovement(info: FailedMovementInfo): string {
  const sign = info.direction === "out" ? "−" : "+";
  return `${info.typeLabel} ${sign}${info.quantity}${info.itemName ? ` · ${info.itemName}` : ""}`;
}
