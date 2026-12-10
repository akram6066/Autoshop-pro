/**
 * Staff product prices: the pure policy and the /api/sync MANAGE_PRODUCT
 * handler. manage_product (20261124100000) refuses a staff-supplied price with a
 * fixed 42501; a queued entry that still carries one must not fail permanently
 * or apply the price: it is replayed once without it (INSERT at 0, UPDATE keeps
 * the stored price). SQL: tests/db/manageProductPriceGate.db.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import {
  canSetPrices,
  isPriceRefusal,
  stripPriceFromManageProduct,
  withoutStaffPriceOnCreate,
  withoutStaffPriceOnUpdate,
} from "@/lib/products/pricePolicy";
import { handlerFor } from "@/app/api/sync/_lib/commandHandlers";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";

describe("canSetPrices", () => {
  it("owner and platform admin may price; staff and unknown roles may not", () => {
    expect(canSetPrices({ role: "owner" })).toBe(true);
    expect(canSetPrices({ role: "staff", isAdmin: true })).toBe(true);
    expect(canSetPrices({ role: null, isAdmin: true })).toBe(true);
    expect(canSetPrices({ role: "staff" })).toBe(false);
    expect(canSetPrices({ role: "staff", isAdmin: false })).toBe(false);
    expect(canSetPrices({ role: null })).toBe(false);
    expect(canSetPrices({ role: undefined, isAdmin: null })).toBe(false);
  });
});

describe("payload helpers", () => {
  it("create: staff price is replaced by 0 (never invented); owner is untouched", () => {
    expect(withoutStaffPriceOnCreate({ name: "t", price: 100 }, false)).toEqual(
      { name: "t", price: 0 },
    );
    const owner = { name: "t", price: 100 };
    expect(withoutStaffPriceOnCreate(owner, true)).toBe(owner);
  });

  it("update: staff price key is removed, everything else kept; owner is untouched", () => {
    expect(
      withoutStaffPriceOnUpdate({ name: "n", price: 1, min_stock: 2 }, false),
    ).toEqual({ name: "n", min_stock: 2 });
    const owner = { name: "n", price: 1 };
    expect(withoutStaffPriceOnUpdate(owner, true)).toBe(owner);
    const noPrice = { name: "n" };
    expect(withoutStaffPriceOnUpdate(noPrice, false)).toBe(noPrice);
  });

  it("recognises exactly the database's two price refusals", () => {
    expect(
      isPriceRefusal({ code: "42501", message: "Only owners can set prices" }),
    ).toBe(true);
    expect(
      isPriceRefusal({
        code: "42501",
        message: "Only owners can change prices",
      }),
    ).toBe(true);
    expect(isPriceRefusal({ code: "42501", message: "Not authorized" })).toBe(
      false,
    );
    expect(
      isPriceRefusal({
        code: "42501",
        message: "Only owners can delete products",
      }),
    ).toBe(false);
    expect(
      isPriceRefusal({ code: "23505", message: "Only owners can set prices" }),
    ).toBe(false);
    expect(isPriceRefusal(null)).toBe(false);
  });

  it("strip: INSERT -> price 0, UPDATE -> no price, other ops -> null", () => {
    const p = { id: "x", shop_id: "s", name: "n", price: 99 };
    expect(stripPriceFromManageProduct("INSERT", p)).toEqual({
      ...p,
      price: 0,
    });
    expect(stripPriceFromManageProduct("UPDATE", p)).toEqual({
      id: "x",
      shop_id: "s",
      name: "n",
    });
    for (const op of ["ARCHIVE", "RESTORE", "DELETE", undefined]) {
      expect(stripPriceFromManageProduct(op, p)).toBeNull();
    }
    expect(p.price).toBe(99); // input not mutated
  });
});

// ─── /api/sync MANAGE_PRODUCT handler ─────────────────────────────────────────

const REFUSE_SET = {
  data: null,
  error: { code: "42501", message: "Only owners can set prices" },
};
const REFUSE_CHANGE = {
  data: null,
  error: { code: "42501", message: "Only owners can change prices" },
};
const OK = { data: "id", error: null };

async function run(
  op: string,
  product: Record<string, unknown>,
  results: unknown[],
) {
  const rpc = vi.fn();
  for (const r of results) rpc.mockResolvedValueOnce(r);
  const out = await handlerFor("MANAGE_PRODUCT")!({
    p: { op, product },
    commandId: "c1",
    supabase: { rpc } as never,
    call: (t) => Promise.resolve(t),
  });
  return { out, rpc };
}

describe("MANAGE_PRODUCT sync handler", () => {
  const product = {
    id: "p1",
    shop_id: "s1",
    name: "Tyre",
    price: 100,
    quantity: 4,
  };

  it("owner entry: one call, price untouched", async () => {
    const { out, rpc } = await run("INSERT", product, [OK]);
    expect(out).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("manage_product", {
      p_op: "INSERT",
      p_product: product,
    });
  });

  it("queued staff INSERT with a price: replayed once at price 0, entry succeeds", async () => {
    const { out, rpc } = await run("INSERT", product, [REFUSE_SET, OK]);
    expect(out).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[1][1]).toEqual({
      p_op: "INSERT",
      p_product: { ...product, price: 0 },
    });
  });

  it("queued staff UPDATE with a price: replayed once without the price (other edits kept)", async () => {
    const upd = {
      id: "p1",
      shop_id: "s1",
      name: "Renamed",
      price: 5,
      min_stock: 3,
    };
    const { out, rpc } = await run("UPDATE", upd, [REFUSE_CHANGE, OK]);
    expect(out).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(rpc.mock.calls[1][1]).toEqual({
      p_op: "UPDATE",
      p_product: { id: "p1", shop_id: "s1", name: "Renamed", min_stock: 3 },
    });
  });

  it("the stripped replay failing for another reason is reported, not retried again", async () => {
    const { out, rpc } = await run("INSERT", product, [
      REFUSE_SET,
      { data: null, error: { code: "42501", message: "Not authorized" } },
    ]);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(out).toBeTypeOf("string");
  });

  it("any other refusal is NOT retried and stays an error (membership, owner-only ops, conflicts)", async () => {
    for (const [op, err] of [
      ["INSERT", { code: "42501", message: "Not authorized" }],
      ["DELETE", { code: "42501", message: "Only owners can delete products" }],
      [
        "ARCHIVE",
        { code: "42501", message: "Only owners can archive products" },
      ],
      [
        "INSERT",
        {
          code: "23505",
          message:
            "Sync conflict: this product id is already used by another shop. The product was not saved.",
        },
      ],
    ] as const) {
      const { out, rpc } = await run(op, product, [{ data: null, error: err }]);
      expect(rpc, `${op} ${err.message}`).toHaveBeenCalledTimes(1);
      expect(out, `${op} ${err.message}`).toBeTypeOf("string");
    }
  });
});

// ─── Through the real runSyncCommand (call wrapper + classification) ──────────

const USER = "00000000-0000-4000-8000-0000000000aa";
const SHOP = "11111111-1111-4111-8111-111111111111";

async function runReal(
  op: string,
  product: Record<string, unknown>,
  results: unknown[],
  structuredErrors = false,
) {
  const rpc = vi.fn();
  for (const r of results) rpc.mockResolvedValueOnce(r);
  const res = await runSyncCommand(
    {
      id: "22222222-2222-4222-8222-222222222222",
      owner_user_id: USER,
      command: "MANAGE_PRODUCT",
      payload: { op, product },
      created_at: "2026-11-24T08:00:00.000Z",
    } as never,
    {
      user: { id: USER } as never,
      supabase: { rpc } as never,
      shopId: SHOP,
      structuredErrors,
    },
  );
  return { res, rpc };
}

describe("MANAGE_PRODUCT through runSyncCommand", () => {
  const product = { id: "p1", shop_id: SHOP, name: "Tyre", price: 100 };

  it("refused-then-replayed succeeds cleanly: no code, no transient, no stale not_authorized", async () => {
    const { res, rpc } = await runReal("INSERT", product, [REFUSE_SET, OK]);
    expect(res).toEqual({
      id: "22222222-2222-4222-8222-222222222222",
      success: true,
      error: undefined,
    });
    expect(res).not.toHaveProperty("code");
    expect(res).not.toHaveProperty("transient");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("the replay is classified by ITS OWN error, not the first refusal", async () => {
    const conflict = {
      data: null,
      error: { code: "23505", message: "duplicate key value", details: "x" },
    };
    const { res } = await runReal("INSERT", product, [REFUSE_SET, conflict]);
    expect(res.success).toBe(false);
    expect(res.code).toBeUndefined(); // NOT not_authorized
    expect(res.error).not.toMatch(/Only owners can set prices/);
  });

  it("recovery-style structured errors also follow the replay's database error", async () => {
    const conflict = {
      data: null,
      error: {
        code: "23505",
        message: "dup",
        details: "Key (id)=(p1) already exists.",
      },
    };
    const { res } = await runReal(
      "INSERT",
      product,
      [REFUSE_SET, conflict],
      true,
    );
    expect(res.success).toBe(false);
    expect(res.code).not.toBe("not_authorized");
  });

  it("a replay that fails transiently is transient (retried later), whatever the first call said", async () => {
    const timeout = {
      data: null,
      error: {
        code: "57014",
        message: "canceling statement due to statement timeout",
      },
    };
    const { res } = await runReal("INSERT", product, [REFUSE_SET, timeout]);
    expect(res.success).toBe(false);
    expect(res.transient).toBe(true);
    expect(res.code).toBeUndefined();
  });

  it("an unrelated 42501 (not a price refusal) is still a permanent not_authorized", async () => {
    const { res, rpc } = await runReal("INSERT", product, [
      { data: null, error: { code: "42501", message: "Not authorized" } },
    ]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(res).toMatchObject({
      success: false,
      code: "not_authorized",
      error: "Not authorized",
    });
  });

  it("a replay refused again for another authorization reason is permanent with THAT message", async () => {
    const { res } = await runReal(
      "UPDATE",
      { id: "p1", shop_id: SHOP, price: 5 },
      [
        REFUSE_CHANGE,
        { data: null, error: { code: "42501", message: "Not authorized" } },
      ],
    );
    expect(res).toMatchObject({
      success: false,
      code: "not_authorized",
      error: "Not authorized",
    });
  });
});
