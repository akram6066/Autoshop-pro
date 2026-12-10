/**
 * Pure helpers for a buying-cost cell typed or pasted by the user. Kept free of any I/O so the
 * sheet parser and the purchase paste screen can share them.
 */

/** Plain decimal, not negative, at most 4 decimals; blank is fine (cost unknown). */
export function costEntryProblem(
  raw: string | null | undefined,
): string | null {
  const t = (raw ?? "").trim();
  if (t === "") return null;
  if (!/^[0-9]+(\.[0-9]+)?$/.test(t))
    return "Cost price must be a positive number (digits only).";
  if ((t.split(".")[1] ?? "").length > 4)
    return "Cost price can have at most 4 decimal places.";
  if (Number(t) > 1_000_000_000) return "Cost price is too large.";
  return null;
}

/**
 * Trim a pasted cell. "6,000" and "1,250,500.50" are unambiguous thousands separators and are
 * accepted; anything else is returned as typed so it is flagged, never guessed.
 */
export function normalizeCostCell(raw: unknown): string {
  const t = String(raw ?? "").trim();
  return /^[0-9]{1,3}(,[0-9]{3})+(\.[0-9]+)?$/.test(t)
    ? t.replace(/,/g, "")
    : t;
}
