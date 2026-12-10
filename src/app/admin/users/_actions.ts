"use server";

import { adminDb } from "@/lib/admin/db";
import { requirePermission } from "@/lib/admin/require-admin";
import { logAdminAction } from "@/lib/admin/logger";
import { recordAudit, auditFirst } from "@/lib/admin/audit";
import type { AdminRole } from "@/lib/admin/permissions";
import {
  createAdminUserSchema,
  setAdminRoleSchema,
  deleteUserSchema,
} from "@/lib/admin/schemas";
import { revalidatePath } from "next/cache";

export type UserActionResult = { ok: true } | { ok: false; error: string };

export async function createAdminUser(
  fullName: string,
  email: string,
  password: string,
  role: AdminRole,
): Promise<{ error?: string }> {
  const ctx = await requirePermission("admins.manage");
  const adminId = ctx.adminId;
  const parsed = createAdminUserSchema.safeParse({
    fullName,
    email,
    password,
    role,
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Invalid input." };
  }

  const db = adminDb();
  const { data, error } = await db.auth.admin.createUser({
    email: parsed.data.email,
    password: parsed.data.password,
    email_confirm: true,
    user_metadata: { full_name: parsed.data.fullName },
  });

  if (error || !data?.user) {
    return { error: error?.message ?? "Failed to create admin user." };
  }

  // Profile first (no admin flag), then the role row; its trigger mirrors profiles.is_admin.
  const { error: profileErr } = await db
    .from("profiles")
    .upsert(
      { id: data.user.id, full_name: parsed.data.fullName },
      { onConflict: "id" },
    );
  const { error: roleErr } = profileErr
    ? { error: profileErr }
    : await db.from("platform_admins").insert({
        user_id: data.user.id,
        role: parsed.data.role,
        granted_by: adminId,
      });

  if (roleErr) {
    // Roll back the newly created auth user so an unpromoted orphan isn't left behind
    await db.auth.admin.deleteUser(data.user.id).catch(() => undefined);
    return { error: "Failed to assign admin privileges to the new account." };
  }

  try {
    await recordAudit(ctx, {
      action: "admin.created",
      targetType: "user",
      targetId: data.user.id,
      after: { role: parsed.data.role, email: parsed.data.email },
      severity: "critical",
    });
  } catch {
    // No audit record, no new administrator: undo the account and its role.
    await db.from("platform_admins").delete().eq("user_id", data.user.id);
    await db.auth.admin.deleteUser(data.user.id).catch(() => undefined);
    return {
      error:
        "Could not record this in the audit trail, so the admin was not created.",
    };
  }
  await logAdminAction({
    action: "CREATE_ADMIN_USER",
    targetUserId: data.user.id,
    adminId,
    details: { email: parsed.data.email, fullName: parsed.data.fullName },
  });

  revalidatePath("/admin/users");
  return {};
}

export async function setAdminRole(
  userId: string,
  role: AdminRole | null,
  reason?: string,
): Promise<UserActionResult> {
  const ctx = await requirePermission("admins.manage");
  const adminId = ctx.adminId;
  const parsed = setAdminRoleSchema.safeParse({ userId, role, reason });
  if (!parsed.success) {
    return { ok: false, error: "Invalid request." };
  }
  const { userId: targetId, role: newRole } = parsed.data;

  if (targetId === adminId) {
    return { ok: false, error: "You cannot change your own admin role." };
  }

  const db = adminDb();
  const { data: current } = await db
    .from("platform_admins")
    .select("role")
    .eq("user_id", targetId)
    .maybeSingle<{ role: AdminRole }>();
  if (!current && newRole === null) {
    return { ok: false, error: "That user is not an administrator." };
  }
  if (current?.role === newRole) return { ok: true };

  // Recorded BEFORE the change; if the audit write fails, nothing changes.
  const gate = await auditFirst(ctx, {
    action:
      newRole === null
        ? "admin.revoked"
        : current
          ? "admin.role_changed"
          : "admin.granted",
    targetType: "user",
    targetId,
    before: { role: current?.role ?? null },
    after: { role: newRole },
    reason: parsed.data.reason,
    severity: "critical",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  // The database also refuses to remove the last super_admin (trigger), so this holds even
  // under concurrent requests; the message below is the friendly version of that error.
  const { error } =
    newRole === null
      ? await db.from("platform_admins").delete().eq("user_id", targetId)
      : await db
          .from("platform_admins")
          .upsert(
            { user_id: targetId, role: newRole, granted_by: adminId },
            { onConflict: "user_id" },
          );

  if (error) {
    await gate.failed();
    return {
      ok: false,
      error: /last super_admin/i.test(error.message)
        ? "Cannot remove the last Super Admin."
        : "Failed to update admin role.",
    };
  }

  await logAdminAction({
    action: newRole === null ? "REVOKE_ADMIN" : "SET_ADMIN_ROLE",
    targetUserId: targetId,
    adminId,
    details: { role: newRole },
  });

  revalidatePath("/admin/users");
  return { ok: true };
}

/**
 * Suspend or reactivate a user account (auth-level ban: they cannot sign in or refresh a
 * session; an already-issued access token lapses within its lifetime). Platform admins must
 * have their role removed first, so an admin can never be locked out by a lower role.
 */
export async function setUserSuspension(
  userId: string,
  suspend: boolean,
  reason?: string,
): Promise<UserActionResult> {
  const ctx = await requirePermission("users.manage");
  const parsed = deleteUserSchema.safeParse({ userId });
  if (!parsed.success) return { ok: false, error: "Invalid user ID." };
  const targetId = parsed.data.userId;
  if (targetId === ctx.adminId) {
    return { ok: false, error: "You cannot suspend your own account." };
  }
  const cleanReason = reason?.trim() ?? "";
  if (suspend && cleanReason.length < 5) {
    return {
      ok: false,
      error:
        "A reason of at least 5 characters is required to suspend an account.",
    };
  }

  const db = adminDb();
  const { data: targetAdmin } = await db
    .from("platform_admins")
    .select("role")
    .eq("user_id", targetId)
    .maybeSingle();
  if (suspend && targetAdmin) {
    return {
      ok: false,
      error: "Remove this person's admin role before suspending the account.",
    };
  }

  const gate = await auditFirst(ctx, {
    action: suspend ? "user.suspended" : "user.reactivated",
    targetType: "user",
    targetId,
    after: { suspended: suspend },
    reason: cleanReason || undefined,
    severity: "warning",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  const { error } = await db.auth.admin.updateUserById(targetId, {
    // ~100 years: effectively indefinite, lifted by reactivating.
    ban_duration: suspend ? "876000h" : "none",
  });
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to update the account." };
  }

  revalidatePath("/admin/users");
  return { ok: true };
}

export async function deleteUser(userId: string): Promise<UserActionResult> {
  const ctx = await requirePermission("users.delete");
  const adminId = ctx.adminId;
  const parsed = deleteUserSchema.safeParse({ userId });
  if (!parsed.success) {
    return { ok: false, error: "Invalid user ID." };
  }
  const { userId: validUserId } = parsed.data;

  if (validUserId === adminId) {
    return { ok: false, error: "You cannot delete your own account." };
  }

  const db = adminDb();
  const { data: targetProfile } = await db
    .from("profiles")
    .select("full_name")
    .eq("id", validUserId)
    .maybeSingle();

  const { data: targetAdmin } = await db
    .from("platform_admins")
    .select("role")
    .eq("user_id", validUserId)
    .maybeSingle<{ role: AdminRole }>();
  if (targetAdmin?.role === "super_admin") {
    const { count } = await db
      .from("platform_admins")
      .select("user_id", { count: "exact", head: true })
      .eq("role", "super_admin")
      .neq("user_id", validUserId);
    if ((count ?? 0) === 0) {
      return { ok: false, error: "Cannot delete the last Super Admin." };
    }
  }

  const gate = await auditFirst(ctx, {
    action: "user.deleted",
    targetType: "user",
    targetId: validUserId,
    before: {
      name: targetProfile?.full_name ?? null,
      adminRole: targetAdmin?.role ?? null,
    },
    severity: "critical",
  });
  if (!gate.ok) return { ok: false, error: gate.error };

  const { error } = await db.auth.admin.deleteUser(validUserId);
  if (error) {
    await gate.failed();
    return { ok: false, error: "Failed to delete user." };
  }

  await logAdminAction({
    action: "DELETE_USER",
    targetUserId: validUserId,
    adminId,
  });

  revalidatePath("/admin/users");
  revalidatePath("/admin/dashboard");
  return { ok: true };
}
