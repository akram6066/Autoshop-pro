// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADMIN_ROLES,
  hasPermission,
  type AdminRole,
  type Permission,
} from "@/lib/admin/permissions";

let currentRole: AdminRole = "super_admin";
const rpc = vi.fn();
const dbTouched = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("@/lib/admin/logger", () => ({
  logAdminAction: vi.fn(),
  logEvent: vi.fn(),
}));
vi.mock("@/lib/admin/audit", () => ({
  recordAudit: vi.fn().mockResolvedValue(undefined),
  recordAuditBestEffort: vi.fn().mockResolvedValue(undefined),
  auditFirst: vi
    .fn()
    .mockResolvedValue({ ok: true, failed: async () => undefined }),
}));
// Same contract as the real requirePermission: role from the session, checked against the real map.
vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: async (p: Permission) => {
    if (!hasPermission(currentRole, p)) throw new Error("Forbidden");
    return { adminId: "admin-1", role: currentRole };
  },
}));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => {
    dbTouched();
    return {
      rpc,
      from: () => {
        throw new Error("db used");
      },
    };
  },
}));

const SHOP = "11111111-1111-4111-8111-111111111111";
const {
  deleteShop,
  restoreShop,
  updateShop,
  permanentlyDeleteShop,
  permanentlyDeleteAllShops,
} = await import("@/app/admin/shops/_actions");

beforeEach(() => {
  rpc.mockReset();
  dbTouched.mockClear();
});

const ACTIONS: Array<[string, () => Promise<unknown>]> = [
  ["deleteShop", () => deleteShop(SHOP)],
  ["restoreShop", () => restoreShop(SHOP)],
  ["updateShop", () => updateShop(SHOP, "New name", "")],
  [
    "permanentlyDeleteShop",
    () => permanentlyDeleteShop(SHOP, "x", "a reason here"),
  ],
  [
    "permanentlyDeleteAllShops",
    () => permanentlyDeleteAllShops("DELETE ALL", "a reason here"),
  ],
];

describe.each(ADMIN_ROLES.filter((r) => r !== "super_admin"))(
  "%s via the application actions",
  (role) => {
    it.each(ACTIONS)(
      "%s is refused before any database access",
      async (_n, run) => {
        currentRole = role;
        await expect(run()).rejects.toThrow("Forbidden");
        expect(dbTouched).not.toHaveBeenCalled();
        expect(rpc).not.toHaveBeenCalled();
      },
    );
  },
);

describe("super_admin via the application actions", () => {
  it("passes the authorization gate (and the session admin id, never a client value, reaches the RPC)", async () => {
    currentRole = "super_admin";
    rpc.mockResolvedValue({
      data: { status: "trashed", shop_name: "S" },
      error: null,
    });
    const r = await deleteShop(SHOP);
    expect(rpc).toHaveBeenCalledWith("admin_soft_delete_shop", {
      p_shop_id: SHOP,
      p_admin_id: "admin-1",
    });
    expect(r).toMatchObject({ ok: true });
  });
});
