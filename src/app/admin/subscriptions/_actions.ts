"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { auditFirst } from "@/lib/admin/audit";
import { activateProShops, downgradeShops } from "@/lib/subscription";
import { logAdminAction, logEvent } from "@/lib/admin/logger";
import {
  recordSubscriptionEvent,
  snapshotSubscription,
} from "@/lib/subscription/events";
import {
  grantFreeAccessSchema,
  extendTrialSchema,
  activatePlanSchema,
  extendSubscriptionSchema,
  updatePlanSchema,
} from "@/lib/admin/schemas";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { pgUuid } from "@/lib/validations/uuid";

const uuidSchema = pgUuid("Invalid user ID");

export type SubActionResult = { ok: true } | { ok: false; error: string };

/** Adds calendar months without overflowing month-end dates (e.g., Jan 31 + 1m -> Feb 28). */
function addMonthsClamped(base: Date, months: number): Date {
  const result = new Date(base.getTime());
  const day = result.getUTCDate();
  result.setUTCDate(1);
  result.setUTCMonth(result.getUTCMonth() + months);
  const daysInTargetMonth = new Date(
    Date.UTC(result.getUTCFullYear(), result.getUTCMonth() + 1, 0),
  ).getUTCDate();
  result.setUTCDate(Math.min(day, daysInTargetMonth));
  return result;
}

export async function grantFreeAccess(
  userId: string,
  notes: string,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;
  const parsed = grantFreeAccessSchema.safeParse({ userId, notes });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  }
  const validated = parsed.data;

  const db = adminDb();
  const { data: plan } = await db
    .from("subscription_plans")
    .select("id")
    .eq("name", "free_forever")
    .single();
  if (!plan) return { ok: false, error: "free_forever plan not found." };

  const before = await snapshotSubscription(validated.userId);
  const gate = await auditFirst(ctx, {
    action: "subscription.free_access_granted",
    targetType: "subscription",
    targetId: validated.userId,
    before,
    severity: "warning",
    after: {
      status: "free",
      plan: "free_forever",
      notes: validated.notes ?? null,
    },
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await db.from("subscriptions").upsert(
    {
      user_id: validated.userId,
      plan_id: plan.id,
      status: "free",
      is_admin_override: true,
      notes: validated.notes ?? null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to grant free access." };
  }

  await activateProShops(validated.userId, "free_forever");
  await recordSubscriptionEvent({
    userId: validated.userId,
    eventType: "admin_override_granted",
    before,
    toStatus: "free",
    toPlanId: plan.id,
    actorType: "admin",
    actorId: adminId,
    metadata: { notes: validated.notes ?? null },
  });
  await logAdminAction({
    action: "GRANT_FREE_ACCESS",
    targetUserId: validated.userId,
    adminId,
    details: { notes: validated.notes },
  });
  revalidatePath("/admin/subscriptions");
  revalidatePath("/admin/dashboard");

  return { ok: true };
}

export async function revokeAccess(userId: string): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;
  const parsed = uuidSchema.safeParse(userId);
  if (!parsed.success) return { ok: false, error: "Invalid user ID." };
  const validUserId = parsed.data;

  const db = adminDb();
  const { data: plan } = await db
    .from("subscription_plans")
    .select("id")
    .eq("name", "trial")
    .single();
  if (!plan) return { ok: false, error: "Default trial plan not found." };

  const before = await snapshotSubscription(validUserId);
  const gate = await auditFirst(ctx, {
    action: "subscription.access_revoked",
    targetType: "subscription",
    targetId: validUserId,
    before,
    severity: "warning",
    after: { status: "expired" },
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await db.from("subscriptions").upsert(
    {
      user_id: validUserId,
      plan_id: plan.id,
      status: "expired",
      is_admin_override: false,
      current_period_end: null,
      notes: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );

  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to revoke access." };
  }

  await downgradeShops(validUserId);
  await recordSubscriptionEvent({
    userId: validUserId,
    eventType: "admin_override_revoked",
    before,
    toStatus: "expired",
    toPlanId: plan.id,
    actorType: "admin",
    actorId: adminId,
  });
  await logAdminAction({
    action: "REVOKE_ACCESS",
    targetUserId: validUserId,
    adminId,
  });
  revalidatePath("/admin/subscriptions");
  revalidatePath("/admin/dashboard");

  return { ok: true };
}

export async function extendTrial(
  userId: string,
  days: number,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;
  const parsed = extendTrialSchema.safeParse({ userId, days });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  }
  const validated = parsed.data;

  const db = adminDb();
  const { data: sub } = await db
    .from("subscriptions")
    .select("plan_id, trial_ends_at")
    .eq("user_id", validated.userId)
    .maybeSingle();

  let planId = sub?.plan_id as string | undefined;
  if (!planId) {
    const { data: fallbackPlan } = await db
      .from("subscription_plans")
      .select("id")
      .eq("name", "pro")
      .maybeSingle();
    planId = fallbackPlan?.id;
  }
  if (!planId)
    return { ok: false, error: "Target subscription plan not found." };

  const base =
    sub?.trial_ends_at && new Date(sub.trial_ends_at) > new Date()
      ? new Date(sub.trial_ends_at)
      : new Date();
  base.setUTCDate(base.getUTCDate() + validated.days);

  const before = await snapshotSubscription(validated.userId);
  const gate = await auditFirst(ctx, {
    action: "subscription.trial_extended",
    targetType: "subscription",
    targetId: validated.userId,
    before,
    severity: "warning",
    after: { trial_ends_at: base.toISOString(), days: validated.days },
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await db.from("subscriptions").upsert(
    {
      user_id: validated.userId,
      plan_id: planId,
      status: "trial",
      trial_ends_at: base.toISOString(),
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );

  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to extend trial." };
  }

  await recordSubscriptionEvent({
    userId: validated.userId,
    eventType: "admin_extended",
    before,
    toStatus: "trial",
    toPlanId: planId,
    actorType: "admin",
    actorId: adminId,
    metadata: {
      kind: "extend_trial",
      days: validated.days,
      trial_ends_at: base.toISOString(),
    },
  });
  await logAdminAction({
    action: "EXTEND_TRIAL",
    targetUserId: validated.userId,
    adminId,
    details: { days: validated.days },
  });
  revalidatePath("/admin/subscriptions");

  return { ok: true };
}

export async function activatePlan(
  userId: string,
  planName: string,
  months: number,
  reason?: string,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;
  const parsed = activatePlanSchema.safeParse({ userId, planName, months });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  }
  const validated = parsed.data;

  const db = adminDb();
  const { data: plan } = await db
    .from("subscription_plans")
    .select("id")
    .eq("name", validated.planName)
    .single();
  if (!plan)
    return { ok: false, error: `Plan "${validated.planName}" not found.` };

  const end = addMonthsClamped(new Date(), validated.months);

  const before = await snapshotSubscription(validated.userId);
  const gate = await auditFirst(ctx, {
    action: "subscription.plan_activated",
    targetType: "subscription",
    targetId: validated.userId,
    reason: reason?.trim() || undefined,
    before,
    severity: "warning",
    after: {
      plan: validated.planName,
      months: validated.months,
      period_end: end.toISOString(),
    },
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await db.from("subscriptions").upsert(
    {
      user_id: validated.userId,
      plan_id: plan.id,
      status: "active",
      is_admin_override: false,
      current_period_end: end.toISOString(),
      trial_ends_at: null,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "user_id" },
  );
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to activate plan." };
  }

  await activateProShops(validated.userId, validated.planName);
  await recordSubscriptionEvent({
    userId: validated.userId,
    eventType: "admin_extended",
    before,
    toStatus: "active",
    toPlanId: plan.id,
    actorType: "admin",
    actorId: adminId,
    metadata: {
      kind: "activate_plan",
      plan: validated.planName,
      months: validated.months,
      period_end: end.toISOString(),
    },
  });
  await logAdminAction({
    action: "ACTIVATE_PLAN",
    targetUserId: validated.userId,
    adminId,
    details: { planName: validated.planName, months: validated.months },
  });
  revalidatePath("/admin/subscriptions");
  revalidatePath("/admin/dashboard");

  return { ok: true };
}

export async function extendSubscription(
  userId: string,
  months: number,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;
  const parsed = extendSubscriptionSchema.safeParse({ userId, months });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  }
  const validated = parsed.data;

  const db = adminDb();
  const { data: sub } = await db
    .from("subscriptions")
    .select(
      "id, current_period_end, subscription_plans!subscriptions_plan_id_fkey(name)",
    )
    .eq("user_id", validated.userId)
    .maybeSingle();

  if (!sub) {
    return {
      ok: false,
      error:
        "No existing subscription found for this user. Use Activate Plan first.",
    };
  }

  const base =
    sub.current_period_end && new Date(sub.current_period_end) > new Date()
      ? new Date(sub.current_period_end)
      : new Date();
  const nextEnd = addMonthsClamped(base, validated.months);

  const before = await snapshotSubscription(validated.userId);
  const gate = await auditFirst(ctx, {
    action: "subscription.period_extended",
    targetType: "subscription",
    targetId: validated.userId,
    before,
    severity: "warning",
    after: { months: validated.months, period_end: nextEnd.toISOString() },
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await db
    .from("subscriptions")
    .update({
      status: "active",
      current_period_end: nextEnd.toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", validated.userId);

  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to extend subscription." };
  }

  const planObj = Array.isArray(sub.subscription_plans)
    ? sub.subscription_plans[0]
    : sub.subscription_plans;
  if (planObj?.name) {
    await activateProShops(validated.userId, planObj.name);
  }

  await recordSubscriptionEvent({
    userId: validated.userId,
    eventType: "admin_extended",
    before,
    toStatus: "active",
    actorType: "admin",
    actorId: adminId,
    metadata: {
      kind: "extend_subscription",
      months: validated.months,
      period_end: nextEnd.toISOString(),
    },
  });
  await logAdminAction({
    action: "EXTEND_SUBSCRIPTION",
    targetUserId: validated.userId,
    adminId,
    details: {
      months: validated.months,
      currentPeriodEnd: nextEnd.toISOString(),
    },
  });
  revalidatePath("/admin/subscriptions");
  revalidatePath("/admin/dashboard");

  return { ok: true };
}

export async function updatePlan(
  planId: string,
  fd: FormData,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const adminId = ctx.adminId;

  const rawNum = (key: string): number | undefined => {
    const v = fd.get(key);
    if (v === null || String(v).trim() === "") return undefined;
    return Number(v);
  };

  const displayNameRaw = fd.get("display_name");
  const parsed = updatePlanSchema.safeParse({
    id: planId,
    display_name:
      displayNameRaw !== null && String(displayNameRaw).trim() !== ""
        ? String(displayNameRaw)
        : undefined,
    price_kes: rawNum("price_kes"),
    annual_discount_pct: rawNum("annual_discount_pct"),
    trial_days: rawNum("trial_days"),
    max_shops: rawNum("max_shops"),
    max_products_per_shop: rawNum("max_products_per_shop"),
    max_staff_per_shop: rawNum("max_staff_per_shop"),
    max_sales_per_month: rawNum("max_sales_per_month"),
    max_rooms_per_shop: rawNum("max_rooms_per_shop"),
    max_categories_per_owner: rawNum("max_categories_per_owner"),
  });

  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid plan configuration.",
    };
  }

  const { id, ...patch } = parsed.data;
  const cleanPatch = Object.fromEntries(
    Object.entries(patch).filter(([, val]) => val !== undefined),
  );
  if (Object.keys(cleanPatch).length === 0) return { ok: true };

  const { data: beforePlan } = await adminDb()
    .from("subscription_plans")
    .select(Object.keys(cleanPatch).join(","))
    .eq("id", id)
    .maybeSingle();

  const gate = await auditFirst(ctx, {
    action: "plan.updated",
    targetType: "plan",
    targetId: id,
    before: beforePlan,
    after: cleanPatch,
    severity: "warning",
  });
  if (!gate.ok) return { ok: false, error: gate.error };
  const { error } = await adminDb()
    .from("subscription_plans")
    .update(cleanPatch)
    .eq("id", id);

  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to update plan." };
  }

  await logEvent({
    category: "other",
    level: "info",
    message: `Admin action: UPDATE_PLAN on plan ${id}`,
    details: { action: "UPDATE_PLAN", planId: id, changes: cleanPatch },
    userId: adminId,
  });

  revalidatePath("/admin/subscriptions");
  revalidatePath("/");

  return { ok: true };
}
