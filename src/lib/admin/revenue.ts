/**
 * Recurring-revenue maths for the admin dashboard. Uses the same pricing function the
 * customer is charged with, so MRR can never drift from what is actually collected.
 */
import { perMonthKes } from "@/lib/subscription/pricing";

export interface PaidMixRow {
  price_kes: number;
  discount_pct: number | null;
  cycle: string;
  count: number;
}

/** Monthly recurring revenue (KES): each paying subscription counted at its per-month price. */
export function monthlyRecurringRevenue(rows: PaidMixRow[]): number {
  return rows.reduce(
    (sum, r) =>
      sum + perMonthKes(r.price_kes, r.discount_pct, r.cycle) * r.count,
    0,
  );
}

/** Annual recurring revenue = MRR x 12. */
export function annualRecurringRevenue(rows: PaidMixRow[]): number {
  return monthlyRecurringRevenue(rows) * 12;
}

/** Share as a whole percent, or null when there is no base (so the UI shows "n/a", not 0%). */
export function percent(part: number, whole: number): number | null {
  if (!(whole > 0)) return null;
  return Math.round((part / whole) * 100);
}
