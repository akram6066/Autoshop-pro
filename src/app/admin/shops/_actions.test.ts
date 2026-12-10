// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const rpc = vi.fn();
const selectTrash = vi.fn();
const logEvent = vi.fn();
const revalidatePath = vi.fn();
const shopLookup = vi.fn();
const recordAudit = vi.fn();
const requirePermission = vi.fn();

vi.mock("next/cache", () => ({ revalidatePath }));
vi.mock("@/lib/admin/require-admin", () => ({
  requirePermission: (...a: unknown[]) => requirePermission(...a),
}));
vi.mock("@/lib/admin/audit", () => ({
  recordAudit: (...a: unknown[]) => recordAudit(...a),
  recordAuditBestEffort: vi.fn(),
}));
vi.mock("@/lib/admin/logger", () => ({ logAdminAction: vi.fn(), logEvent }));
vi.mock("@/lib/admin/db", () => ({
  adminDb: () => ({
    rpc,
    from: () => ({
      select: () => ({
        not: selectTrash,
        eq: () => ({ maybeSingle: shopLookup }),
      }),
    }),
  }),
}));

const SHOP = "11111111-1111-4111-8111-111111111111";
const SHOP2 = "22222222-2222-4222-8222-222222222222";
const SHOP3 = "33333333-3333-4333-8333-333333333333";

const { permanentlyDeleteShop, permanentlyDeleteAllShops } =
  await import("./_actions");

const REASON = "customer asked us to remove their data";
const NAME = "Main Shop";

beforeEach(() => {
  requirePermission.mockReset();
  requirePermission.mockResolvedValue({
    adminId: "session-admin-id",
    role: "super_admin",
  });
  recordAudit.mockReset();
  recordAudit.mockResolvedValue(undefined);
  shopLookup.mockReset();
  shopLookup.mockResolvedValue({
    data: { name: NAME, deleted_at: "2026-01-01T00:00:00Z" },
    error: null,
  });
  rpc.mockReset();
  selectTrash.mockReset();
  logEvent.mockReset();
  revalidatePath.mockReset();
});

describe("permanentlyDeleteShop", () => {
  it("sends the SESSION admin id and only the validated shop id to the RPC", async () => {
    rpc.mockResolvedValue({
      data: { status: "deleted", shop_name: "S" },
      error: null,
    });
    const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
    expect(rpc).toHaveBeenCalledWith("admin_permanently_delete_shop", {
      p_shop_id: SHOP,
      p_admin_id: "session-admin-id",
    });
    expect(r).toEqual({ ok: true, status: "deleted", shopName: "S" });
    expect(revalidatePath).toHaveBeenCalledWith("/admin/shops");
  });

  it("rejects a malformed id without calling the database", async () => {
    const r = await permanentlyDeleteShop("not-a-uuid", NAME, REASON);
    expect(r.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });

  it("passes already_deleted through as success (retry-safe)", async () => {
    rpc.mockResolvedValue({ data: { status: "already_deleted" }, error: null });
    expect(await permanentlyDeleteShop(SHOP, NAME, REASON)).toMatchObject({
      ok: true,
      status: "already_deleted",
    });
  });

  it.each(["42501", "P0002", "55000", "23503", "55P03", "23001"])(
    "shows the database's own message for %s",
    async (code) => {
      rpc.mockResolvedValue({
        data: null,
        error: {
          code,
          message: 'Shop "X" is not in the trash. Move it first.',
        },
      });
      const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
      expect(r).toEqual({
        ok: false,
        code,
        message: 'Shop "X" is not in the trash. Move it first.',
      });
      expect(revalidatePath).not.toHaveBeenCalled();
      expect(logEvent).toHaveBeenCalledOnce();
    },
  );

  it.each(["PGRST202", "42883"])(
    "gives a clear migration message when the RPC is missing (%s)",
    async (code) => {
      rpc.mockResolvedValue({
        data: null,
        error: {
          code,
          message:
            "Could not find the function public.admin_permanently_delete_shop",
        },
      });
      const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.message).toMatch(/migrations/i);
      }
    },
  );

  it("any other error gets the unknown-result wording, never 'Nothing was deleted'", async () => {
    rpc.mockResolvedValue({
      data: null,
      error: { code: "08006", message: "connection lost: secret internals" },
    });
    const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
    expect(r).toEqual({
      ok: false,
      code: "08006",
      message: "The result is unknown. Check the trash list; retrying is safe.",
    });
    expect(JSON.stringify(r)).not.toMatch(
      /Nothing was deleted|secret internals/,
    );
  });
});

describe("permanentlyDeleteAllShops", () => {
  it("one failing shop: reports exactly that shop, ok=false, the others still deleted", async () => {
    selectTrash.mockResolvedValue({
      data: [
        { id: SHOP, name: "One" },
        { id: SHOP2, name: "Two" },
        { id: SHOP3, name: "Three" },
      ],
      error: null,
    });
    rpc.mockImplementation(async (_n: string, a: { p_shop_id: string }) =>
      a.p_shop_id === SHOP2
        ? {
            data: null,
            error: {
              code: "23503",
              message: "other shop(s) still hold records",
            },
          }
        : {
            data: {
              status: a.p_shop_id === SHOP3 ? "already_deleted" : "deleted",
            },
            error: null,
          },
    );
    const r = await permanentlyDeleteAllShops("DELETE ALL", REASON);
    expect(r.ok).toBe(false);
    expect(r.deleted).toBe(1);
    expect(r.alreadyDeleted).toBe(1);
    expect(r.failed).toEqual([
      {
        shopId: SHOP2,
        shopName: "Two",
        code: "23503",
        message: "other shop(s) still hold records",
      },
    ]);
    expect(rpc).toHaveBeenCalledTimes(3); // a failure never stops the remaining shops
    expect(
      rpc.mock.calls.every((c) => c[1].p_admin_id === "session-admin-id"),
    ).toBe(true);
    expect(revalidatePath).toHaveBeenCalledWith("/admin/shops"); // list refreshes even on partial failure
  });

  it("all succeed: ok=true", async () => {
    selectTrash.mockResolvedValue({
      data: [{ id: SHOP, name: "One" }],
      error: null,
    });
    rpc.mockResolvedValue({ data: { status: "deleted" }, error: null });
    expect(await permanentlyDeleteAllShops("DELETE ALL", REASON)).toEqual({
      ok: true,
      deleted: 1,
      alreadyDeleted: 0,
      failed: [],
    });
  });

  it("cannot read the trash: ok=false, nothing attempted", async () => {
    selectTrash.mockResolvedValue({
      data: null,
      error: { code: "XX000", message: "boom" },
    });
    const r = await permanentlyDeleteAllShops("DELETE ALL", REASON);
    expect(r.ok).toBe(false);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe("permanent deletion safeguards", () => {
  it("is refused for a role without businesses.destroy, before anything is read or deleted", async () => {
    requirePermission.mockRejectedValue(new Error("Forbidden"));
    await expect(permanentlyDeleteShop(SHOP, NAME, REASON)).rejects.toThrow(
      "Forbidden",
    );
    await expect(
      permanentlyDeleteAllShops("DELETE ALL", REASON),
    ).rejects.toThrow("Forbidden");
    expect(requirePermission).toHaveBeenCalledWith("businesses.destroy");
    expect(rpc).not.toHaveBeenCalled();
  });

  it("requires the typed business name to match the database name", async () => {
    const r = await permanentlyDeleteShop(SHOP, "main", REASON);
    expect(r).toMatchObject({ ok: false, code: "confirm" });
    expect(rpc).not.toHaveBeenCalled();
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it("requires a reason", async () => {
    const r = await permanentlyDeleteShop(SHOP, NAME, "no");
    expect(r).toMatchObject({ ok: false, code: "confirm" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("refuses a business that is not in the trash", async () => {
    shopLookup.mockResolvedValue({
      data: { name: NAME, deleted_at: null },
      error: null,
    });
    const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
    expect(r).toMatchObject({ ok: false, code: "55000" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("writes the audit record BEFORE deleting, and does not delete if it cannot", async () => {
    rpc.mockResolvedValue({
      data: { status: "deleted", shop_name: NAME },
      error: null,
    });
    await permanentlyDeleteShop(SHOP, NAME, REASON);
    expect(recordAudit.mock.invocationCallOrder[0]).toBeLessThan(
      rpc.mock.invocationCallOrder[0],
    );
    expect(recordAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: "business.purged",
        targetId: SHOP,
        reason: REASON,
        severity: "critical",
      }),
    );

    rpc.mockReset();
    recordAudit.mockRejectedValue(new Error("audit down"));
    const r = await permanentlyDeleteShop(SHOP, NAME, REASON);
    expect(r).toMatchObject({ ok: false, code: "audit" });
    expect(rpc).not.toHaveBeenCalled();
  });

  it("delete-all needs the exact phrase and a reason, and audits before deleting", async () => {
    const wrong = await permanentlyDeleteAllShops("delete all", REASON);
    expect(wrong.ok).toBe(false);
    const noReason = await permanentlyDeleteAllShops("DELETE ALL", "");
    expect(noReason.ok).toBe(false);
    expect(selectTrash).not.toHaveBeenCalled();

    selectTrash.mockResolvedValue({
      data: [{ id: SHOP, name: NAME }],
      error: null,
    });
    rpc.mockResolvedValue({
      data: { status: "deleted", shop_name: NAME },
      error: null,
    });
    const ok = await permanentlyDeleteAllShops("DELETE ALL", REASON);
    expect(ok.ok).toBe(true);
    expect(recordAudit.mock.invocationCallOrder[0]).toBeLessThan(
      rpc.mock.invocationCallOrder[0],
    );
  });
});
