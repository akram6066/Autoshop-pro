/**
 * Application side of the sales financial rules (database side:
 * tests/db/salesFinancialIntegrity.db.test.ts):
 *
 *   * useRecordSale sends the real selling prices (above / below catalog), a
 *     total that equals items + delivery fee, delivery_fee itself, and NEVER a
 *     status; an empty sale or a negative payment is refused before any call;
 *   * useRecordCustomerPayment keeps ONE payment id across the online call and
 *     a queued retry (no duplicate credit), moves the local balance the same
 *     way as the server (debt first, excess = credit), queues only when the
 *     server could not be reached, and never queues a refusal.
 */
import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const rpc = vi.fn();
vi.mock("@/lib/supabase/client", () => ({ createClient: () => ({ rpc }) }));
const enqueue = vi.fn();
vi.mock("@/lib/sync/queue", () => ({
  enqueue: (...a: unknown[]) => enqueue(...a),
  notifyQueueChanged: vi.fn(),
}));

const customers = new Map<string, { id: string; balance: number }>();
const payments: unknown[] = [];
// Dexie stand-in: customers / customer_payments are real in-memory tables, every
// other table (the sale's local copy) accepts and ignores what it is given.
const noopTable = () => ({
  get: async () => undefined,
  put: async () => undefined,
  bulkPut: async () => undefined,
  update: async () => 0,
  delete: async () => undefined,
  toArray: async () => [],
  where: () => ({
    equals: () => ({
      modify: async () => 0,
      count: async () => 0,
      toArray: async () => [],
      first: async () => undefined,
    }),
  }),
});
vi.mock("@/lib/db/instance", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db/instance")>();
  const real = {
    customers: {
      get: async (id: string) =>
        customers.has(id) ? { ...customers.get(id)! } : undefined,
      update: async (id: string, ch: Record<string, unknown>) => {
        customers.set(id, { ...customers.get(id)!, ...ch } as never);
        return 1;
      },
    },
    customer_payments: { put: async (row: unknown) => void payments.push(row) },
    transaction: async (...args: unknown[]) => {
      const fn = args[args.length - 1] as () => Promise<unknown>;
      return fn();
    },
  } as Record<string, unknown>;
  const db = new Proxy(real, {
    get: (t, p: string) => (p in t ? t[p] : noopTable()),
  });
  return {
    ...actual,
    getDb: () => db,
    getPendingDeductions: vi.fn(),
    getLocalInventoryLevels: vi.fn(async () => []),
    getLocalProducts: vi.fn(async () => []),
  };
});

import { useRecordSale } from "@/hooks/useSales";
import { useRecordCustomerPayment } from "@/hooks/useCustomers";
import type { CartItem, Product } from "@/types/app";

const SHOP = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const CUSTOMER = "33333333-3333-4333-8333-333333333333";

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const product = (price: number, id = "p1"): Product =>
  ({
    id,
    shop_id: SHOP,
    name: "Tyre",
    sku: "T",
    category: "Tire",
    quantity: 50,
    min_stock: 1,
    price,
    size: null,
    room_id: "r1",
    is_archived: false,
    updated_at: "",
  }) as unknown as Product;
const line = (
  p: Product,
  unit_price: number,
  quantity = 1,
  overrideReason?: string,
): CartItem => ({
  cartKey: `${p.id}:${unit_price}`,
  product: p,
  maxQuantity: 50,
  quantity,
  unit_price,
  overrideReason,
});

const sentSale = () =>
  rpc.mock.calls.find((c) => c[0] === "record_sale")![1] as {
    p_sale: Record<string, unknown>;
    p_items: Array<Record<string, unknown>>;
  };

beforeEach(() => {
  vi.clearAllMocks();
  customers.clear();
  payments.length = 0;
  rpc.mockResolvedValue({ data: null, error: null });
  localStorage.clear();
});

describe("useRecordSale payload", () => {
  const base = { shopId: SHOP, userId: USER, paymentMethod: "cash" as const };

  it("staff prices above and below the catalog price are sent as entered; total = sum of lines", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        ...base,
        items: [
          line(product(100), 40, 1, "discount"),
          line(product(100, "p2"), 250, 2, "markup"),
          line(product(0, "p3"), 700, 1, "unpriced item"),
        ],
      });
    });
    const { p_sale, p_items } = sentSale();
    expect(p_items.map((i) => i.unit_price)).toEqual([40, 250, 700]);
    expect(p_items.map((i) => i.original_price)).toEqual([100, 100, 0]);
    expect(p_sale.total_amount).toBe(40 + 500 + 700);
    expect(p_sale.amount_paid).toBe(1240);
    expect(p_sale.delivery_fee).toBe(0);
  });

  it("delivery: delivery_fee is sent and total = items + fee", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        ...base,
        items: [line(product(100), 100)],
        deliveryAddress: "Westlands",
        deliveryFee: 150,
      });
    });
    const { p_sale } = sentSale();
    expect(p_sale.delivery_fee).toBe(150);
    expect(p_sale.total_amount).toBe(250);
    expect(p_sale.delivery_address).toBe("Westlands");
  });

  it("never sends a status (the server decides; a client 'voided' is not a thing)", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        ...base,
        items: [line(product(100), 100)],
      });
    });
    expect(sentSale().p_sale).not.toHaveProperty("status");
  });

  it("partial payment: amount_paid is what was paid, the rest is for the customer's balance", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        ...base,
        paymentMethod: "partial",
        customerId: CUSTOMER,
        amountPaid: 100,
        items: [line(product(300), 300)],
      });
    });
    const { p_sale } = sentSale();
    expect(p_sale).toMatchObject({
      total_amount: 300,
      amount_paid: 100,
      customer_id: CUSTOMER,
      payment_method: "partial",
    });
  });

  it("credit sale: nothing paid", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        ...base,
        paymentMethod: "credit",
        customerId: CUSTOMER,
        items: [line(product(150), 150)],
      });
    });
    expect(sentSale().p_sale).toMatchObject({
      total_amount: 150,
      amount_paid: 0,
    });
  });

  it("an empty sale is refused before any call", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({ ...base, items: [] }),
      ).rejects.toThrow(/at least one item/i);
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a negative amount paid is refused before any call", async () => {
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({
          ...base,
          paymentMethod: "partial",
          customerId: CUSTOMER,
          amountPaid: -5,
          items: [line(product(100), 100)],
        }),
      ).rejects.toThrow(/negative/i);
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  describe("delivery fee", () => {
    it("is optional: omitted means delivery_fee 0 and total = items", async () => {
      const { result } = renderHook(() => useRecordSale(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          ...base,
          items: [line(product(100), 100)],
        });
      });
      expect(sentSale().p_sale).toMatchObject({
        delivery_fee: 0,
        total_amount: 100,
      });
    });

    it("uses the fee actually entered, with no cap", async () => {
      const { result } = renderHook(() => useRecordSale(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          ...base,
          items: [line(product(100), 100)],
          deliveryAddress: "Mombasa",
          deliveryFee: 25000,
        });
      });
      expect(sentSale().p_sale).toMatchObject({
        delivery_fee: 25000,
        total_amount: 25100,
      });
    });

    it.each([
      ["NaN", Number.NaN],
      ["Infinity", Number.POSITIVE_INFINITY],
      ["a negative fee", -50],
      ["a string", "150" as unknown as number],
      ["null", null as unknown as number],
    ])("%s is refused before any call or queue write", async (_label, bad) => {
      const { result } = renderHook(() => useRecordSale(), { wrapper });
      await act(async () => {
        await expect(
          result.current.mutateAsync({
            ...base,
            items: [line(product(100), 100)],
            deliveryAddress: "X",
            deliveryFee: bad,
          }),
        ).rejects.toThrow(/delivery fee/i);
      });
      expect(rpc).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    });

    it("offline: the queued RECORD_SALE carries the same numeric delivery_fee and total", async () => {
      rpc.mockRejectedValue(new Error("Failed to fetch"));
      const { result } = renderHook(() => useRecordSale(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          ...base,
          items: [line(product(100), 100)],
          deliveryAddress: "Kisumu",
          deliveryFee: 300,
        });
      });
      const queued = enqueue.mock.calls.find((c) => c[1] === "RECORD_SALE");
      expect(queued).toBeDefined();
      expect(
        (queued![2] as { sale: Record<string, unknown> }).sale,
      ).toMatchObject({ delivery_fee: 300, total_amount: 400 });
    });

    it("offline without delivery: the queued sale carries delivery_fee 0", async () => {
      rpc.mockRejectedValue(new Error("Failed to fetch"));
      const { result } = renderHook(() => useRecordSale(), { wrapper });
      await act(async () => {
        await result.current.mutateAsync({
          ...base,
          items: [line(product(100), 100)],
        });
      });
      const queued = enqueue.mock.calls.find((c) => c[1] === "RECORD_SALE");
      expect(
        (queued![2] as { sale: Record<string, unknown> }).sale,
      ).toMatchObject({ delivery_fee: 0, total_amount: 100 });
    });
  });

  it("a server refusal is final: nothing is queued", async () => {
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: "22023",
        message: "Invalid sale: the total does not match the items",
      },
    });
    const { result } = renderHook(() => useRecordSale(), { wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({
          ...base,
          items: [line(product(100), 100)],
        }),
      ).rejects.toBeTruthy();
    });
    expect(enqueue).not.toHaveBeenCalled();
  });
});

describe("useRecordCustomerPayment", () => {
  const pay = async (amount: number) => {
    const { result } = renderHook(() => useRecordCustomerPayment(), {
      wrapper,
    });
    await act(async () => {
      await result.current.mutateAsync({
        shopId: SHOP,
        customerId: CUSTOMER,
        userId: USER,
        amount,
      });
    });
  };

  it("exact payment: local balance reaches 0 (same ledger as the server)", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
    await pay(300);
    expect(customers.get(CUSTOMER)!.balance).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("partial payment leaves debt", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
    await pay(100);
    expect(customers.get(CUSTOMER)!.balance).toBe(-200);
  });

  it("overpayment clears the debt and the excess becomes credit (positive balance)", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
    await pay(500);
    expect(customers.get(CUSTOMER)!.balance).toBe(200);
  });

  it("offline: queued once with the SAME payment id that was sent online (a retry cannot add credit twice)", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
    rpc.mockResolvedValue({
      data: null,
      error: { message: "Failed to fetch" },
    });
    await pay(500);
    const sentId = (rpc.mock.calls[0][1] as { p_payment: { id: string } })
      .p_payment.id;
    expect(enqueue).toHaveBeenCalledTimes(1);
    const [shop, command, body] = enqueue.mock.calls[0] as [
      string,
      string,
      { payment: { id: string; amount: number } },
    ];
    expect([shop, command]).toEqual([SHOP, "RECORD_CUSTOMER_PAYMENT"]);
    expect(body.payment.id).toBe(sentId);
    expect(body.payment.amount).toBe(500);
    expect(customers.get(CUSTOMER)!.balance).toBe(200); // shown once locally
  });

  it("a thrown network exception is queued too", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -100 });
    rpc.mockRejectedValue(new TypeError("Failed to fetch"));
    await pay(100);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("a server refusal is final: not queued, local balance untouched, error shown", async () => {
    customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
    rpc.mockResolvedValue({
      data: null,
      error: {
        code: "22023",
        message: "Invalid payment: the amount must be greater than 0",
      },
    });
    const { result } = renderHook(() => useRecordCustomerPayment(), {
      wrapper,
    });
    await act(async () => {
      await expect(
        result.current.mutateAsync({
          shopId: SHOP,
          customerId: CUSTOMER,
          userId: USER,
          amount: 50,
        }),
      ).rejects.toBeTruthy();
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect(customers.get(CUSTOMER)!.balance).toBe(-300);
    expect(payments).toHaveLength(0);
  });

  describe("ambiguous failures are queued with the SAME payment id; definitive refusals are not", () => {
    const AMBIGUOUS: Array<[string, { code?: string; message: string }]> = [
      ["gateway 502 with no database code", { message: "Bad Gateway" }],
      [
        "gateway 504 (HTML body)",
        {
          code: "",
          message: "<html><title>504 Gateway Time-out</title></html>",
        },
      ],
      [
        "statement timeout 57014",
        {
          code: "57014",
          message: "canceling statement due to statement timeout",
        },
      ],
      [
        "connection failure 08006",
        { code: "08006", message: "connection failure" },
      ],
      ["deadlock 40P01", { code: "40P01", message: "deadlock detected" }],
      [
        "too many connections 53300",
        { code: "53300", message: "too many connections" },
      ],
      [
        "PostgREST / proxy error PGRST301",
        { code: "PGRST301", message: "JWT expired" },
      ],
      ["empty error", { message: "" }],
    ];
    for (const [name, error] of AMBIGUOUS) {
      it(`${name}: queued once, same id as the attempt, credit shown once locally`, async () => {
        customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
        rpc.mockResolvedValue({ data: null, error });
        await pay(500);
        expect(rpc).toHaveBeenCalledTimes(1);
        const sentId = (rpc.mock.calls[0][1] as { p_payment: { id: string } })
          .p_payment.id;
        expect(enqueue).toHaveBeenCalledTimes(1);
        const body = enqueue.mock.calls[0][2] as {
          payment: { id: string; amount: number };
        };
        expect(body.payment.id).toBe(sentId);
        expect(body.payment.amount).toBe(500);
        expect(customers.get(CUSTOMER)!.balance).toBe(200);
      });
    }

    const DEFINITIVE: Array<[string, { code: string; message: string }]> = [
      [
        "invalid parameter 22023",
        {
          code: "22023",
          message: "Invalid payment: the amount must be greater than 0",
        },
      ],
      [
        "not authorized 42501",
        { code: "42501", message: "Not authorized for this shop" },
      ],
      [
        "conflict 23505",
        {
          code: "23505",
          message:
            "Sync conflict: this payment id is already used by another shop or user.",
        },
      ],
      ["raised exception P0001", { code: "P0001", message: "boom" }],
    ];
    for (const [name, error] of DEFINITIVE) {
      it(`${name}: shown, not queued, local balance untouched`, async () => {
        customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
        rpc.mockResolvedValue({ data: null, error });
        const { result } = renderHook(() => useRecordCustomerPayment(), {
          wrapper,
        });
        await act(async () => {
          await expect(
            result.current.mutateAsync({
              shopId: SHOP,
              customerId: CUSTOMER,
              userId: USER,
              amount: 50,
            }),
          ).rejects.toBeTruthy();
        });
        expect(enqueue).not.toHaveBeenCalled();
        expect(customers.get(CUSTOMER)!.balance).toBe(-300);
      });
    }

    it("a browser that reports itself offline always queues, even with a database-looking error", async () => {
      customers.set(CUSTOMER, { id: CUSTOMER, balance: -100 });
      rpc.mockResolvedValue({
        data: null,
        error: { code: "42501", message: "x" },
      });
      const spy = vi
        .spyOn(window.navigator, "onLine", "get")
        .mockReturnValue(false);
      try {
        await pay(100);
      } finally {
        spy.mockRestore();
      }
      expect(enqueue).toHaveBeenCalledTimes(1);
    });

    it("a queued retry that the server already applied is a no-op for credit: same id in every attempt", async () => {
      customers.set(CUSTOMER, { id: CUSTOMER, balance: -300 });
      rpc.mockResolvedValue({
        data: null,
        error: {
          code: "57014",
          message: "canceling statement due to statement timeout",
        },
      });
      await pay(500);
      const ids = new Set<string>();
      ids.add(
        (rpc.mock.calls[0][1] as { p_payment: { id: string } }).p_payment.id,
      );
      ids.add(
        (enqueue.mock.calls[0][2] as { payment: { id: string } }).payment.id,
      );
      expect(ids.size).toBe(1); // the server's replay of this id returns the first payment (see DB tests)
    });
  });

  it("zero and negative amounts are rejected by validation before any call", async () => {
    const { result } = renderHook(() => useRecordCustomerPayment(), {
      wrapper,
    });
    for (const amount of [0, -20]) {
      await act(async () => {
        await expect(
          result.current.mutateAsync({
            shopId: SHOP,
            customerId: CUSTOMER,
            userId: USER,
            amount,
          }),
        ).rejects.toBeTruthy();
      });
    }
    expect(rpc).not.toHaveBeenCalled();
  });
});
