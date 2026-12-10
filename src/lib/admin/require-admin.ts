import "server-only";
import { cache } from "react";
import { redirect } from "next/navigation";
import { createServerSupabaseClient } from "@/lib/supabase/server";
import { adminDb } from "@/lib/admin/db";
import { recordSecurityEvent } from "@/lib/admin/audit";
import {
  hasPermission,
  isAdminRole,
  type AdminRole,
  type Permission,
} from "@/lib/admin/permissions";

export interface AdminContext {
  adminId: string;
  email: string | null;
  fullName: string | null;
  role: AdminRole;
  /** The auth session's last sign-in time; identifies one sign-in for the audit trail. */
  lastSignInAt: string | null;
}

type AdminAuthOutcome =
  | { status: "ok"; ctx: AdminContext }
  | { status: "unauthenticated" }
  | { status: "forbidden"; userId: string };

/**
 * Who is calling, and what is their platform role? The session proves identity (getUser
 * validates the JWT with the auth server); the ROLE is read from platform_admins with the
 * service role, because clients have no access to that table. profiles.is_admin is a mirror
 * and is never trusted on its own.
 */
const resolveAdminContext = cache(async (): Promise<AdminAuthOutcome> => {
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { status: "unauthenticated" };

  const db = adminDb();
  const [{ data: admin }, { data: profile }] = await Promise.all([
    db
      .from("platform_admins")
      .select("role")
      .eq("user_id", user.id)
      .maybeSingle<{ role: string }>(),
    db
      .from("profiles")
      .select("full_name")
      .eq("id", user.id)
      .maybeSingle<{ full_name: string | null }>(),
  ]);

  if (!admin || !isAdminRole(admin.role))
    return { status: "forbidden", userId: user.id };
  return {
    status: "ok",
    ctx: {
      adminId: user.id,
      email: user.email ?? null,
      fullName: profile?.full_name ?? null,
      role: admin.role,
      lastSignInAt: user.last_sign_in_at ?? null,
    },
  };
});

/**
 * A signed-in user reached an admin page or action they may not use. Recorded at most once per
 * hour per permission (the audit table's unique index), so it is a signal, not a flood.
 */
async function recordDenied(
  userId: string,
  role: AdminRole | null,
  permission: string,
): Promise<void> {
  await recordSecurityEvent({
    userId,
    role,
    action: "admin.access_denied",
    targetType: "permission",
    targetId: `${permission}@${new Date().toISOString().slice(0, 13)}`,
    severity: "warning",
    reason: role
      ? "Role does not hold this permission."
      : "Not a platform administrator.",
  });
}

/**
 * Server Actions and handlers: the caller must be a platform admin whose role holds
 * `permission`. Throws otherwise (callers return a safe error; nothing is leaked).
 */
export async function requirePermission(
  permission: Permission,
): Promise<AdminContext> {
  const outcome = await resolveAdminContext();
  if (outcome.status === "unauthenticated") throw new Error("Unauthenticated");
  if (outcome.status === "forbidden") {
    await recordDenied(outcome.userId, null, permission);
    throw new Error("Forbidden");
  }
  if (!hasPermission(outcome.ctx.role, permission)) {
    await recordDenied(outcome.ctx.adminId, outcome.ctx.role, permission);
    throw new Error("Forbidden");
  }
  return outcome.ctx;
}

/**
 * Pages and layouts: same check, but redirects. Deduplicated per request by React.cache(),
 * and called in each page so a soft navigation (where the layout does not re-render) is
 * still guarded.
 */
export async function requirePermissionPage(
  permission: Permission,
): Promise<AdminContext> {
  const outcome = await resolveAdminContext();
  if (outcome.status === "unauthenticated") redirect("/login");
  if (outcome.status === "forbidden") {
    await recordDenied(outcome.userId, null, permission);
    redirect("/dashboard");
  }
  if (outcome.status === "ok" && !hasPermission(outcome.ctx.role, permission)) {
    await recordDenied(outcome.ctx.adminId, outcome.ctx.role, permission);
    redirect("/admin/dashboard");
  }
  return (outcome as { ctx: AdminContext }).ctx;
}

/** The admin shell: any platform admin may enter; each page then checks its own permission. */
export async function requireAdminShell(): Promise<AdminContext> {
  const outcome = await resolveAdminContext();
  if (outcome.status === "unauthenticated") redirect("/login");
  if (outcome.status === "forbidden") {
    await recordDenied(outcome.userId, null, "admin.shell");
    redirect("/dashboard");
  }
  const { ctx } = outcome as { ctx: AdminContext };
  // One row per sign-in: the target is this session's sign-in time, and a repeat is ignored.
  if (ctx.lastSignInAt) {
    await recordSecurityEvent({
      userId: ctx.adminId,
      role: ctx.role,
      action: "admin.login",
      targetType: "session",
      targetId: ctx.lastSignInAt,
    });
  }
  return ctx;
}
