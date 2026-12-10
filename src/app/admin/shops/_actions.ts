"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import {
  recordAudit,
  recordAuditBestEffort,
  auditFirst,
} from "@/lib/admin/audit";
import { logEvent } from "@/lib/admin/logger";
import { updateShopSchema, shopIdSchema } from "@/lib/admin/schemas";
import { revalidatePath } from "next/cache";

const MIN_REASON = 5;

export type ShopActionResult = { ok: true } | { ok: false; message: string };

export async function updateShop(
  id: string,
  name: string,
  address: string,
): Promise<ShopActionResult> {
  const ctx = await requirePermission("businesses.manage");
  const adminId = ctx.adminId;
  const parsed = updateShopSchema.safeParse({
    id,
    name,
    address: address || null,
  });
  if (!parsed.success) {
    return {
      ok: false,
      message: parsed.error.issues[0]?.message ?? "Invalid shop details.",
    };
  }
  const validated = parsed.data;

  const { data: beforeShop } = await adminDb()
    .from("shops")
    .select("name, address")
    .eq("id", validated.id)
    .maybeSingle();

  const gate = await auditFirst(ctx, {
    action: "business.updated",
    targetType: "business",
    targetId: validated.id,
    before: beforeShop,
    after: { name: validated.name.trim(), address: validated.address ?? null },
  });
  if (!gate.ok) return { ok: false, message: gate.error };

  const { error } = await adminDb()
    .from("shops")
    .update({ name: validated.name.trim(), address: validated.address ?? null })
    .eq("id", validated.id);

  if (error) {
    await gate.failed();
    return { ok: false, message: "Failed to update shop." };
  }

  await logEvent({
    category: "shop_management",
    level: "info",
    message: `Admin action: UPDATE_SHOP on shop ${validated.id}`,
    details: {
      action: "UPDATE_SHOP",
      shop_id: validated.id,
      name: validated.name.trim(),
      address: validated.address ?? null,
    },
    userId: adminId,
    shopId: validated.id,
  });

  revalidatePath("/admin/shops");
  return { ok: true };
}

export async function deleteShop(
  id: string,
  reason?: string,
): Promise<ShopActionResult> {
  const ctx = await requirePermission("businesses.manage");
  const adminId = ctx.adminId;
  const parsed = shopIdSchema.safeParse({ id });
  if (!parsed.success) {
    return { ok: false, message: "Invalid shop id." };
  }
  const validId = parsed.data.id;
  const db = adminDb();

  try {
    await recordAudit(ctx, {
      action: "business.soft_deleted",
      targetType: "business",
      targetId: validId,
      reason,
      severity: "warning",
    });
  } catch {
    return {
      ok: false,
      message:
        "Could not record this in the audit trail, so nothing was changed.",
    };
  }

  // One transactional database function (soft delete + moving members' active-shop pointer).
  const { error: rpcError } = await db.rpc("admin_soft_delete_shop", {
    p_shop_id: validId,
    p_admin_id: adminId,
  });

  if (rpcError) {
    return {
      ok: false,
      message:
        rpcError.code === "42501" || rpcError.code === "P0002"
          ? rpcError.message
          : "Failed to move shop to trash.",
    };
  }

  revalidatePath("/admin/shops");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}

/**
 * Suspend or reactivate a business. Suspension is enforced in the database (inserts of new
 * sales, products, customers, stock movements, ... are refused); the business can still be
 * read. A reason is required to suspend. Audited before the change (fail closed).
 */
export async function setBusinessSuspension(
  id: string,
  suspend: boolean,
  reason?: string,
): Promise<ShopActionResult> {
  const ctx = await requirePermission("businesses.manage");
  const parsed = shopIdSchema.safeParse({ id });
  if (!parsed.success) return { ok: false, message: "Invalid shop id." };
  const cleanReason = reason?.trim() ?? "";
  if (suspend && cleanReason.length < MIN_REASON) {
    return {
      ok: false,
      message:
        "A reason of at least 5 characters is required to suspend a business.",
    };
  }

  const db = adminDb();
  const { data: shop } = await db
    .from("shops")
    .select("name, deleted_at, suspended_at")
    .eq("id", parsed.data.id)
    .maybeSingle<{
      name: string;
      deleted_at: string | null;
      suspended_at: string | null;
    }>();
  if (!shop) return { ok: false, message: "That business no longer exists." };
  if (shop.deleted_at)
    return { ok: false, message: "Restore the business from the trash first." };
  if (suspend === !!shop.suspended_at) return { ok: true };

  try {
    await recordAudit(ctx, {
      action: suspend ? "business.suspended" : "business.reactivated",
      targetType: "business",
      targetId: parsed.data.id,
      before: { suspended: !suspend, name: shop.name },
      after: { suspended: suspend },
      reason: cleanReason || undefined,
      severity: "warning",
    });
  } catch {
    return {
      ok: false,
      message:
        "Could not record this in the audit trail, so nothing was changed.",
    };
  }

  const { error } = await db
    .from("shops")
    .update(
      suspend
        ? {
            suspended_at: new Date().toISOString(),
            suspended_reason: cleanReason,
            suspended_by: ctx.adminId,
          }
        : { suspended_at: null, suspended_reason: null, suspended_by: null },
    )
    .eq("id", parsed.data.id)
    .is("deleted_at", null);
  if (error) return { ok: false, message: "Failed to update the business." };

  revalidatePath("/admin/shops");
  revalidatePath(`/admin/shops/${parsed.data.id}`);
  revalidatePath("/admin/dashboard");
  return { ok: true };
}

export async function restoreShop(id: string): Promise<ShopActionResult> {
  const ctx = await requirePermission("businesses.manage");
  const adminId = ctx.adminId;
  const parsed = shopIdSchema.safeParse({ id });
  if (!parsed.success) {
    return { ok: false, message: "Invalid shop id." };
  }
  const validId = parsed.data.id;

  const gate = await auditFirst(ctx, {
    action: "business.restored",
    targetType: "business",
    targetId: validId,
  });
  if (!gate.ok) return { ok: false, message: gate.error };

  const { error } = await adminDb()
    .from("shops")
    .update({ deleted_at: null, deleted_by: null })
    .eq("id", validId)
    .not("deleted_at", "is", null);

  if (error) {
    await gate.failed();
    return { ok: false, message: "Failed to restore shop." };
  }

  await logEvent({
    category: "shop_management",
    level: "info",
    message: `Admin action: RESTORE_SHOP on shop ${validId}`,
    details: { action: "RESTORE_SHOP", shop_id: validId },
    userId: adminId,
    shopId: validId,
  });

  revalidatePath("/admin/shops");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}

/**
 * Result of a permanent shop deletion. Returned (not thrown): the bundled Next.js
 * guide says expected errors are modelled as return values, and a thrown message
 * is redacted in production builds, which would hide the actionable text.
 */
export type PermanentDeleteResult =
  | { ok: true; status: "deleted" | "already_deleted"; shopName?: string }
  | { ok: false; code: string; message: string };

export type PermanentDeleteAllResult = {
  ok: boolean;
  deleted: number;
  alreadyDeleted: number;
  failed: Array<{
    shopId: string;
    shopName: string;
    code: string;
    message: string;
  }>;
};

// SQLSTATEs raised by admin_permanently_delete_shop (and room guards) with an
// admin-safe message where the transaction definitely rolled back cleanly.
const ACTIONABLE = new Set([
  "42501",
  "P0002",
  "55000",
  "23503",
  "55P03",
  "23001",
]);
const MISSING_RPC = new Set(["PGRST202", "42883"]);

async function deleteOneShop(
  db: ReturnType<typeof adminDb>,
  shopId: string,
  adminId: string,
): Promise<PermanentDeleteResult> {
  const { data, error } = await db.rpc("admin_permanently_delete_shop", {
    p_shop_id: shopId,
    p_admin_id: adminId,
  });

  if (error) {
    const code = error.code ?? "unknown";
    await logEvent({
      category: "shop_management",
      level: "error",
      message: `PERMANENT_DELETE_SHOP failed (${code})`,
      details: { shop_id: shopId, code, error: error.message },
      userId: adminId,
    });
    const message = ACTIONABLE.has(code)
      ? error.message
      : MISSING_RPC.has(code)
        ? "Permanent shop deletion database function is not installed yet. Run pending Supabase migrations and reload the schema cache."
        : "The result is unknown. Check the trash list; retrying is safe.";
    return { ok: false, code, message };
  }

  const result = data as { status?: string; shop_name?: string } | null;
  return {
    ok: true,
    status:
      result?.status === "already_deleted" ? "already_deleted" : "deleted",
    shopName: result?.shop_name,
  };
}

const PURGE_CONFIRM_PHRASE = "DELETE ALL";

const refusal = (message: string): PermanentDeleteAllResult => ({
  ok: false,
  deleted: 0,
  alreadyDeleted: 0,
  failed: [{ shopId: "", shopName: "", code: "confirm", message }],
});

export async function permanentlyDeleteAllShops(
  confirmPhrase: string,
  reason: string,
): Promise<PermanentDeleteAllResult> {
  const ctx = await requirePermission("businesses.destroy");
  const adminId = ctx.adminId;
  const db = adminDb();

  // Enforced here, not just in the modal.
  if (confirmPhrase?.trim() !== PURGE_CONFIRM_PHRASE) {
    return refusal(`Type ${PURGE_CONFIRM_PHRASE} to confirm.`);
  }
  if (!reason || reason.trim().length < MIN_REASON) {
    return refusal("A reason of at least 5 characters is required.");
  }

  const { data: shops, error } = await db
    .from("shops")
    .select("id, name")
    .not("deleted_at", "is", null);

  if (error) {
    return {
      ok: false,
      deleted: 0,
      alreadyDeleted: 0,
      failed: [
        {
          shopId: "",
          shopName: "",
          code: error.code ?? "unknown",
          message: "Could not read the trash. Try again.",
        },
      ],
    };
  }

  const out: PermanentDeleteAllResult = {
    ok: true,
    deleted: 0,
    alreadyDeleted: 0,
    failed: [],
  };

  // The audit record (with every business about to go) is written FIRST; if it fails, nothing is deleted.
  try {
    await recordAudit(ctx, {
      action: "business.purged_all",
      targetType: "business",
      before: {
        businesses: (shops ?? []).map((x) => ({ id: x.id, name: x.name })),
      },
      reason: reason.trim(),
      severity: "critical",
    });
  } catch {
    return refusal(
      "Could not record this in the audit trail, so nothing was deleted.",
    );
  }

  // One atomic RPC per shop: a shop is either fully deleted or untouched, and one
  // shop that cannot be deleted never blocks the others.
  for (const shop of shops ?? []) {
    const r = await deleteOneShop(db, shop.id, adminId);
    if (!r.ok) {
      out.failed.push({
        shopId: shop.id,
        shopName: shop.name,
        code: r.code,
        message: r.message,
      });
    } else if (r.status === "already_deleted") {
      out.alreadyDeleted++;
    } else {
      out.deleted++;
    }
  }
  out.ok = out.failed.length === 0;

  // The record written above states the INTENT; this one states the OUTCOME.
  await recordAuditBestEffort(ctx, {
    action: out.ok
      ? "business.purged_all.completed"
      : "business.purged_all.partial",
    targetType: "business",
    after: {
      deleted: out.deleted,
      alreadyDeleted: out.alreadyDeleted,
      failed: out.failed.map((f) => ({ shopId: f.shopId, code: f.code })),
    },
    severity: out.ok ? "critical" : "warning",
  });

  revalidatePath("/admin/shops");
  revalidatePath("/admin/dashboard");
  return out;
}

export async function permanentlyDeleteShop(
  id: string,
  confirmName: string,
  reason: string,
): Promise<PermanentDeleteResult> {
  const ctx = await requirePermission("businesses.destroy");
  const adminId = ctx.adminId;
  const parsed = shopIdSchema.safeParse({ id });
  if (!parsed.success) {
    return { ok: false, code: "22P02", message: "Invalid shop id." };
  }
  if (!reason || reason.trim().length < MIN_REASON) {
    return {
      ok: false,
      code: "confirm",
      message: "A reason of at least 5 characters is required.",
    };
  }

  // The typed name is verified against the database, not against what the browser sent.
  const { data: shop } = await adminDb()
    .from("shops")
    .select("name, deleted_at")
    .eq("id", parsed.data.id)
    .maybeSingle<{ name: string; deleted_at: string | null }>();
  if (!shop) {
    return {
      ok: false,
      code: "P0002",
      message: "That business no longer exists.",
    };
  }
  if (!shop.deleted_at) {
    return {
      ok: false,
      code: "55000",
      message: "Move the business to the trash before deleting it permanently.",
    };
  }
  if (confirmName?.trim() !== shop.name.trim()) {
    return {
      ok: false,
      code: "confirm",
      message: "The typed name does not match the business name.",
    };
  }

  try {
    await recordAudit(ctx, {
      action: "business.purged",
      targetType: "business",
      targetId: parsed.data.id,
      before: { name: shop.name },
      reason: reason.trim(),
      severity: "critical",
    });
  } catch {
    return {
      ok: false,
      code: "audit",
      message:
        "Could not record this in the audit trail, so nothing was deleted.",
    };
  }

  const result = await deleteOneShop(adminDb(), parsed.data.id, adminId);

  // The record written above states the INTENT; this one states the OUTCOME.
  await recordAuditBestEffort(ctx, {
    action: result.ok ? "business.purge_completed" : "business.purge_failed",
    targetType: "business",
    targetId: parsed.data.id,
    after: result.ok ? { status: result.status } : { code: result.code },
    severity: result.ok ? "critical" : "warning",
  });

  if (result.ok) {
    revalidatePath("/admin/shops");
    revalidatePath("/admin/dashboard");
  }
  return result;
}
