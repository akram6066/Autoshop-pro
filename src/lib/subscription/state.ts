/**
 * Client-safe subscription types and state helpers. Nothing here touches the database, so
 * client components import from this file; the server-only data access lives in ./index.ts.
 */

export interface Plan {
  name: string;
  display_name: string;
  price_kes: number;
  annual_discount_pct: number;
  max_shops: number;
  max_products_per_shop: number;
  max_staff_per_shop: number;
  max_sales_per_month: number;
}

export interface SubscriptionInfo {
  id: string;
  status: "trial" | "active" | "expired" | "cancelled" | "free";
  trial_ends_at: string | null;
  current_period_end: string | null;
  is_admin_override: boolean;
  billing_phone: string | null;
  auto_bill_at_end: boolean;
  billing_cycle: "monthly" | "annual";
  plan: Plan;
}

export function isActive(sub: SubscriptionInfo): boolean {
  if (sub.is_admin_override) return true;
  if (sub.status === "free") return true;
  if (sub.status === "trial") {
    // Free-plan trial (price_kes = 0) is permanent — never expires
    if (sub.plan.price_kes === 0) return true;
    // Paid-plan trial: active until trial_ends_at (+ 24h grace handled in DB)
    if (!sub.trial_ends_at) return true;
    return new Date(sub.trial_ends_at) > new Date();
  }
  // Same rule as the database resolver: a legacy 'active' row with no end date stays
  // active; a 'cancelled' one only keeps access until its period end.
  if (sub.status === "active" && !sub.current_period_end) return true;
  if (
    (sub.status === "active" || sub.status === "cancelled") &&
    sub.current_period_end
  ) {
    return new Date(sub.current_period_end) > new Date();
  }
  return false;
}

export function daysLeft(sub: SubscriptionInfo): number {
  if (sub.is_admin_override || sub.status === "free") return 9999;
  // Free-plan trial: no countdown
  if (sub.status === "trial" && sub.plan.price_kes === 0) return 9999;
  // Paid-plan trial: count down to trial_ends_at
  if (sub.status === "trial" && sub.trial_ends_at) {
    return Math.max(
      0,
      Math.ceil(
        (new Date(sub.trial_ends_at).getTime() - Date.now()) / 86_400_000,
      ),
    );
  }
  // Active paid plan: count down to current_period_end
  const end = sub.current_period_end;
  if (!end) return 0;
  return Math.max(
    0,
    Math.ceil((new Date(end).getTime() - Date.now()) / 86_400_000),
  );
}
