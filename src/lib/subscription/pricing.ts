/**
 * The ONE place a subscription price is computed. The server uses it to decide how much
 * to charge (STK push, trial auto-billing) and every screen uses it to show the price, so
 * what a customer sees is exactly what their phone asks for.
 *
 * Pure and dependency-free: safe to import from client components.
 */

export type BillingCycle = "monthly" | "annual";

const MONTHS_PER_YEAR = 12;

/** A missing or invalid discount means NO discount (never an implicit default). */
function cleanPct(pct: number | null | undefined): number {
  if (typeof pct !== "number" || !Number.isFinite(pct)) return 0;
  return Math.min(100, Math.max(0, pct));
}

/** Whole KES charged for one billing period. Annual = 12 months less the plan discount. */
export function chargeKes(
  priceKes: number,
  discountPct: number | null | undefined,
  cycle: BillingCycle | string,
): number {
  if (!(priceKes > 0)) return 0;
  if (cycle !== "annual") return priceKes;
  return Math.round(
    priceKes * (1 - cleanPct(discountPct) / 100) * MONTHS_PER_YEAR,
  );
}

/**
 * The per-month figure to DISPLAY for a cycle (an annual charge spread over 12 months).
 * Display only: the amount actually charged is always chargeKes().
 */
export function perMonthKes(
  priceKes: number,
  discountPct: number | null | undefined,
  cycle: BillingCycle | string,
): number {
  if (!(priceKes > 0)) return 0;
  if (cycle !== "annual") return priceKes;
  return Math.round(chargeKes(priceKes, discountPct, cycle) / MONTHS_PER_YEAR);
}

/** Days of access one payment buys. Mirrors confirm_mpesa_payment (30 / 365); a DB test pins it. */
export const BILLING_PERIOD_DAYS: Record<BillingCycle, number> = {
  monthly: 30,
  annual: 365,
};

export function periodDays(cycle: BillingCycle | string): number {
  return cycle === "annual"
    ? BILLING_PERIOD_DAYS.annual
    : BILLING_PERIOD_DAYS.monthly;
}

/** Any limit at or above this is shown as "unlimited" (the legacy sentinel; no plan uses it now). */
export const UNLIMITED_LIMIT = 999_999;

export function isUnlimited(max: number): boolean {
  return max >= UNLIMITED_LIMIT;
}
