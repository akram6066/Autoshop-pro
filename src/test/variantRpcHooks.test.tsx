/**
 * useCreateVariants / useUpdateVariant / useDeleteVariant must reach
 * product_variants ONLY through the RPCs (create_product_variants,
 * update_product_variant, delete_product_variant): authenticated can no longer
 * write the table (20261123120000).
 *
 * Offline behaviour differs by operation:
 *   - create: a genuine network failure stores the rows locally and queues
 *     CREATE_VARIANTS (unchanged behaviour);
 *   - update and delete are ONLINE-ONLY: no queue command exists for them and
 *     nothing is applied locally before the server answers. Offline they fail
 *     with a clear message and change nothing. (A stock change is a separate
 *     ledger movement with its own offline queue.)
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";

const mocks = vi.hoisted(() => {
  const forbidden = () => {
    throw new Error(
      "direct product_variants access is forbidden: use the RPCs",
    );
  };
  const db = {
    product_variants: {
      get: vi.fn(),
      update: vi.fn().mockResolvedValue(1),
      delete: vi.fn().mockResolvedValue(undefined),
      bulkPut: vi.fn().mockResolvedValue(undefined),
    },
    sale_items: {
      filter: vi.fn(),
    },
    sync_queue: {},
    transaction: vi.fn(
      async (_mode: string, _tables: unknown[], fn: () => Promise<unknown>) =>
        fn(),
    ),
  };
  return {
    rpc: vi.fn(),
    from: vi.fn(forbidden),
    db,
    enqueue: vi.fn().mockResolvedValue("queue-id"),
    notify: vi.fn(),
  };
});

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ rpc: mocks.rpc, from: mocks.from }),
}));
vi.mock("@/lib/db/instance", () => ({
  getDb: () => mocks.db,
  getPendingDeductions: vi.fn().mockResolvedValue(new Map()),
}));
vi.mock("@/lib/sync/queue", () => ({
  enqueue: mocks.enqueue,
  notifyQueueChanged: mocks.notify,
}));

import {
  VARIANT_OFFLINE_MESSAGE,
  useCreateVariants,
  useDeleteVariant,
  useUpdateVariant,
  variantErrorMessage,
} from "@/hooks/useVariants";

const SHOP = "11111111-1111-4111-8111-111111111111";
const PROD = "33333333-3333-4333-8333-333333333331";
const VARIANT = "44444444-4444-4444-8444-444444444441";

function wrapper() {
  const client = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  }
  return Wrapper;
}

const networkDown = {
  data: null,
  error: { message: "TypeError: Failed to fetch" },
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.db.product_variants.update.mockResolvedValue(1);
  mocks.db.product_variants.delete.mockResolvedValue(undefined);
  mocks.db.product_variants.bulkPut.mockResolvedValue(undefined);
  mocks.db.product_variants.get.mockResolvedValue({ id: VARIANT, quantity: 0 });
  mocks.db.sale_items.filter.mockReturnValue({
    count: vi.fn().mockResolvedValue(0),
  });
  mocks.enqueue.mockResolvedValue("queue-id");
  mocks.rpc.mockResolvedValue({ data: null, error: null });
  mocks.from.mockImplementation(() => {
    throw new Error(
      "direct product_variants access is forbidden: use the RPCs",
    );
  });
});

describe("useUpdateVariant (online-only)", () => {
  it("calls update_product_variant with only the changed details, never touching the table", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
      updates: { size: "225/45R17", price: 120, min_stock: 2 },
    });
    expect(r).toMatchObject({ changed: true });
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc).toHaveBeenCalledWith("update_product_variant", {
      p_variant_id: VARIANT,
      p_changes: { size: "225/45R17", price: 120, min_stock: 2 },
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("refreshes the local cache copy ONLY after the server accepted the change", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
      updates: { min_stock: 3 },
    });
    expect(mocks.db.product_variants.update).toHaveBeenCalledWith(VARIANT, {
      min_stock: 3,
    });
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.db.product_variants.update.mock.invocationCallOrder[0],
    );
  });

  it("drops a quantity key: stock is never part of a size edit", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
      updates: { price: 5, quantity: 999 } as never,
    });
    expect(mocks.rpc.mock.calls[0][1].p_changes).toEqual({ price: 5 });
  });

  it("sends sku: null so a SKU can be cleared", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
      updates: { sku: null },
    });
    expect(mocks.rpc.mock.calls[0][1].p_changes).toEqual({ sku: null });
  });

  it("makes no call at all when nothing changed", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
      updates: {},
    });
    expect(r).toMatchObject({ changed: false });
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it("refuses invalid input before any call", async () => {
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    await expect(
      result.current.mutateAsync({
        variantId: VARIANT,
        productId: PROD,
        updates: { price: -5 },
      }),
    ).rejects.toBeTruthy();
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  for (const [label, arrange] of [
    ["an {error} result", () => mocks.rpc.mockResolvedValue(networkDown)],
    [
      "a thrown fetch error",
      () => mocks.rpc.mockRejectedValue(new TypeError("Failed to fetch")),
    ],
  ] as Array<[string, () => void]>) {
    it(`offline (${label}): fails with the offline message and changes NOTHING: no queue, no local write, no transaction`, async () => {
      arrange();
      const { result } = renderHook(() => useUpdateVariant(SHOP), {
        wrapper: wrapper(),
      });
      await expect(
        result.current.mutateAsync({
          variantId: VARIANT,
          productId: PROD,
          updates: { price: 9 },
        }),
      ).rejects.toThrow(VARIANT_OFFLINE_MESSAGE);
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
      expect(mocks.db.product_variants.update).not.toHaveBeenCalled();
      expect(mocks.db.transaction).not.toHaveBeenCalled();
      expect(mocks.from).not.toHaveBeenCalled();
    });
  }

  it("a server refusal (e.g. staff changing a price) is surfaced as is, never queued or applied locally", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "42501", message: "Only owners can change prices" },
    });
    const { result } = renderHook(() => useUpdateVariant(SHOP), {
      wrapper: wrapper(),
    });
    await expect(
      result.current.mutateAsync({
        variantId: VARIANT,
        productId: PROD,
        updates: { price: 9 },
      }),
    ).rejects.toMatchObject({
      code: "42501",
      message: "Only owners can change prices",
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.db.product_variants.update).not.toHaveBeenCalled();
  });
});

describe("useDeleteVariant (online-only)", () => {
  it("calls delete_product_variant and removes the local row only after the server answered", async () => {
    mocks.rpc.mockResolvedValue({ data: true, error: null });
    const { result } = renderHook(() => useDeleteVariant(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
    });
    expect(r).toMatchObject({ deleted: true });
    expect(mocks.rpc).toHaveBeenCalledWith("delete_product_variant", {
      p_variant_id: VARIANT,
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.db.product_variants.delete).toHaveBeenCalledWith(VARIANT);
    expect(mocks.rpc.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.db.product_variants.delete.mock.invocationCallOrder[0],
    );
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("an already-gone variant (the function answers false) is a success, not an error", async () => {
    mocks.rpc.mockResolvedValue({ data: false, error: null });
    const { result } = renderHook(() => useDeleteVariant(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync({
      variantId: VARIANT,
      productId: PROD,
    });
    expect(r).toMatchObject({ deleted: false });
  });

  for (const [label, arrange] of [
    ["an {error} result", () => mocks.rpc.mockResolvedValue(networkDown)],
    [
      "a thrown fetch error",
      () => mocks.rpc.mockRejectedValue(new TypeError("Failed to fetch")),
    ],
  ] as Array<[string, () => void]>) {
    it(`offline (${label}): fails with the offline message; the local row stays, nothing is queued`, async () => {
      arrange();
      const { result } = renderHook(() => useDeleteVariant(SHOP), {
        wrapper: wrapper(),
      });
      await expect(
        result.current.mutateAsync({ variantId: VARIANT, productId: PROD }),
      ).rejects.toThrow(VARIANT_OFFLINE_MESSAGE);
      expect(mocks.db.product_variants.delete).not.toHaveBeenCalled();
      expect(mocks.db.product_variants.get).not.toHaveBeenCalled();
      expect(mocks.db.transaction).not.toHaveBeenCalled();
      expect(mocks.enqueue).not.toHaveBeenCalled();
      expect(mocks.notify).not.toHaveBeenCalled();
    });
  }

  it("a server refusal (owners only / history / stock) is surfaced and NEVER queued or applied locally", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "42501", message: "Only owners can delete sizes" },
    });
    const { result } = renderHook(() => useDeleteVariant(SHOP), {
      wrapper: wrapper(),
    });
    await expect(
      result.current.mutateAsync({ variantId: VARIANT, productId: PROD }),
    ).rejects.toMatchObject({ code: "42501" });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.db.product_variants.delete).not.toHaveBeenCalled();
  });
});

describe("useCreateVariants", () => {
  const input = {
    productId: PROD,
    variants: [{ size: "205/55R16", price: 100, quantity: 3, min_stock: 1 }],
  };

  it("creates through create_product_variants, with no direct insert", async () => {
    mocks.rpc.mockResolvedValue({ data: 1, error: null });
    const { result } = renderHook(() => useCreateVariants(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync(input);
    expect(r.offline).toBe(false);
    expect(mocks.rpc).toHaveBeenCalledTimes(1);
    expect(mocks.rpc.mock.calls[0][0]).toBe("create_product_variants");
    const rows = mocks.rpc.mock.calls[0][1].p_variants as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      product_id: PROD,
      size: "205/55R16",
      price: 100,
      quantity: 3,
      min_stock: 1,
    });
    expect(mocks.from).not.toHaveBeenCalled();
    expect(mocks.enqueue).not.toHaveBeenCalled();
  });

  it("offline (network failure only): stores locally and queues CREATE_VARIANTS", async () => {
    mocks.rpc.mockResolvedValue(networkDown);
    const { result } = renderHook(() => useCreateVariants(SHOP), {
      wrapper: wrapper(),
    });
    const r = await result.current.mutateAsync(input);
    expect(r.offline).toBe(true);
    expect(mocks.db.product_variants.bulkPut).toHaveBeenCalledTimes(1);
    expect(mocks.enqueue).toHaveBeenCalledWith(
      SHOP,
      "CREATE_VARIANTS",
      expect.objectContaining({ productId: PROD }),
    );
  });

  it("a server refusal is surfaced and NOT queued (it used to be queued whatever the error)", async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: "42501", message: "Not authorized for this product" },
    });
    const { result } = renderHook(() => useCreateVariants(SHOP), {
      wrapper: wrapper(),
    });
    await expect(result.current.mutateAsync(input)).rejects.toMatchObject({
      code: "42501",
    });
    expect(mocks.enqueue).not.toHaveBeenCalled();
    expect(mocks.db.product_variants.bulkPut).not.toHaveBeenCalled();
  });
});

describe("variantErrorMessage", () => {
  it("turns the RPCs' 'Invalid <thing>: <reason>' messages into the reason", () => {
    expect(
      variantErrorMessage(
        {
          message:
            "Invalid delete: this size still has stock (4). Adjust it to 0 first",
        },
        "x",
      ),
    ).toBe("This size still has stock (4). Adjust it to 0 first");
    expect(
      variantErrorMessage(
        {
          message:
            "Invalid size: another size of this product already uses that name",
        },
        "x",
      ),
    ).toBe("Another size of this product already uses that name");
  });

  it("shows the offline message as is, and the owner-only price message as is", () => {
    expect(variantErrorMessage(new Error(VARIANT_OFFLINE_MESSAGE), "x")).toBe(
      VARIANT_OFFLINE_MESSAGE,
    );
    expect(
      variantErrorMessage({ message: "Only owners can change prices" }, "x"),
    ).toBe("Only owners can change prices");
  });

  it("passes the owner-only and not-in-shop messages through and falls back for unknown errors", () => {
    expect(
      variantErrorMessage({ message: "Only owners can delete sizes" }, "x"),
    ).toBe("Only owners can delete sizes");
    expect(variantErrorMessage(null, "Failed to delete size")).toBe(
      "Failed to delete size",
    );
  });
});
