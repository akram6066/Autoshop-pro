import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import {
  getSubscription,
  isActive,
  daysLeft,
  type SubscriptionInfo,
} from "@/lib/subscription";

export async function GET() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let sub: SubscriptionInfo | null;
  let inGrace: boolean;
  try {
    sub = await getSubscription(user.id, supabase);
    if (!sub) return NextResponse.json({ error: "Not found" }, { status: 404 });

    const { data, error } = await supabase.rpc("resolve_user_entitlement", {
      p_user_id: user.id,
    });
    if (error) throw error;

    const entitlement = data[0];
    if (!entitlement)
      throw new Error("Entitlement resolver returned no result");
    inGrace = entitlement.in_grace_period && entitlement.is_paid_entitled;
  } catch (error) {
    console.error(
      "[subscription/status] Failed to load subscription status",
      error,
    );
    return NextResponse.json(
      { error: "Subscription status is temporarily unavailable" },
      { status: 503 },
    );
  }

  return NextResponse.json({
    status: sub.status,
    inGrace,
    isActive: isActive(sub) || inGrace,
    daysLeft: daysLeft(sub),
    isAdminOverride: sub.is_admin_override,
    trialEndsAt: sub.trial_ends_at,
    billingPhone: sub.billing_phone,
    autoBillAtEnd: sub.auto_bill_at_end,
    billingCycle: sub.billing_cycle,
    plan: {
      name: sub.plan.name,
      displayName: sub.plan.display_name,
      priceKes: sub.plan.price_kes,
      annualDiscountPct: sub.plan.annual_discount_pct,
      maxShops: sub.plan.max_shops,
      maxProductsPerShop: sub.plan.max_products_per_shop,
      maxStaffPerShop: sub.plan.max_staff_per_shop,
      maxSalesPerMonth: sub.plan.max_sales_per_month,
    },
  });
}
