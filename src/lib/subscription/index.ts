import "server-only";
import { adminDb } from "@/lib/admin/db";
import type { SupabaseClient } from "@supabase/supabase-js";

type SubscriptionClient = SupabaseClient;

export type { Plan, SubscriptionInfo } from "./state";
export { isActive, daysLeft } from "./state";
import type { SubscriptionInfo, Plan } from "./state";

export async function getSubscription(
  userId: string,
  client: SubscriptionClient = adminDb(),
): Promise<SubscriptionInfo | null> {
  const { data, error } = await client
    .from("subscriptions")
    .select(
      `
      id, status, trial_ends_at, current_period_end, is_admin_override,
      billing_phone, auto_bill_at_end, billing_cycle,
      subscription_plans!subscriptions_plan_id_fkey (
        name, display_name, price_kes, annual_discount_pct,
        max_shops, max_products_per_shop, max_staff_per_shop, max_sales_per_month
      )
    `,
    )
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw error;
  if (!data) return null;
  type Row = {
    id: string;
    status: SubscriptionInfo["status"];
    trial_ends_at: string | null;
    current_period_end: string | null;
    is_admin_override: boolean;
    billing_phone: string | null;
    auto_bill_at_end: boolean;
    billing_cycle: "monthly" | "annual";
    subscription_plans: Plan | Plan[];
  };
  const row = data as unknown as Row;
  const plan = Array.isArray(row.subscription_plans)
    ? row.subscription_plans[0]
    : row.subscription_plans;
  return {
    id: row.id,
    status: row.status,
    trial_ends_at: row.trial_ends_at,
    current_period_end: row.current_period_end,
    is_admin_override: row.is_admin_override,
    billing_phone: row.billing_phone,
    auto_bill_at_end: row.auto_bill_at_end,
    billing_cycle: row.billing_cycle ?? "monthly",
    plan,
  };
}

/** Activate the chosen plan on all shops owned or billed to this user. */
export async function activateProShops(
  userId: string,
  planName: string = "pro",
) {
  const db = adminDb();
  const [ownedRes, billedRes] = await Promise.all([
    db
      .from("shop_members")
      .select("shop_id")
      .eq("user_id", userId)
      .eq("role", "owner"),
    db.from("shops").select("id").eq("billing_owner_id", userId),
  ]);

  const ids = [
    ...new Set([
      ...(ownedRes.data ?? []).map((m) => m.shop_id as string),
      ...(billedRes.data ?? []).map((s) => s.id as string),
    ]),
  ];
  if (!ids.length) return;
  await db.from("shops").update({ plan: planName }).in("id", ids);
}

/** Downgrade shops to free (on expiry). */
export async function downgradeShops(userId: string) {
  const db = adminDb();
  const [ownedRes, billedRes] = await Promise.all([
    db
      .from("shop_members")
      .select("shop_id")
      .eq("user_id", userId)
      .eq("role", "owner"),
    db.from("shops").select("id").eq("billing_owner_id", userId),
  ]);

  const ids = [
    ...new Set([
      ...(ownedRes.data ?? []).map((m) => m.shop_id as string),
      ...(billedRes.data ?? []).map((s) => s.id as string),
    ]),
  ];
  if (!ids.length) return;
  await db.from("shops").update({ plan: "free" }).in("id", ids);
}
