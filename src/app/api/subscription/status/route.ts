import { NextResponse } from "next/server";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { getSubscription, isActive, daysLeft } from "@/lib/subscription";
import { adminDb } from "@/lib/admin/db";

export async function GET() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const sub = await getSubscription(user.id);
  if (!sub) return NextResponse.json({ error: "Not found" }, { status: 404 });

  // The database resolver is the authority on the grace window (its length is a setting),
  // so the app never re-implements it. Best effort: without it, grace is simply not shown.
  let inGrace = false;
  try {
    const { data } = await adminDb().rpc("_resolve_user_entitlement_internal", {
      p_user_id: user.id,
    });
    const ent = Array.isArray(data) ? data[0] : data;
    inGrace = !!ent?.in_grace_period && !!ent?.is_paid_entitled;
  } catch {
    inGrace = false;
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
