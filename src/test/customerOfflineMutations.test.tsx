/**
 * Offline behaviour of the customer-return and customer-delete mutations:
 * when the RPC fails, the operation must be queued with a STABLE id (the only
 * server-side idempotency guard for process_customer_return) and the local
 * cache must be updated exactly once.
 */
import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

// ─── Mocks ────────────────────────────────────────────────────────────────────

const rpc = vi.fn();
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ rpc }),
}));

const enqueue = vi.fn();
vi.mock("@/lib/sync/queue", () => ({
  enqueue: (...args: unknown[]) => enqueue(...args),
}));

type Row = Record<string, unknown> & { id: string };
function memTable(seed: Row[] = []) {
  const map = new Map(seed.map((r) => [r.id, { ...r }]));
  return {
    map,
    get: vi.fn(async (id: string) =>
      map.has(id) ? { ...map.get(id)! } : undefined,
    ),
    update: vi.fn(async (id: string, changes: Record<string, unknown>) => {
      const cur = map.get(id);
      if (!cur) return 0;
      map.set(id, { ...cur, ...changes });
      return 1;
    }),
    delete: vi.fn(async (id: string) => {
      map.delete(id);
    }),
  };
}

let db: {
  customers: ReturnType<typeof memTable>;
  products: ReturnType<typeof memTable>;
  product_variants: ReturnType<typeof memTable>;
};
vi.mock("@/lib/db/instance", () => ({ getDb: () => db }));

import {
  useProcessCustomerReturn,
  useDeleteCustomer,
} from "@/hooks/useCustomers";

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const SHOP_ID = "11111111-1111-4111-8111-111111111111";
const ROOM_BACK = "33333333-3333-4333-8333-333333333333";
const PRODUCT_ID = "44444444-4444-4444-8444-444444444444";
const VARIANT_ID = "45454545-4545-4545-8545-454545454545";
const SALE_ID = "55555555-5555-4555-8555-555555555555";
const SALE_ITEM_ID = "56565656-5656-4656-8656-565656565656";
const RETURN_ID = "66666666-6666-4666-8666-666666666666";
const CUSTOMER_ID = "77777777-7777-4777-8777-777777777777";

const OFFLINE = { data: null, error: { message: "Failed to fetch" } };

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const baseReturn = {
  id: RETURN_ID,
  shop_id: SHOP_ID,
  product_id: PRODUCT_ID,
  variant_id: null,
  room_id: ROOM_BACK,
  quantity: 2,
  unit_price: 150,
  refund_method: "credit" as const,
  reason: "Damaged",
  sale_id: SALE_ID,
  sale_item_id: SALE_ITEM_ID,
  customer_id: CUSTOMER_ID,
};

beforeEach(() => {
  rpc.mockReset();
  enqueue.mockReset();
  enqueue.mockResolvedValue("queued");
  db = {
    customers: memTable([
      { id: CUSTOMER_ID, shop_id: SHOP_ID, name: "Amina", balance: -500 },
    ]),
    products: memTable([{ id: PRODUCT_ID, shop_id: SHOP_ID, quantity: 10 }]),
    product_variants: memTable([
      { id: VARIANT_ID, product_id: PRODUCT_ID, quantity: 4 },
    ]),
  };
});

// ─── useProcessCustomerReturn ─────────────────────────────────────────────────

describe("useProcessCustomerReturn offline", () => {
  it("queues PROCESS_CUSTOMER_RETURN with the caller's stable return id and room, and returns that id", async () => {
    rpc.mockResolvedValue(OFFLINE);
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    let returned: string | undefined;
    await act(async () => {
      returned = await result.current.mutateAsync(baseReturn);
    });

    expect(returned).toBe(RETURN_ID);
    expect(rpc).toHaveBeenCalledWith("process_customer_return", {
      p_return: expect.objectContaining({ id: RETURN_ID, room_id: ROOM_BACK }),
    });
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [shop, command, payload] = enqueue.mock.calls[0];
    expect(shop).toBe(SHOP_ID);
    expect(command).toBe("PROCESS_CUSTOMER_RETURN");
    expect(payload.return).toMatchObject({
      id: RETURN_ID,
      shop_id: SHOP_ID,
      product_id: PRODUCT_ID,
      room_id: ROOM_BACK,
      quantity: 2,
      refund_amount: 300, // defaults to quantity * unit_price
      refund_method: "credit",
      sale_item_id: SALE_ITEM_ID,
      customer_id: CUSTOMER_ID,
    });
  });

  it("applies the optimistic stock and store-credit update exactly once", async () => {
    rpc.mockResolvedValue(OFFLINE);
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync(baseReturn);
    });

    expect(db.products.map.get(PRODUCT_ID)!.quantity).toBe(12);
    expect(db.customers.map.get(CUSTOMER_ID)!.balance).toBe(-200);
    expect(db.products.update).toHaveBeenCalledTimes(1);
    expect(db.customers.update).toHaveBeenCalledTimes(1);
    expect(db.product_variants.update).not.toHaveBeenCalled();
  });

  it("does not credit the customer balance for a cash refund", async () => {
    rpc.mockResolvedValue(OFFLINE);
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync({
        ...baseReturn,
        refund_method: "cash",
      });
    });

    expect(db.customers.map.get(CUSTOMER_ID)!.balance).toBe(-500);
    expect(db.products.map.get(PRODUCT_ID)!.quantity).toBe(12);
  });

  it("re-submitting the same return id re-queues the SAME id so the server dedupes it", async () => {
    rpc.mockResolvedValue(OFFLINE);
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync(baseReturn);
    });
    await act(async () => {
      await result.current.mutateAsync(baseReturn);
    });

    const ids = enqueue.mock.calls.map(
      ([, , p]) => (p.return as { id: string }).id,
    );
    expect(ids).toEqual([RETURN_ID, RETURN_ID]);
  });

  it("does not enqueue when the RPC succeeds online", async () => {
    rpc.mockResolvedValue({ data: RETURN_ID, error: null });
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync(baseReturn);
    });

    expect(enqueue).not.toHaveBeenCalled();
  });

  it.each([
    ["over-return", "Invalid return: only 0 of 2 units are still returnable"],
    ["voided sale", "Invalid return: this sale has been voided"],
    [
      "missing sale line",
      "Invalid return: select the sale and the sale item being returned",
    ],
  ])(
    "a server rejection (%s) is surfaced, NOT queued, and leaves local stock/credit untouched",
    async (_case, message) => {
      rpc.mockResolvedValue({ data: null, error: { message, code: "22023" } });
      const { result } = renderHook(() => useProcessCustomerReturn(), {
        wrapper,
      });

      await expect(
        act(async () => {
          await result.current.mutateAsync(baseReturn);
        }),
      ).rejects.toMatchObject({ message });

      expect(enqueue).not.toHaveBeenCalled();
      expect(db.products.map.get(PRODUCT_ID)!.quantity).toBe(10);
      expect(db.customers.map.get(CUSTOMER_ID)!.balance).toBe(-500);
      expect(db.products.update).not.toHaveBeenCalled();
      expect(db.customers.update).not.toHaveBeenCalled();
    },
  );

  it("a thrown network exception is treated as offline and queued", async () => {
    rpc.mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await act(async () => {
      await result.current.mutateAsync(baseReturn);
    });

    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(db.products.map.get(PRODUCT_ID)!.quantity).toBe(12);
  });

  it("rejects an invalid quantity before calling the RPC or queueing", async () => {
    const { result } = renderHook(() => useProcessCustomerReturn(), {
      wrapper,
    });

    await expect(
      act(async () => {
        await result.current.mutateAsync({ ...baseReturn, quantity: 0 });
      }),
    ).rejects.toThrow();

    expect(rpc).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
    expect(db.products.map.get(PRODUCT_ID)!.quantity).toBe(10);
  });
});

// ─── useDeleteCustomer ────────────────────────────────────────────────────────

describe("useDeleteCustomer offline", () => {
  it("queues MANAGE_CUSTOMER DELETE and removes the customer locally", async () => {
    rpc.mockResolvedValue(OFFLINE);
    const { result } = renderHook(() => useDeleteCustomer(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        shopId: SHOP_ID,
        customerId: CUSTOMER_ID,
      });
    });

    expect(rpc).toHaveBeenCalledWith("manage_customer", {
      p_op: "DELETE",
      p_customer: { id: CUSTOMER_ID, shop_id: SHOP_ID },
    });
    expect(enqueue).toHaveBeenCalledWith(SHOP_ID, "MANAGE_CUSTOMER", {
      op: "DELETE",
      customer: { id: CUSTOMER_ID, shop_id: SHOP_ID },
    });
    expect(db.customers.map.has(CUSTOMER_ID)).toBe(false);
  });

  it("does not enqueue when online delete succeeds", async () => {
    rpc.mockResolvedValue({ data: CUSTOMER_ID, error: null });
    const { result } = renderHook(() => useDeleteCustomer(), { wrapper });

    await act(async () => {
      await result.current.mutateAsync({
        shopId: SHOP_ID,
        customerId: CUSTOMER_ID,
      });
    });

    expect(enqueue).not.toHaveBeenCalled();
    expect(db.customers.map.has(CUSTOMER_ID)).toBe(false);
  });
});
