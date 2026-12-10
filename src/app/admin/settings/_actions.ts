"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { auditFirst } from "@/lib/admin/audit";
import { logEvent } from "@/lib/admin/logger";
import { saveTrialSettingsSchema } from "@/lib/admin/schemas";
import { revalidatePath } from "next/cache";

export async function saveTrialSettings(
  enabled: boolean,
  days: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requirePermission("settings.manage");
  const adminId = ctx.adminId;
  const parsed = saveTrialSettingsSchema.safeParse({ enabled, days });
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Invalid trial settings.",
    };
  }
  const validated = parsed.data;

  const gate = await auditFirst(ctx, {
    action: "settings.trial_changed",
    targetType: "setting",
    targetId: "trial",
    after: { enabled: validated.enabled, days: validated.days },
    severity: "warning",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  const { error } = await adminDb()
    .from("app_settings")
    .upsert({
      key: "trial",
      value: { enabled: validated.enabled, days: validated.days },
      updated_at: new Date().toISOString(),
    });
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to save trial settings." };
  }

  await logEvent({
    category: "other",
    level: "info",
    message: `Admin action: SAVE_TRIAL_SETTINGS (enabled=${validated.enabled}, days=${validated.days})`,
    details: {
      action: "SAVE_TRIAL_SETTINGS",
      enabled: validated.enabled,
      days: validated.days,
    },
    userId: adminId,
  });

  revalidatePath("/admin/settings");
  revalidatePath("/choose-plan");
  return { ok: true };
}

/** Days a paid plan keeps its paid limits after the period ends (0 = none). Matches the DB cap. */
export async function saveBillingSettings(
  graceDays: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const ctx = await requirePermission("settings.manage");
  const adminId = ctx.adminId;
  if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 30) {
    return {
      ok: false,
      error: "Grace period must be a whole number from 0 to 30 days.",
    };
  }
  const gate = await auditFirst(ctx, {
    action: "settings.billing_changed",
    targetType: "setting",
    targetId: "billing",
    after: { grace_days: graceDays },
    severity: "warning",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  const { error } = await adminDb()
    .from("app_settings")
    .upsert({
      key: "billing",
      value: { grace_days: graceDays },
      updated_at: new Date().toISOString(),
    });
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to save billing settings." };
  }

  await logEvent({
    category: "other",
    level: "info",
    message: `Admin action: SAVE_BILLING_SETTINGS (grace_days=${graceDays})`,
    details: { action: "SAVE_BILLING_SETTINGS", grace_days: graceDays },
    userId: adminId,
  });
  revalidatePath("/admin/settings");
  return { ok: true };
}
