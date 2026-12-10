import React from "react";
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  within,
  fireEvent,
  waitFor,
  renderHook,
  act,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { levelRowKey } from "@/lib/db/levelKey";
import type {
  CartItem,
  InventoryLevel,
  Product,
  ProductVariant,
  Room,
  Sale,
  SaleItem,
  StockMovement,
  SyncCommand,
} from "@/types/app";

// ─── In-memory serialized Dexie test double ───────────────────────────────────

interface MemTables {
  inventory_levels: Map<string, InventoryLevel>;
  products: Map<string, Product>;
  product_variants: Map<string, ProductVariant>;
  sync_queue: Map<string, SyncCommand>;
  sales: Map<string, Sale>;
  sale_items: Map<string, SaleItem>;
  stock_movements: Map<string, StockMovement>;
  inventory_movements: Map<string, Record<string, unknown>>;
}

function createMemDb() {
  const store: MemTables = {
    inventory_levels: new Map(),
    products: new Map(),
    product_variants: new Map(),
    sync_queue: new Map(),
    sales: new Map(),
    sale_items: new Map(),
    stock_movements: new Map(),
    inventory_movements: new Map(),
  };

  let txChain = Promise.resolve();

  function makeTable<T extends { id: string }>(map: Map<string, T>) {
    const matchEntry = (item: T, index: string, val: unknown): boolean => {
      const rec = item as unknown as Record<string, unknown>;
      if (index === "[shop_id+status]" && Array.isArray(val)) {
        return rec.shop_id === val[0] && rec.status === val[1];
      }
      return rec[index] === val;
    };

    const makeCollection = (predicate: (item: T) => boolean) => ({
      toArray: async () => Array.from(map.values()).filter(predicate),
      count: async () => Array.from(map.values()).filter(predicate).length,
      sortBy: async (field: string) =>
        Array.from(map.values())
          .filter(predicate)
          .sort((a, b) => {
            const av = String(
              (a as unknown as Record<string, unknown>)[field] ?? "",
            );
            const bv = String(
              (b as unknown as Record<string, unknown>)[field] ?? "",
            );
            return av.localeCompare(bv);
          }),
      filter: (fn: (item: T) => boolean) =>
        makeCollection((item) => predicate(item) && fn(item)),
      modify: async (mutator: (item: T) => void) => {
        for (const [k, v] of map.entries()) {
          if (predicate(v)) {
            const copy = structuredClone(v);
            mutator(copy);
            map.set(k, copy);
          }
        }
      },
    });

    return {
      get: async (id: string) => {
        const v = map.get(id);
        return v ? structuredClone(v) : undefined;
      },
      put: async (item: T) => {
        map.set(item.id, structuredClone(item));
        return item.id;
      },
      bulkPut: async (items: T[]) => {
        for (const item of items) {
          map.set(item.id, structuredClone(item));
        }
      },
      update: async (id: string, changes: Partial<T>) => {
        const cur = map.get(id);
        if (!cur) return 0;
        map.set(id, structuredClone({ ...cur, ...changes }));
        return 1;
      },
      delete: async (id: string) => {
        map.delete(id);
      },
      bulkDelete: async (ids: string[]) => {
        for (const id of ids) map.delete(id);
      },
      toArray: async () =>
        Array.from(map.values()).map((v) => structuredClone(v)),
      filter: (fn: (item: T) => boolean) => makeCollection(fn),
      where: (index: string) => ({
        equals: (val: unknown) =>
          makeCollection((item) => matchEntry(item, index, val)),
      }),
    };
  }

  const db = {
    _store: store,
    inventory_levels: makeTable(store.inventory_levels),
    products: makeTable(store.products),
    product_variants: makeTable(store.product_variants),
    sync_queue: makeTable(store.sync_queue),
    sales: makeTable(store.sales),
    sale_items: makeTable(store.sale_items),
    stock_movements: makeTable(store.stock_movements),
    inventory_movements: makeTable(
      store.inventory_movements as unknown as Map<string, { id: string }>,
    ),
    // Serialized readwrite transactions with snapshot rollback on error (mirrors IndexedDB)
    transaction: <R,>(
      _mode: string,
      _tables: unknown,
      fn: () => Promise<R>,
    ): Promise<R> => {
      const next = txChain.then(async () => {
        const snap = {
          inventory_levels: new Map(
            Array.from(store.inventory_levels.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          products: new Map(
            Array.from(store.products.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          product_variants: new Map(
            Array.from(store.product_variants.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          sync_queue: new Map(
            Array.from(store.sync_queue.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          sales: new Map(
            Array.from(store.sales.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          sale_items: new Map(
            Array.from(store.sale_items.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
          stock_movements: new Map(
            Array.from(store.stock_movements.entries()).map(([k, v]) => [
              k,
              structuredClone(v),
            ]),
          ),
        };
        try {
          return await fn();
        } catch (err) {
          store.inventory_levels.clear();
          snap.inventory_levels.forEach((v, k) =>
            store.inventory_levels.set(k, v),
          );
          store.products.clear();
          snap.products.forEach((v, k) => store.products.set(k, v));
          store.product_variants.clear();
          snap.product_variants.forEach((v, k) =>
            store.product_variants.set(k, v),
          );
          store.sync_queue.clear();
          snap.sync_queue.forEach((v, k) => store.sync_queue.set(k, v));
          store.sales.clear();
          snap.sales.forEach((v, k) => store.sales.set(k, v));
          store.sale_items.clear();
          snap.sale_items.forEach((v, k) => store.sale_items.set(k, v));
          store.stock_movements.clear();
          snap.stock_movements.forEach((v, k) =>
            store.stock_movements.set(k, v),
          );
          throw err;
        }
      });
      txChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };

  return db;
}

let activeMemDb = createMemDb();
const mockRpc = vi.fn();
const mockFrom = vi.fn();

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    rpc: mockRpc,
    from: mockFrom,
    // Owner-only actions verify the user with the Auth server (USER_ID below).
    auth: {
      getUser: async () => ({
        data: { user: { id: "aaaa1111-1111-4111-8111-111111111111" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("dexie", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dexie")>();
  return {
    ...actual,
    liveQuery: (querier: () => Promise<unknown>) => ({
      subscribe: ({ next }: { next: (v: unknown) => void }) => {
        let active = true;
        const run = () => {
          querier().then((res) => {
            if (active) next(res);
          });
        };
        run();
        const id = setInterval(run, 25);
        return {
          unsubscribe: () => {
            active = false;
            clearInterval(id);
          },
        };
      },
    }),
  };
});

import { useAuthStore } from "@/stores/authStore";
import { useCan } from "@/hooks/useCan";
import { useTransferStock } from "@/hooks/useProducts";
import { useRecordSale, useVoidSale } from "@/hooks/useSales";
import { __setDbForTests, seedInventoryLevels } from "@/lib/db/instance";
import {
  flushQueue,
  discardFailedCommand,
  clearFailed,
  retryFailedCommand,
} from "@/lib/sync/queue";
import { SyncBadge } from "@/components/shop/SyncBadge";
import { InventoryTable } from "@/app/(shop)/inventory/_components/InventoryTable";
import { InventoryMobileList } from "@/app/(shop)/inventory/_components/InventoryMobileList";
import { DeleteProductModal } from "@/app/(shop)/inventory/_components/DeleteProductModal";
import { TransferModal } from "@/app/(shop)/inventory/_components/TransferModal";
import {
  buildInventoryLocationRows,
  type LevelRow,
} from "@/hooks/useInventoryLevels";

const SHOP_ID = "89e023bd-c566-4f8a-b9d7-b85d611167b1";
const USER_ID = "aaaa1111-1111-4111-8111-111111111111";
const PROD_ID = "bbbb2222-2222-4222-8222-222222222222";
const OTHER_PROD_ID = "cccc3333-3333-4333-8333-333333333333";
const ROOM_A = "11111111-1111-4111-8111-111111111111";
const ROOM_B = "22222222-2222-4222-8222-222222222222";

const ROOMS: Room[] = [
  {
    id: ROOM_A,
    shop_id: SHOP_ID,
    name: "Main Floor",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: ROOM_B,
    shop_id: SHOP_ID,
    name: "Store B",
    created_at: "2026-01-01T00:00:00Z",
  },
];

function makeWrapper(qc: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: PROD_ID,
    shop_id: SHOP_ID,
    room_id: ROOM_A,
    name: "Toyota Oil Filter",
    sku: "FLT-TOY-90915",
    category: "Filter",
    quantity: 120,
    min_stock: 10,
    price: 1500,
    size: null,
    is_archived: false,
    updated_at: "2026-11-01T00:00:00Z",
    ...overrides,
  };
}

async function seedTwoRoomStock(prodQtyA = 100, prodQtyB = 20) {
  const prod = makeProduct({ quantity: prodQtyA + prodQtyB });
  await activeMemDb.products.put(prod);
  await activeMemDb.inventory_levels.bulkPut([
    {
      id: levelRowKey(ROOM_A, PROD_ID, null),
      shop_id: SHOP_ID,
      room_id: ROOM_A,
      product_id: PROD_ID,
      variant_id: null,
      quantity: prodQtyA,
      min_stock: 0,
      updated_at: "2026-11-01T00:00:00Z",
    },
    {
      id: levelRowKey(ROOM_B, PROD_ID, null),
      shop_id: SHOP_ID,
      room_id: ROOM_B,
      product_id: PROD_ID,
      variant_id: null,
      quantity: prodQtyB,
      min_stock: 0,
      updated_at: "2026-11-01T00:00:00Z",
    },
  ]);
  return prod;
}

describe("Room-Specific POS Sales & Voiding", () => {
  beforeEach(() => {
    activeMemDb = createMemDb();
    __setDbForTests(activeMemDb as never);
    vi.clearAllMocks();
    localStorage.clear();
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    useAuthStore.setState({
      // Fixture: the signed-in user who owns queued entries.
      user: { id: USER_ID },
      shopId: SHOP_ID,
      shops: [
        {
          id: SHOP_ID,
          name: "Autodrive",
          address: null,
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
      ],
    } as never);
  });

  it("passes room_id on each sale_items line and deducts each room independently when selling same product from two rooms", async () => {
    const prod = await seedTwoRoomStock(85, 35);
    mockRpc.mockResolvedValue({ data: null, error: null });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useRecordSale(), {
      wrapper: makeWrapper(qc),
    });

    const cartItems: CartItem[] = [
      {
        cartKey: `${PROD_ID}@${ROOM_A}`,
        product: prod,
        roomId: ROOM_A,
        roomName: "Main Floor",
        maxQuantity: 85,
        quantity: 3,
        unit_price: 1500,
      },
      {
        cartKey: `${PROD_ID}@${ROOM_B}`,
        product: prod,
        roomId: ROOM_B,
        roomName: "Store B",
        maxQuantity: 35,
        quantity: 5,
        unit_price: 1500,
      },
    ];

    await act(async () => {
      await result.current.mutateAsync({
        shopId: SHOP_ID,
        userId: USER_ID,
        items: cartItems,
        paymentMethod: "cash",
      });
    });

    expect(mockRpc).toHaveBeenCalledWith(
      "record_sale",
      expect.objectContaining({
        p_items: [
          expect.objectContaining({
            product_id: PROD_ID,
            room_id: ROOM_A,
            quantity: 3,
          }),
          expect.objectContaining({
            product_id: PROD_ID,
            room_id: ROOM_B,
            quantity: 5,
          }),
        ],
      }),
    );

    const levelA = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_A, PROD_ID, null),
    );
    const levelB = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_B, PROD_ID, null),
    );
    const updatedProd = await activeMemDb.products.get(PROD_ID);

    expect(levelA?.quantity).toBe(82);
    expect(levelB?.quantity).toBe(30);
    expect(updatedProd?.quantity).toBe(112);
  });

  it("calls void_sale RPC and invalidates products, variants, and inventory-levels caches", async () => {
    mockRpc.mockResolvedValue({ data: null, error: null });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(qc, "invalidateQueries");

    const { result } = renderHook(() => useVoidSale(), {
      wrapper: makeWrapper(qc),
    });

    const saleId = crypto.randomUUID();
    await act(async () => {
      await result.current.mutateAsync({ saleId, shopId: SHOP_ID });
    });

    expect(mockRpc).toHaveBeenCalledWith("void_sale", {
      p_sale_id: saleId,
      p_shop_id: SHOP_ID,
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["inventory-levels", SHOP_ID],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["variants", "shop", SHOP_ID],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["products", SHOP_ID],
    });
  });
});

describe("Offline Transfers, Concurrency, Idempotency & Sync Recovery", () => {
  beforeEach(() => {
    activeMemDb = createMemDb();
    __setDbForTests(activeMemDb as never);
    vi.clearAllMocks();
    localStorage.clear();
    global.fetch = vi.fn();
    Object.defineProperty(navigator, "onLine", {
      value: false,
      configurable: true,
    });
    useAuthStore.setState({
      // Fixture: the signed-in user who owns queued entries.
      user: { id: USER_ID },
      shopId: SHOP_ID,
      shops: [
        {
          id: SHOP_ID,
          name: "Autodrive",
          address: null,
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
      ],
    } as never);
  });

  it("atomically updates room balances (100->85, 20->35), preserves total stock (120), and enforces idempotency offline", async () => {
    await seedTwoRoomStock(100, 20);
    mockRpc.mockRejectedValue(new Error("Failed to fetch"));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });

    const transferId = crypto.randomUUID();
    const payload = {
      transferId,
      sourceProductId: PROD_ID,
      variantId: null,
      fromRoomId: ROOM_A,
      destShopId: SHOP_ID,
      destRoomId: ROOM_B,
      quantity: 15,
      reason: "Move to display room",
      transferDate: "2026-11-07T00:00:00.000Z",
    };

    let res1:
      | Awaited<ReturnType<typeof result.current.mutateAsync>>
      | undefined;
    await act(async () => {
      res1 = await result.current.mutateAsync(payload);
    });
    expect(res1?.status).toBe("offline");

    // Replaying with the exact same transferId offline must NOT double-deduct
    await act(async () => {
      await result.current.mutateAsync(payload);
    });

    const levelA = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_A, PROD_ID, null),
    );
    const levelB = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_B, PROD_ID, null),
    );
    const prod = await activeMemDb.products.get(PROD_ID);
    const queued = await activeMemDb.sync_queue.toArray();

    expect(levelA?.quantity).toBe(85);
    expect(levelB?.quantity).toBe(35);
    expect(prod?.quantity).toBe(120); // Total shop stock preserved!
    expect(queued).toHaveLength(1);
    expect(queued[0].id).toBe(transferId);
  });

  it("sends a transfer to ANOTHER shop to the server (the database decides who may), without touching local rooms", async () => {
    await seedTwoRoomStock(100, 20);
    mockRpc.mockClear();
    mockRpc.mockResolvedValue({ data: "dest-product-id", error: null });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });

    let res: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined;
    await act(async () => {
      res = await result.current.mutateAsync({
        transferId: crypto.randomUUID(),
        sourceProductId: PROD_ID,
        variantId: null,
        fromRoomId: ROOM_A,
        destShopId: crypto.randomUUID(), // a shop that is not the current one
        destRoomId: ROOM_B,
        quantity: 5,
      });
    });

    expect(res?.status).toBe("success");
    expect(mockRpc).toHaveBeenCalledWith(
      "transfer_stock",
      expect.objectContaining({ p_quantity: 5 }),
    );
    // the server answered, so nothing is queued or changed locally
    expect(await activeMemDb.sync_queue.toArray()).toHaveLength(0);
  });

  it("an owner's refusal from the server (not an owner of both shops) is shown, not swallowed", async () => {
    await seedTwoRoomStock(100, 20);
    mockRpc.mockClear();
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    mockRpc.mockResolvedValue({
      data: null,
      error: { message: "Not authorized for destination shop", code: "42501" },
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });
    let res: Awaited<ReturnType<typeof result.current.mutateAsync>> | undefined;
    await act(async () => {
      res = await result.current.mutateAsync({
        transferId: crypto.randomUUID(),
        sourceProductId: PROD_ID,
        variantId: null,
        fromRoomId: ROOM_A,
        destShopId: crypto.randomUUID(),
        destRoomId: ROOM_B,
        quantity: 5,
      });
    });
    expect(res?.status).toBe("error");
    expect(await activeMemDb.sync_queue.toArray()).toHaveLength(0);
  });

  it("prevents concurrent offline transfers from exceeding source room stock", async () => {
    await seedTwoRoomStock(100, 20);
    mockRpc.mockRejectedValue(new Error("Failed to fetch"));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });

    // Fire two concurrent offline transfers (60 + 50 = 110 > 100 available in ROOM_A)
    const [r1, r2] = await Promise.all([
      result.current.mutateAsync({
        transferId: crypto.randomUUID(),
        sourceProductId: PROD_ID,
        variantId: null,
        fromRoomId: ROOM_A,
        destShopId: SHOP_ID,
        destRoomId: ROOM_B,
        quantity: 60,
        reason: "Batch 1",
      }),
      result.current.mutateAsync({
        transferId: crypto.randomUUID(),
        sourceProductId: PROD_ID,
        variantId: null,
        fromRoomId: ROOM_A,
        destShopId: SHOP_ID,
        destRoomId: ROOM_B,
        quantity: 50,
        reason: "Batch 2",
      }),
    ]);

    expect(r1.status).toBe("offline");
    expect(r2.status).toBe("error");
    if (r2.status === "error") {
      expect(r2.error.message).toMatch(
        /Insufficient stock in selected location/i,
      );
    }

    const levelA = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_A, PROD_ID, null),
    );
    const levelB = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_B, PROD_ID, null),
    );
    const queued = await activeMemDb.sync_queue.toArray();

    expect(levelA?.quantity).toBe(40);
    expect(levelB?.quantity).toBe(80);
    expect(queued).toHaveLength(1);
  });

  it("preserves pending offline transfer and sale deltas during background server refetches", async () => {
    const prod = await seedTwoRoomStock(100, 20);
    mockRpc.mockRejectedValue(new Error("Failed to fetch"));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result: transferHook } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });
    const { result: saleHook } = renderHook(() => useRecordSale(), {
      wrapper: makeWrapper(qc),
    });

    // 1. Offline transfer of 15 from ROOM_A -> ROOM_B (ROOM_A: 85, ROOM_B: 35)
    await transferHook.current.mutateAsync({
      transferId: crypto.randomUUID(),
      sourceProductId: PROD_ID,
      variantId: null,
      fromRoomId: ROOM_A,
      destShopId: SHOP_ID,
      destRoomId: ROOM_B,
      quantity: 15,
    });

    // 2. Offline POS sale of 5 from ROOM_A (ROOM_A: 80, ROOM_B: 35)
    await saleHook.current.mutateAsync({
      shopId: SHOP_ID,
      userId: USER_ID,
      paymentMethod: "cash",
      items: [
        {
          cartKey: `${PROD_ID}@${ROOM_A}`,
          product: prod,
          roomId: ROOM_A,
          roomName: "Main Floor",
          maxQuantity: 85,
          quantity: 5,
          unit_price: 1500,
        },
      ],
    });

    // 3. Background refetch arrives with pre-offline server balances (100 & 20)
    const merged = await seedInventoryLevels(SHOP_ID, [
      { product_id: PROD_ID, variant_id: null, room_id: ROOM_A, quantity: 100 },
      { product_id: PROD_ID, variant_id: null, room_id: ROOM_B, quantity: 20 },
    ]);

    const mergedA = merged.find((r) => r.room_id === ROOM_A);
    const mergedB = merged.find((r) => r.room_id === ROOM_B);
    expect(mergedA?.quantity).toBe(80);
    expect(mergedB?.quantity).toBe(35);
  });

  it("keeps failed operations visible in SyncBadge, supports Retry, and rolls back stock AT MOST ONCE on Discard", async () => {
    await seedTwoRoomStock(100, 20);
    mockRpc.mockRejectedValue(new Error("Failed to fetch"));
    // Fixture: server confirms the test user is an OWNER of this shop
    // (discard is owner-only and re-verified against shop_members).
    mockFrom.mockImplementation((table: string) => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            maybeSingle: async () =>
              table === "shop_members"
                ? { data: { role: "owner" }, error: null }
                : { data: null, error: null },
          }),
        }),
      }),
    }));

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const { result } = renderHook(() => useTransferStock(), {
      wrapper: makeWrapper(qc),
    });

    const transferId = crypto.randomUUID();
    await result.current.mutateAsync({
      transferId,
      sourceProductId: PROD_ID,
      variantId: null,
      fromRoomId: ROOM_A,
      destShopId: SHOP_ID,
      destRoomId: ROOM_B,
      quantity: 15,
    });

    // Reconnect and simulate deterministic server rejection
    Object.defineProperty(navigator, "onLine", {
      value: true,
      configurable: true,
    });
    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          {
            id: transferId,
            success: false,
            error: "Insufficient stock in source location (available: 2)",
          },
        ],
      }),
    } as Response);

    await flushQueue(SHOP_ID);

    // Verify internal metadata was stripped from wire payload
    const sentBody = JSON.parse(
      String(vi.mocked(global.fetch).mock.calls[0][1]?.body),
    );
    expect(sentBody.commands[0].payload.__appliedDeltas).toBeUndefined();
    expect(sentBody.commands[0].payload.__localDeltaApplied).toBeUndefined();

    // Deterministic error marks entry "failed" immediately on attempt 1
    const failedEntry = await activeMemDb.sync_queue.get(transferId);
    expect(failedEntry?.status).toBe("failed");

    // Render SyncBadge -> MUST NOT auto-delete failed entry!
    render(
      <QueryClientProvider client={qc}>
        <SyncBadge shopId={SHOP_ID} />
      </QueryClientProvider>,
    );

    const badgeBtn = await screen.findByRole("button", {
      name: /1 failed sync operation/i,
    });
    expect(badgeBtn).toHaveTextContent("1 failed");

    // Open failed operations popover and verify error message is visible
    fireEvent.click(badgeBtn);
    expect(
      await screen.findByText(
        "Insufficient stock in source location (available: 2)",
      ),
    ).toBeInTheDocument();

    // Test Retry action when server still rejects -> stays failed until resolved or discarded
    vi.mocked(global.fetch).mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        results: [
          {
            id: transferId,
            success: false,
            error: "Insufficient stock in source location (available: 2)",
          },
        ],
      }),
    } as Response);
    await retryFailedCommand(SHOP_ID, transferId);
    expect((await activeMemDb.sync_queue.get(transferId))?.status).toBe(
      "failed",
    );

    // Call discardFailedCommand AND clearFailed concurrently + sequentially -> rollback MUST execute ONCE!
    const [d1, d2] = await Promise.all([
      discardFailedCommand(SHOP_ID, transferId),
      discardFailedCommand(SHOP_ID, transferId),
    ]);
    await clearFailed(SHOP_ID);

    expect([d1.discarded, d2.discarded].filter(Boolean)).toHaveLength(1);

    const restoredA = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_A, PROD_ID, null),
    );
    const restoredB = await activeMemDb.inventory_levels.get(
      levelRowKey(ROOM_B, PROD_ID, null),
    );
    expect(restoredA?.quantity).toBe(100); // Restored from 85 -> 100 ONCE (never 115!)
    expect(restoredB?.quantity).toBe(20); // Restored from 35 -> 20 ONCE (never 5!)
    expect(await activeMemDb.sync_queue.toArray()).toHaveLength(0);
  });
});

describe("Inventory Per-Location Cards/Rows & Same-Shop Transfer Preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({
      user: { id: USER_ID },
      shopId: SHOP_ID,
      role: "owner",
      shops: [
        {
          id: SHOP_ID,
          name: "Autodrive",
          address: null,
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
      ],
    } as never);
  });

  it("renders separate per-location rows/cards in InventoryTable and InventoryMobileList with room-scoped Transfer, Restock, Status, and Delete warnings", () => {
    const stdProd = makeProduct({
      id: "prod-std",
      name: "Chloride Exide N50",
      sku: "BAT-CL-N50",
      min_stock: 2,
      quantity: 6,
    });
    const varProd = makeProduct({
      id: "prod-var",
      name: "All-Terrain Tire",
      sku: "TIR-ATT",
      quantity: 15,
    });
    const variants: ProductVariant[] = [
      {
        id: "v-1",
        product_id: "prod-var",
        size: "265/70R16",
        sku: "ATT-265",
        price: 22000,
        quantity: 10,
        min_stock: 2,
        created_at: "2026-01-01T00:00:00Z",
      },
      {
        id: "v-2",
        product_id: "prod-var",
        size: "285/75R16",
        sku: "ATT-285",
        price: 25000,
        quantity: 5,
        min_stock: 2,
        created_at: "2026-01-01T00:00:00Z",
      },
    ];

    const levels: LevelRow[] = [
      {
        product_id: "prod-std",
        variant_id: null,
        room_id: ROOM_A,
        quantity: 5,
      },
      {
        product_id: "prod-std",
        variant_id: null,
        room_id: ROOM_B,
        quantity: 1,
      },
      {
        product_id: "prod-var",
        variant_id: "v-1",
        room_id: ROOM_A,
        quantity: 10,
      },
      {
        product_id: "prod-var",
        variant_id: "v-2",
        room_id: ROOM_B,
        quantity: 5,
      },
    ];

    const variantsMap = new Map([["prod-var", variants]]);
    const rows = buildInventoryLocationRows({
      products: [stdProd, varProd],
      variantsByProduct: variantsMap,
      levels,
      rooms: ROOMS,
    });

    // 2 products across 2 rooms each -> 4 distinct location rows/cards
    expect(rows).toHaveLength(4);

    const onTransferClick = vi.fn();
    const onRestockClick = vi.fn();
    const onDeleteClick = vi.fn();

    render(
      <>
        <InventoryTable
          rows={rows}
          totalFilteredCount={rows.length}
          page={0}
          totalPages={1}
          PAGE_SIZE={100}
          selectedIds={new Set()}
          isAllPageSelected={false}
          isSomePageSelected={false}
          onToggleSelect={vi.fn()}
          onSelectAllPage={vi.fn()}
          onSetPage={vi.fn()}
          onDeleteClick={onDeleteClick}
          onTransferClick={onTransferClick}
          onRestockClick={onRestockClick}
        />
        <InventoryMobileList
          rows={rows}
          totalFilteredCount={rows.length}
          page={0}
          totalPages={1}
          PAGE_SIZE={100}
          selectedIds={new Set()}
          onToggleSelect={vi.fn()}
          onSetPage={vi.fn()}
          onDeleteClick={vi.fn()}
          onTransferClick={vi.fn()}
          onRestockClick={vi.fn()}
        />
      </>,
    );

    // Desktop table renders separate rows per location with exact room qty & status
    expect(
      screen.getByTestId(`inventory-table-location-prod-std@${ROOM_A}`),
    ).toHaveTextContent("Main Floor");
    expect(
      screen.getByTestId(`inventory-table-qty-prod-std@${ROOM_A}`),
    ).toHaveTextContent("5");
    expect(
      screen.getByTestId(`inventory-table-row-prod-std@${ROOM_A}`),
    ).toHaveTextContent("In stock");

    expect(
      screen.getByTestId(`inventory-table-location-prod-std@${ROOM_B}`),
    ).toHaveTextContent("Store B");
    expect(
      screen.getByTestId(`inventory-table-qty-prod-std@${ROOM_B}`),
    ).toHaveTextContent("1");
    expect(
      screen.getByTestId(`inventory-table-row-prod-std@${ROOM_B}`),
    ).toHaveTextContent("Low");

    // Variant product also renders separate rows per room with room-scoped size & qty
    expect(
      screen.getByTestId(`inventory-table-qty-prod-var@${ROOM_A}`),
    ).toHaveTextContent("10");
    expect(
      screen.getByTestId(`inventory-table-qty-prod-var@${ROOM_B}`),
    ).toHaveTextContent("5");

    // Mobile list renders separate cards per location as well
    expect(
      screen.getByTestId(`inventory-mobile-location-prod-std@${ROOM_A}`),
    ).toHaveTextContent("Main Floor");
    expect(
      screen.getByTestId(`inventory-mobile-qty-prod-std@${ROOM_A}`),
    ).toHaveTextContent("qty 5");
    expect(
      screen.getByTestId(`inventory-mobile-location-prod-std@${ROOM_B}`),
    ).toHaveTextContent("Store B");
    expect(
      screen.getByTestId(`inventory-mobile-qty-prod-std@${ROOM_B}`),
    ).toHaveTextContent("qty 1");

    // Clicking Transfer & Restock on the Store B row scopes directly to ROOM_B!
    const storeBRow = screen.getByTestId(
      `inventory-table-row-prod-std@${ROOM_B}`,
    );
    fireEvent.click(within(storeBRow).getByTitle("Transfer from Store B"));
    expect(onTransferClick).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "prod-std",
        room_id: ROOM_B,
      }),
    );

    fireEvent.click(within(storeBRow).getByTitle("Restock Store B"));
    expect(onRestockClick).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "prod-std",
        room_id: ROOM_B,
        roomName: "Store B",
        currentQty: 1,
      }),
    );

    // Clicking Delete on a multi-room row passes multi-location context and DeleteProductModal warns
    fireEvent.click(within(storeBRow).getByTitle("Delete Product"));
    const deleteArg = onDeleteClick.mock.calls[0][0];
    expect(deleteArg).toMatchObject({
      id: "prod-std",
      sharedRoomCount: 2,
      shopTotalQty: 6,
    });

    render(
      <DeleteProductModal
        product={deleteArg}
        isDeleting={false}
        onConfirm={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByText(/Held across/i)).toBeInTheDocument();
    expect(screen.getByText(/2 locations/i)).toBeInTheDocument();
  });

  it("shows same-shop before/after balances, unchanged total stock, and non-blocking duplicate-SKU warning in TransferModal", async () => {
    const srcProduct = makeProduct({
      id: PROD_ID,
      name: "Toyota Oil Filter",
      sku: "FLT-TOY-90915",
      room_id: ROOM_A,
      quantity: 120,
    });
    const existingDestSkuProduct = makeProduct({
      id: OTHER_PROD_ID,
      name: "Toyota Oil Filter (Store B Legacy)",
      sku: "FLT-TOY-90915",
      room_id: ROOM_B,
      quantity: 7,
    });

    mockRpc.mockImplementation(async (fnName: string) => {
      if (fnName === "preview_stock_transfer") {
        return {
          data: {
            available: 100,
            dest_available: 20,
            same_shop: true,
            same_location: false,
            dest_product_exists: true,
            dest_variant_exists: true,
            dest_structure_conflict: false,
            dest_room_sku_exists: true,
            dest_room_sku_product_name: "Toyota Oil Filter (Store B Legacy)",
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(
      ["products", SHOP_ID],
      [srcProduct, existingDestSkuProduct],
    );
    qc.setQueryData(["rooms", SHOP_ID], ROOMS);
    qc.setQueryData(["variants", "shop", SHOP_ID], []);
    qc.setQueryData(
      ["inventory-levels", SHOP_ID],
      [
        {
          product_id: PROD_ID,
          variant_id: null,
          room_id: ROOM_A,
          quantity: 100,
        },
        {
          product_id: PROD_ID,
          variant_id: null,
          room_id: ROOM_B,
          quantity: 20,
        },
        {
          product_id: OTHER_PROD_ID,
          variant_id: null,
          room_id: ROOM_B,
          quantity: 7,
        },
      ],
    );

    render(
      <QueryClientProvider client={qc}>
        <TransferModal
          product={{
            id: PROD_ID,
            name: srcProduct.name,
            sku: srcProduct.sku,
            room_id: ROOM_A,
          }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    // Enter transfer quantity 15
    const qtyInput = screen.getByRole("spinbutton");
    fireEvent.change(qtyInput, { target: { value: "15" } });

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith(
        "preview_stock_transfer",
        expect.objectContaining({
          p_source_product_id: PROD_ID,
          p_from_room_id: ROOM_A,
          p_dest_shop_id: SHOP_ID,
          p_dest_room_id: ROOM_B,
        }),
      );
    });

    const previewBox = screen.getByTestId("same-shop-transfer-preview");
    expect(previewBox).toHaveTextContent("Main Floor (Source)");
    expect(previewBox).toHaveTextContent("100 → 85");
    expect(previewBox).toHaveTextContent("Store B (Destination)");
    expect(previewBox).toHaveTextContent("20 → 35");
    expect(previewBox).toHaveTextContent("120 units (unchanged)");

    // Non-blocking warning is displayed AND Confirm Transfer remains enabled
    const warning = screen.getByTestId("transfer-dest-sku-warning");
    expect(warning).toHaveTextContent("FLT-TOY-90915");
    expect(warning).toHaveTextContent("Toyota Oil Filter (Store B Legacy)");

    const confirmBtn = screen.getByRole("button", {
      name: /confirm transfer/i,
    });
    expect(confirmBtn).not.toBeDisabled();
  });

  it("submits exact hours and minutes from TransferModal (both default now and edited datetime-local)", async () => {
    const srcProduct = makeProduct({
      id: PROD_ID,
      name: "Brake Disc Rotor",
      sku: "BRK-DSC-100",
      room_id: ROOM_A,
      quantity: 40,
    });

    mockRpc.mockImplementation(async (fnName: string) => {
      if (fnName === "preview_stock_transfer") {
        return {
          data: {
            available: 30,
            dest_available: 10,
            same_shop: true,
            same_location: false,
            dest_product_exists: true,
            dest_variant_exists: true,
            dest_structure_conflict: false,
            dest_room_sku_exists: false,
            dest_room_sku_product_name: null,
          },
          error: null,
        };
      }
      if (fnName === "transfer_stock") {
        return { data: PROD_ID, error: null };
      }
      return { data: null, error: null };
    });

    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(["products", SHOP_ID], [srcProduct]);
    qc.setQueryData(["rooms", SHOP_ID], ROOMS);
    qc.setQueryData(["variants", "shop", SHOP_ID], []);
    qc.setQueryData(
      ["inventory-levels", SHOP_ID],
      [
        {
          product_id: PROD_ID,
          variant_id: null,
          room_id: ROOM_A,
          quantity: 30,
        },
        {
          product_id: PROD_ID,
          variant_id: null,
          room_id: ROOM_B,
          quantity: 10,
        },
      ],
    );

    const onClose = vi.fn();
    render(
      <QueryClientProvider client={qc}>
        <TransferModal
          product={{
            id: PROD_ID,
            name: srcProduct.name,
            sku: srcProduct.sku,
            room_id: ROOM_A,
          }}
          onClose={onClose}
        />
      </QueryClientProvider>,
    );

    const dateTimeInput = screen.getByLabelText(
      "Date & Time",
    ) as HTMLInputElement;
    expect(dateTimeInput.type).toBe("datetime-local");
    expect(dateTimeInput.value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);

    // Edit to an explicit local date, hour, and minute
    fireEvent.change(dateTimeInput, {
      target: { value: "2026-12-04T09:35" },
    });

    const confirmBtn = screen.getByRole("button", {
      name: /confirm transfer/i,
    });
    await waitFor(() => expect(confirmBtn).not.toBeDisabled());
    fireEvent.click(confirmBtn);

    const expectedIso = new Date(2026, 11, 4, 9, 35, 0, 0).toISOString();
    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith(
        "transfer_stock",
        expect.objectContaining({
          p_source_product_id: PROD_ID,
          p_from_room_id: ROOM_A,
          p_dest_room_id: ROOM_B,
          p_quantity: 1,
          p_transfer_date: expectedIso,
        }),
      );
    });
  });
});

describe("Transfer button follows the member's stock permission", () => {
  const canTransfer = (state: Record<string, unknown>) => {
    useAuthStore.setState({
      shopId: SHOP_ID,
      permissionsShopId: SHOP_ID,
      ...state,
    } as never);
    return renderHook(() => useCan("adjust_stock")).result.current;
  };

  it("owner and normal staff can; staff without the switch and view-only staff cannot", () => {
    expect(canTransfer({ role: "owner", permissions: null })).toBe(true);
    expect(canTransfer({ role: "staff", permissions: {} })).toBe(true);
    expect(
      canTransfer({ role: "staff", permissions: { adjust_stock: false } }),
    ).toBe(false);
    expect(
      canTransfer({
        role: "staff",
        permissions: { adjust_stock: true, read_only: true },
      }),
    ).toBe(false);
  });
});

describe("Transfer dialog: sending stock to the owner's other shop", () => {
  const SHOP_B = "bbbb9999-9999-4999-8999-999999999999";
  const ROOM_X = "33333333-3333-4333-8333-333333333333";

  it("an owner of both shops can pick the other shop and the Confirm Transfer button is enabled", async () => {
    activeMemDb = createMemDb();
    __setDbForTests(activeMemDb as never);
    vi.clearAllMocks();
    localStorage.clear();
    useAuthStore.setState({
      user: { id: USER_ID },
      shopId: SHOP_ID,
      role: "owner",
      shops: [
        {
          id: SHOP_ID,
          name: "Main Shop",
          address: null,
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
        {
          id: SHOP_B,
          name: "Branch Shop",
          address: null,
          created_at: "2026-01-01T00:00:00Z",
          role: "owner",
        },
      ],
    } as never);
    mockRpc.mockImplementation(async (fnName: string) => {
      if (fnName === "preview_stock_transfer") {
        return {
          data: {
            available: 100,
            dest_available: 0,
            same_shop: false,
            same_location: false,
            dest_product_exists: false,
            dest_variant_exists: false,
            dest_structure_conflict: false,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    });
    const srcProduct = makeProduct({
      id: PROD_ID,
      name: "Toyota Oil Filter",
      sku: "FLT-1",
      room_id: ROOM_A,
      quantity: 100,
    });
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    qc.setQueryData(["products", SHOP_ID], [srcProduct]);
    qc.setQueryData(["rooms", SHOP_ID], ROOMS);
    qc.setQueryData(
      ["rooms", SHOP_B],
      [
        {
          id: ROOM_X,
          shop_id: SHOP_B,
          name: "Branch Floor",
          created_at: "2026-01-01T00:00:00Z",
        },
      ],
    );
    qc.setQueryData(["variants", "shop", SHOP_ID], []);
    qc.setQueryData(
      ["inventory-levels", SHOP_ID],
      [
        {
          product_id: PROD_ID,
          variant_id: null,
          room_id: ROOM_A,
          quantity: 100,
        },
      ],
    );

    render(
      <QueryClientProvider client={qc}>
        <TransferModal
          product={{
            id: PROD_ID,
            name: srcProduct.name,
            sku: srcProduct.sku,
            room_id: ROOM_A,
          }}
          onClose={vi.fn()}
        />
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByText("Main Shop (This Shop)"));
    fireEvent.click(await screen.findByText("Branch Shop"));
    fireEvent.change(screen.getByRole("spinbutton"), {
      target: { value: "5" },
    });

    const confirm = await screen.findByRole("button", {
      name: /confirm transfer/i,
    });
    await waitFor(() => expect(confirm).not.toBeDisabled());
  });
});
