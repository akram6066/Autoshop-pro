/**
 * Legacy CREATE_VARIANTS queue entries that carry a non-owner's size price.
 * create_product_variants (20261123120000) refuses them with a fixed 42501; the
 * handler replays the batch ONCE without any price (the database then uses the
 * product's current price). Any other error is never hidden or retried.
 * SQL: tests/db/createProductVariants.db.test.ts.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/logger", () => ({
  logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() },
  logRequest: vi.fn(),
}));

import {
  isVariantPriceRefusal,
  stripPriceFromVariants,
} from "@/lib/products/pricePolicy";
import { handlerFor } from "@/app/api/sync/_lib/commandHandlers";
import { runSyncCommand } from "@/app/api/sync/_lib/runSyncCommand";

const MSG =
  "Only owners can set a variant price different from the product price";
const REFUSE = { data: null, error: { code: "42501", message: MSG } };
const OK = { data: 2, error: null };

const rows = [
  {
    id: "v1",
    product_id: "p1",
    size: "205/55R16",
    sku: "A",
    price: 999,
    quantity: 3,
    min_stock: 1,
  },
  {
    id: "v2",
    product_id: "p1",
    size: "225/45R17",
    sku: null,
    price: 0,
    quantity: 0,
    min_stock: 0,
  },
];

async function run(variants: unknown, results: unknown[]) {
  const rpc = vi.fn();
  for (const r of results) rpc.mockResolvedValueOnce(r);
  const out = await handlerFor("CREATE_VARIANTS")!({
    p: { productId: "p1", variants },
    commandId: "c1",
    supabase: { rpc } as never,
    call: (t) => Promise.resolve(t),
  });
  return { out, rpc };
}

describe("pricePolicy variant helpers", () => {
  it("recognises exactly the database's variant price refusal", () => {
    expect(isVariantPriceRefusal({ code: "42501", message: MSG })).toBe(true);
    expect(
      isVariantPriceRefusal({
        code: "42501",
        message: "Not authorized for this product",
      }),
    ).toBe(false);
    expect(
      isVariantPriceRefusal({
        code: "42501",
        message: "Only owners can change prices",
      }),
    ).toBe(false);
    expect(isVariantPriceRefusal({ code: "23505", message: MSG })).toBe(false);
    expect(isVariantPriceRefusal(null)).toBe(false);
  });

  it("strips only the price, keeps ids and everything else, does not mutate", () => {
    const out = stripPriceFromVariants(rows)!;
    expect(out).toEqual([
      {
        id: "v1",
        product_id: "p1",
        size: "205/55R16",
        sku: "A",
        quantity: 3,
        min_stock: 1,
      },
      {
        id: "v2",
        product_id: "p1",
        size: "225/45R17",
        sku: null,
        quantity: 0,
        min_stock: 0,
      },
    ]);
    expect(rows[0].price).toBe(999);
  });

  it("returns null for anything that is not an array of objects", () => {
    for (const bad of [undefined, null, "x", {}, [1], [null], [[]]]) {
      expect(stripPriceFromVariants(bad)).toBeNull();
    }
  });
});

describe("CREATE_VARIANTS sync handler", () => {
  it("accepted batch: one call, untouched", async () => {
    const { out, rpc } = await run(rows, [OK]);
    expect(out).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith("create_product_variants", {
      p_variants: rows,
    });
  });

  it("price refusal: replayed once without any price, entry succeeds", async () => {
    const { out, rpc } = await run(rows, [REFUSE, OK]);
    expect(out).toBeNull();
    expect(rpc).toHaveBeenCalledTimes(2);
    const sent = rpc.mock.calls[1][1].p_variants as Record<string, unknown>[];
    expect(sent).toHaveLength(2);
    for (const v of sent) expect(v).not.toHaveProperty("price");
    expect(sent.map((v) => v.id)).toEqual(["v1", "v2"]);
  });

  it("replay failing for another reason is reported and not retried again", async () => {
    const { out, rpc } = await run(rows, [
      REFUSE,
      {
        data: null,
        error: { code: "42501", message: "Not authorized for this product" },
      },
    ]);
    expect(rpc).toHaveBeenCalledTimes(2);
    expect(out).toBeTypeOf("string");
  });

  it("other errors are NOT replayed (membership, conflict, transient, validation)", async () => {
    for (const err of [
      { code: "42501", message: "Not authorized for this product" },
      { code: "42501", message: "Only owners can set prices" },
      {
        code: "23505",
        message:
          "Sync conflict: a variant id is already used by another product or shop. No variants were saved.",
      },
      { code: "40P01", message: "deadlock detected" },
      { code: "22023", message: "p_variants must be a JSON array" },
    ]) {
      const { out, rpc } = await run(rows, [{ data: null, error: err }]);
      expect(rpc, err.message).toHaveBeenCalledTimes(1);
      expect(out, err.message).toBeTypeOf("string");
    }
  });

  it("a malformed batch is not replayed", async () => {
    const { out, rpc } = await run("nope", [REFUSE]);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(out).toBeTypeOf("string");
  });
});

describe("CREATE_VARIANTS through runSyncCommand", () => {
  const USER = "00000000-0000-4000-8000-0000000000aa";
  const SHOP = "11111111-1111-4111-8111-111111111111";
  async function runReal(results: unknown[]) {
    const rpc = vi.fn();
    for (const r of results) rpc.mockResolvedValueOnce(r);
    const res = await runSyncCommand(
      {
        id: "22222222-2222-4222-8222-222222222222",
        owner_user_id: USER,
        command: "CREATE_VARIANTS",
        payload: { productId: "p1", variants: rows },
        created_at: "2026-11-25T08:00:00.000Z",
      } as never,
      {
        user: { id: USER } as never,
        supabase: { rpc } as never,
        shopId: SHOP,
        structuredErrors: false,
      },
    );
    return { res, rpc };
  }

  it("refused-then-replayed succeeds cleanly: no code, no transient, no stale not_authorized", async () => {
    const { res, rpc } = await runReal([REFUSE, OK]);
    expect(res).toEqual({
      id: "22222222-2222-4222-8222-222222222222",
      success: true,
      error: undefined,
    });
    expect(res).not.toHaveProperty("code");
    expect(res).not.toHaveProperty("transient");
    expect(rpc).toHaveBeenCalledTimes(2);
  });

  it("a replay refused for another authorization reason is permanent, classified by ITS error", async () => {
    const { res } = await runReal([
      REFUSE,
      {
        data: null,
        error: { code: "42501", message: "Not authorized for this product" },
      },
    ]);
    expect(res).toMatchObject({ success: false, code: "not_authorized" });
    expect(res.error).toBeTypeOf("string");
    expect(res.error).not.toMatch(/variant price/); // not the first refusal
  });

  it("a replay that fails transiently is transient", async () => {
    const timeout = {
      data: null,
      error: {
        code: "57014",
        message: "canceling statement due to statement timeout",
      },
    };
    const { res } = await runReal([REFUSE, timeout]);
    expect(res).toMatchObject({ success: false, transient: true });
  });
});
