"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { auditFirst } from "@/lib/admin/audit";
import {
  activatePlan,
  type SubActionResult,
} from "@/app/admin/subscriptions/_actions";
import {
  recordSubscriptionEvent,
  snapshotSubscription,
} from "@/lib/subscription/events";
import { pgUuid } from "@/lib/validations/uuid";

const shopIdSchema = pgUuid("Invalid business id");
const MIN_REASON = 5;
const MAX_TRIAL_ADJUST_DAYS = 365;

/** The account that is billed for a business. Resolved on the server from the business id. */
async function billingOwnerOf(shopId: string): Promise<string | null> {
  const db = adminDb();
  const { data: shop } = await db
    .from("shops")
    .select("billing_owner_id")
    .eq("id", shopId)
    .maybeSingle<{ billing_owner_id: string | null }>();
  if (shop?.billing_owner_id) return shop.billing_owner_id;
  const { data: member } = await db
    .from("shop_members")
    .select("user_id")
    .eq("shop_id", shopId)
    .eq("role", "owner")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle<{ user_id: string }>();
  return member?.user_id ?? null;
}

const changePlanSchema = z.object({
  shopId: shopIdSchema,
  planName: z.enum(["trial", "pro", "ultra_pro", "free_forever"]),
  months: z.number().int().min(1).max(60),
  reason: z
    .string()
    .trim()
    .min(MIN_REASON, `Give a reason of at least ${MIN_REASON} characters.`)
    .max(500),
});

/**
 * Change a business's subscription plan by hand (billing.manage). The change is audited with
 * the reason. A hand-set paid plan is NOT counted as revenue until a payment backs it.
 */
export async function changeBusinessPlan(
  shopId: string,
  planName: string,
  months: number,
  reason: string,
): Promise<SubActionResult> {
  await requirePermission("billing.manage");
  const parsed = changePlanSchema.safeParse({
    shopId,
    planName,
    months,
    reason,
  });
  if (!parsed.success)
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  const owner = await billingOwnerOf(parsed.data.shopId);
  if (!owner)
    return { ok: false, error: "This business has no owner to bill." };
  const res = await activatePlan(
    owner,
    parsed.data.planName,
    parsed.data.months,
    parsed.data.reason,
  );
  if (res.ok) revalidatePath(`/admin/shops/${parsed.data.shopId}`);
  return res;
}

const trialSchema = z.object({
  shopId: shopIdSchema,
  days: z
    .number()
    .int()
    .refine((d) => d !== 0, "Choose a number of days other than 0.")
    .refine(
      (d) => Math.abs(d) <= MAX_TRIAL_ADJUST_DAYS,
      `At most ${MAX_TRIAL_ADJUST_DAYS} days at a time.`,
    ),
  reason: z
    .string()
    .trim()
    .min(MIN_REASON, `Give a reason of at least ${MIN_REASON} characters.`)
    .max(500),
});

/**
 * Extend (positive days) or shorten (negative days) a trial. Only a business that is on a trial
 * can be adjusted, and a shortening may not push the end into the past (use Revoke access for
 * that), so a trial can never be ended by accident. Audited before the change.
 */
export async function adjustBusinessTrial(
  shopId: string,
  days: number,
  reason: string,
): Promise<SubActionResult> {
  const ctx = await requirePermission("billing.manage");
  const parsed = trialSchema.safeParse({ shopId, days, reason });
  if (!parsed.success)
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid input.",
    };
  const owner = await billingOwnerOf(parsed.data.shopId);
  if (!owner)
    return { ok: false, error: "This business has no owner to bill." };

  const db = adminDb();
  const { data: sub } = await db
    .from("subscriptions")
    .select("status, plan_id, trial_ends_at")
    .eq("user_id", owner)
    .maybeSingle<{
      status: string;
      plan_id: string;
      trial_ends_at: string | null;
    }>();
  if (!sub || sub.status !== "trial" || !sub.trial_ends_at) {
    return {
      ok: false,
      error: "This business is not on a trial. Use Change plan instead.",
    };
  }

  const newEnd = new Date(sub.trial_ends_at);
  newEnd.setUTCDate(newEnd.getUTCDate() + parsed.data.days);
  if (newEnd.getTime() <= Date.now()) {
    return {
      ok: false,
      error:
        "That would end the trial now. Shorten by fewer days, or use Revoke access.",
    };
  }

  const before = await snapshotSubscription(owner);
  const gate = await auditFirst(ctx, {
    action:
      parsed.data.days > 0
        ? "subscription.trial_extended"
        : "subscription.trial_shortened",
    targetType: "subscription",
    targetId: owner,
    reason: parsed.data.reason,
    before: { trial_ends_at: sub.trial_ends_at },
    after: {
      trial_ends_at: newEnd.toISOString(),
      days: parsed.data.days,
      shopId: parsed.data.shopId,
    },
    severity: "warning",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  const { error } = await db
    .from("subscriptions")
    .update({
      trial_ends_at: newEnd.toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("user_id", owner)
    .eq("status", "trial");
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to change the trial." };
  }

  await recordSubscriptionEvent({
    userId: owner,
    eventType: "admin_extended",
    before,
    toStatus: "trial",
    actorType: "admin",
    actorId: ctx.adminId,
    metadata: {
      kind: "adjust_trial",
      days: parsed.data.days,
      trial_ends_at: newEnd.toISOString(),
    },
  });
  revalidatePath(`/admin/shops/${parsed.data.shopId}`);
  revalidatePath("/admin/subscriptions");
  return { ok: true };
}
