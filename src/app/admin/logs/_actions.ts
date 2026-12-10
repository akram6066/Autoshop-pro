"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { recordAudit, auditFirst } from "@/lib/admin/audit";
import { logEvent } from "@/lib/admin/logger";
import { logIdSchema } from "@/lib/admin/schemas";
import { z } from "zod";
import { revalidatePath } from "next/cache";

const categorySchema = z
  .string()
  .max(100)
  .regex(/^[a-z_]+$/, "Invalid category")
  .optional();

const levelSchema = z.enum(["error", "warning", "info"]).optional();

// Permanent-delete tombstones in admin_logs back the already_deleted idempotency
// check in admin_permanently_delete_shop, so bulk log cleanup preserves them.
const EXCLUDE_SHOP_TOMBSTONES =
  "details.is.null,details->>action.is.null,details->>action.neq.PERMANENT_DELETE_SHOP";

export async function deleteLog(id: string) {
  await requirePermission("system.manage");
  const parsed = logIdSchema.safeParse({ id });
  if (!parsed.success) return;
  const { error } = await adminDb()
    .from("admin_logs")
    .delete()
    .eq("id", parsed.data.id)
    .or(EXCLUDE_SHOP_TOMBSTONES);
  if (error) throw new Error("Failed to delete the log entry");
  revalidatePath("/admin/logs");
}

export async function clearLogs(category?: string, level?: string) {
  const ctx = await requirePermission("system.manage");
  const adminId = ctx.adminId;
  const validCategory = categorySchema.parse(category || undefined);
  const validLevel = levelSchema.parse(level || undefined);

  // Wiping logs is itself recorded in the immutable audit trail FIRST (fail closed).
  await recordAudit(ctx, {
    action: "logs.cleared",
    targetType: "admin_logs",
    after: { category: validCategory ?? "all", level: validLevel ?? "all" },
    severity: "warning",
  });

  let q = adminDb().from("admin_logs").delete().or(EXCLUDE_SHOP_TOMBSTONES);
  if (validCategory) q = q.eq("category", validCategory);
  if (validLevel) q = q.eq("level", validLevel);
  const { error: clearErr } = await q;
  if (clearErr) throw new Error("Failed to clear logs");

  await logEvent({
    category: "other",
    level: "info",
    message: `Admin action: CLEAR_LOGS (category=${validCategory ?? "all"}, level=${validLevel ?? "all"})`,
    details: {
      action: "CLEAR_LOGS",
      category: validCategory ?? null,
      level: validLevel ?? null,
    },
    userId: adminId,
  });

  revalidatePath("/admin/logs");
  revalidatePath("/admin/dashboard");
}

export async function pruneOldLogs() {
  const ctx = await requirePermission("system.manage");
  const adminId = ctx.adminId;
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const gate = await auditFirst(ctx, {
    action: "logs.pruned",
    targetType: "admin_logs",
    after: { olderThan: cutoff },
  });
  if (!gate.ok) throw new Error(gate.error);

  const { error: pruneErr } = await adminDb()
    .from("admin_logs")
    .delete()
    .lt("created_at", cutoff)
    .or(EXCLUDE_SHOP_TOMBSTONES);
  if (pruneErr) {
    await gate.failed();
    throw new Error("Failed to prune logs");
  }

  await logEvent({
    category: "other",
    level: "info",
    message: "Admin action: PRUNE_OLD_LOGS (>90 days)",
    details: { action: "PRUNE_OLD_LOGS", cutoff },
    userId: adminId,
  });

  revalidatePath("/admin/logs");
}

export async function countOldLogs(): Promise<number> {
  await requirePermission("system.view");
  const cutoff = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
  const { count } = await adminDb()
    .from("admin_logs")
    .select("id", { count: "exact", head: true })
    .lt("created_at", cutoff)
    .or(EXCLUDE_SHOP_TOMBSTONES);
  return count ?? 0;
}
