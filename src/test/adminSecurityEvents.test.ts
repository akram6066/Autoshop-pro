// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const recordSecurityEvent = vi.fn();
const getUser = vi.fn();
let adminRow: { role: string } | null = null;
const redirect = vi.fn((to: string) => {
  throw new Error(`REDIRECT:${to}`);
});

vi.mock("server-only", () => ({}));
vi.mock("next/navigation", () => ({ redirect: (to: string) => redirect(to) }));
vi.mock("react", async (orig) => ({
  ...(await orig<typeof import("react")>()),
  cache: <T>(fn: T) => fn,
}));
vi.mock("@/lib/supabase/server", () => ({
  createServerSupabaseClient: async () => ({ auth: { getUser } }),
}));
vi.mock("@/lib/admin/audit", () => ({
  recordSecurityEvent: (...a: unknown[]) => recordSecurityEvent(...a),
}));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    from: (table: string) => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () =>
            table === "platform_admins"
              ? { data: adminRow }
              : { data: { full_name: "Ann" } },
        }),
      }),
    }),
  }),
}));

const { requirePermission, requirePermissionPage, requireAdminShell } =
  await import("@/lib/admin/require-admin");

const signedIn = (id = "u1", lastSignIn = "2026-12-09T10:00:00.000Z") =>
  getUser.mockResolvedValue({
    data: { user: { id, email: "a@b.test", last_sign_in_at: lastSignIn } },
  });

beforeEach(() => {
  recordSecurityEvent.mockReset();
  getUser.mockReset();
  redirect.mockClear();
  adminRow = null;
});

describe("denied access is recorded", () => {
  it("a signed-in user who is not an admin, calling an admin action", async () => {
    signedIn("customer-1");
    await expect(requirePermission("billing.manage")).rejects.toThrow(
      "Forbidden",
    );
    expect(recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "customer-1",
        role: null,
        action: "admin.access_denied",
        severity: "warning",
      }),
    );
    expect(recordSecurityEvent.mock.calls[0][0].targetId).toMatch(
      /^billing\.manage@\d{4}-\d{2}-\d{2}T\d{2}$/,
    );
  });

  it("an admin whose role lacks the permission, on an action and on a page", async () => {
    signedIn("billing-1");
    adminRow = { role: "billing_admin" };
    await expect(requirePermission("users.delete")).rejects.toThrow(
      "Forbidden",
    );
    await expect(requirePermissionPage("users.delete")).rejects.toThrow(
      "REDIRECT:/admin/dashboard",
    );
    expect(recordSecurityEvent).toHaveBeenCalledTimes(2);
    expect(recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "billing-1", role: "billing_admin" }),
    );
  });

  it("a non-admin opening the admin area", async () => {
    signedIn("customer-2");
    await expect(requireAdminShell()).rejects.toThrow("REDIRECT:/dashboard");
    expect(recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "customer-2", role: null }),
    );
    expect(recordSecurityEvent.mock.calls[0][0].targetId).toMatch(
      /^admin\.shell@/,
    );
  });

  it("nothing is recorded when the caller is not signed in (there is no identity to record)", async () => {
    getUser.mockResolvedValue({ data: { user: null } });
    await expect(requirePermission("billing.manage")).rejects.toThrow(
      "Unauthenticated",
    );
    expect(recordSecurityEvent).not.toHaveBeenCalled();
  });

  it("nothing is recorded when access is allowed", async () => {
    signedIn("super-1");
    adminRow = { role: "super_admin" };
    await expect(requirePermission("billing.manage")).resolves.toMatchObject({
      adminId: "super-1",
    });
    expect(recordSecurityEvent).not.toHaveBeenCalled();
  });
});

describe("admin sign-in is recorded", () => {
  it("entering the admin area records the session's sign-in time as the target", async () => {
    signedIn("super-1", "2026-12-09T10:00:00.000Z");
    adminRow = { role: "super_admin" };
    await requireAdminShell();
    expect(recordSecurityEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: "super-1",
        role: "super_admin",
        action: "admin.login",
        targetType: "session",
        targetId: "2026-12-09T10:00:00.000Z",
      }),
    );
  });

  it("only the shell records it, not every action or page", async () => {
    signedIn("super-1");
    adminRow = { role: "super_admin" };
    await requirePermission("dashboard.view");
    await requirePermissionPage("dashboard.view");
    expect(recordSecurityEvent).not.toHaveBeenCalled();
  });
});
