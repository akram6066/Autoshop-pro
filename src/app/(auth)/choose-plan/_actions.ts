"use server";

import { adminDb } from "@/lib/admin/db";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { normalizePhone } from "@/lib/mpesa";
import {
  decidePlanChange,
  type CurrentSubscription,
} from "@/lib/subscription/planChange";
import { recordSubscriptionEvent } from "@/lib/subscription/events";
import { SELF_SERVICE_PLANS } from "@/lib/plans";
import { redirect } from "next/navigation";

// Plans a user can self-select on the choose-plan page (see SELF_SERVICE_PLANS:
// 'free_forever' is admin-only and must never be self-assignable).
type SelfServicePlan = (typeof SELF_SERVICE_PLANS)[number];

function isSelfServicePlan(name: string): name is SelfServicePlan {
  return (SELF_SERVICE_PLANS as readonly string[]).includes(name);
}

export async function choosePlan(
  planName: string,
  rawPhone?: string,
  billingCycle: "monthly" | "annual" = "monthly",
) {
  // Reject any plan name that is not explicitly self-serviceable.
  // This prevents a user from calling this action with e.g. "free_forever"
  // or any future admin-only plan name.
  if (!isSelfServicePlan(planName)) {
    redirect("/choose-plan");
  }

  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const db = adminDb();

  const { data: plan } = await db
    .from("subscription_plans")
    .select("id, price_kes")
    .eq("name", planName)
    .eq("is_active", true)
    .single();

  if (!plan) redirect("/choose-plan");

  const isFree = planName === "trial";

  let trialEnabled = true;
  let trialDays = 30;
  if (!isFree) {
    const { data: setting } = await db
      .from("app_settings")
      .select("value")
      .eq("key", "trial")
      .single<{ value: { enabled: boolean; days: number } }>();
    trialEnabled = setting?.value?.enabled ?? true;
    trialDays = setting?.value?.days ?? 30;
  }

  // Normalize and validate the billing phone (254XXXXXXXXX format)
  const billingPhone = rawPhone ? normalizePhone(rawPhone) : null;

  // What this user may do is decided from the CURRENT subscription, never from
  // the request alone: no new trial after one was used, no touching an active
  // paid period, no touching admin-managed plans. See lib/subscription/planChange.
  const { data: current } = await db
    .from("subscriptions")
    .select(
      "id, status, plan_id, trial_ends_at, current_period_end, is_admin_override, trial_billing_initiated_at",
    )
    .eq("user_id", user.id)
    .single<CurrentSubscription>();

  const decision = decidePlanChange({
    sub: current ?? null,
    targetPlanId: plan.id as string,
    targetPlanName: planName,
    targetIsFree: isFree || plan.price_kes === 0,
    trialEnabled,
    trialDays,
    billingPhone,
    billingCycle: billingCycle === "annual" ? "annual" : "monthly",
    now: new Date(),
  });

  if (decision.kind === "deny") redirect(decision.redirectTo);

  // Conditional write: it only lands if the row is still in the state the
  // decision was made on, so two concurrent requests cannot both win.
  const { data: updated, error: updateError } = await db
    .from("subscriptions")
    .update(decision.patch)
    .eq("id", current!.id)
    .eq("status", current!.status)
    .eq("plan_id", current!.plan_id)
    .eq("is_admin_override", false)
    .select("id");

  if (updateError || !updated?.length) redirect("/choose-plan");

  // A trial is only newly granted when the decision sets trial_ends_at.
  if (typeof decision.patch.trial_ends_at === "string") {
    await recordSubscriptionEvent({
      userId: user.id,
      eventType: "trial_started",
      before: {
        id: current!.id,
        status: current!.status,
        plan_id: current!.plan_id,
      },
      toStatus: "trial",
      toPlanId: plan.id as string,
      actorType: "user",
      actorId: user.id,
      metadata: {
        plan: planName,
        trial_ends_at: decision.patch.trial_ends_at,
      },
    });
  }

  redirect("/dashboard");
}

export async function cancelTrialAutoBilling() {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  await adminDb()
    .from("subscriptions")
    .update({ auto_bill_at_end: false })
    .eq("user_id", user.id)
    .eq("status", "trial");
}

export async function updateBillingPhone(rawPhone: string) {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const phone = normalizePhone(rawPhone);
  if (!phone)
    return {
      error: "Invalid Kenyan phone number. Use format 07XX XXX XXX.",
    };

  // Only update billing phone for active paid-plan trials
  const { data: sub } = await adminDb()
    .from("subscriptions")
    .select(
      "status, subscription_plans!subscriptions_plan_id_fkey!inner(price_kes)",
    )
    .eq("user_id", user.id)
    .eq("status", "trial")
    .single<{
      status: string;
      subscription_plans: { price_kes: number } | { price_kes: number }[];
    }>();

  if (!sub) return { error: "No active trial found." };

  const plan = Array.isArray(sub.subscription_plans)
    ? sub.subscription_plans[0]
    : sub.subscription_plans;

  if (!plan || plan.price_kes === 0)
    return { error: "Billing setup is only available on paid-plan trials." };

  await adminDb()
    .from("subscriptions")
    .update({ billing_phone: phone, auto_bill_at_end: true })
    .eq("user_id", user.id)
    .eq("status", "trial");

  return { ok: true };
}
