import type { InventoryMovementType } from "@/types/app";

export type LedgerGroup = "ALL" | "IN" | "OUT" | "TRANSFER" | "ADJUST";

export const LEDGER_GROUPS: readonly { id: LedgerGroup; label: string }[] = [
  { id: "ALL", label: "All" },
  { id: "IN", label: "In / Deliveries" },
  { id: "OUT", label: "Sales" },
  { id: "TRANSFER", label: "Transfers" },
  { id: "ADJUST", label: "Damage / Adjust" },
] as const;

/** Same grouping as the per-product tracking pills, so both screens agree. */
const GROUP_TYPES: Record<
  Exclude<LedgerGroup, "ALL">,
  InventoryMovementType[]
> = {
  IN: ["INITIAL_STOCK", "RESTOCK", "RECEIVE", "RETURN"],
  OUT: ["SALE", "SALE_VOID"],
  TRANSFER: ["TRANSFER_OUT", "TRANSFER_IN"],
  ADJUST: ["ADJUSTMENT_IN", "ADJUSTMENT_OUT", "DAMAGE", "LOSS", "FOUND"],
};

/** Movement types a group covers, or null for "no type filter". */
export function typesForGroup(
  group: LedgerGroup,
): InventoryMovementType[] | null {
  if (group === "ALL") return null;
  return GROUP_TYPES[group];
}

/**
 * Makes a free-text term safe to drop into a PostgREST `ilike` / `or()` filter:
 * only letters, digits, space and - . / survive, so commas, parentheses,
 * wildcards and escapes can never alter the filter structure.
 */
export function sanitizeSearchTerm(raw: string): string {
  return raw
    .replace(/[^\p{L}\p{N}\s\-./]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/** Local (not UTC) calendar day, YYYY-MM-DD — late-night movements stay on their real day. */
export function localDayKey(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Quantities that mean stock was lost/removed for a bad reason — shown in red. */
export function isShrinkage(type: InventoryMovementType): boolean {
  return type === "DAMAGE" || type === "LOSS" || type === "ADJUSTMENT_OUT";
}
