// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const audits: Row[] = [];
let auditError: { message: string } | null = null;
const updateUser = vi.fn();
const deleteAuthUser = vi.fn();
const createUser = vi.fn();
const adminsDelete = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("@/lib/admin/logger", () => ({
  logAdminAction: vi.fn(),
  logEvent: vi.fn(),
}));
vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: async () => ({ adminId: "admin-1", role: "super_admin" }),
}));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    auth: {
      admin: {
        updateUserById: updateUser,
        deleteUser: deleteAuthUser,
        createUser,
      },
    },
    from: (table: string) => {
      if (table === "admin_audit_log") {
        return {
          insert: async (r: Row) => {
            if (auditError) return { error: auditError };
            audits.push(r);
            return { error: null };
          },
        };
      }
      if (table === "platform_admins") {
        return {
          select: () => ({
            eq: () => ({ maybeSingle: async () => ({ data: null }) }),
          }),
          insert: async () => ({ error: null }),
          delete: () => ({ eq: adminsDelete }),
        };
      }
      return {
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { full_name: "X" } }),
          }),
        }),
        upsert: async () => ({ error: null }),
      };
    },
  }),
}));

const { setUserSuspension, deleteUser, createAdminUser } =
  await import("@/app/admin/users/_actions");
const USER = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  audits.length = 0;
  auditError = null;
  updateUser.mockReset();
  deleteAuthUser.mockReset();
  createUser.mockReset();
  adminsDelete.mockReset();
  deleteAuthUser.mockResolvedValue({ error: null });
  adminsDelete.mockResolvedValue({ error: null });
});

describe("user actions: audit first, failure recorded", () => {
  it("suspension does nothing when the audit write fails", async () => {
    auditError = { message: "down" };
    const r = await setUserSuspension(USER, true, "fraud suspected");
    expect(r.ok).toBe(false);
    expect(updateUser).not.toHaveBeenCalled();
  });

  it("a suspension that fails after auditing leaves a .failed record", async () => {
    updateUser.mockResolvedValue({ error: { message: "auth down" } });
    const r = await setUserSuspension(USER, true, "fraud suspected");
    expect(r.ok).toBe(false);
    expect(audits.map((a) => a.action)).toEqual([
      "user.suspended",
      "user.suspended.failed",
    ]);
  });

  it("deletion does nothing when the audit write fails, and records .failed when deletion fails", async () => {
    auditError = { message: "down" };
    expect((await deleteUser(USER)).ok).toBe(false);
    expect(deleteAuthUser).not.toHaveBeenCalled();
    auditError = null;
    deleteAuthUser.mockResolvedValue({ error: { message: "nope" } });
    expect((await deleteUser(USER)).ok).toBe(false);
    expect(audits.map((a) => a.action)).toEqual([
      "user.deleted",
      "user.deleted.failed",
    ]);
  });

  it("createAdminUser rolls the new administrator back when it cannot be audited", async () => {
    createUser.mockResolvedValue({ data: { user: { id: USER } }, error: null });
    auditError = { message: "down" };
    const r = await createAdminUser(
      "Ann Admin",
      "ann@example.test",
      "Str0ng-Passw0rd-xyz",
      "support_admin",
    );
    expect(r.error).toMatch(/audit trail/i);
    expect(adminsDelete).toHaveBeenCalled();
    expect(deleteAuthUser).toHaveBeenCalledWith(USER);
  });
});
