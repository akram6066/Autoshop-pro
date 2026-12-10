/**
 * useCreateProduct / useUpdateProduct: staff never send or queue a price.
 * Online and offline (queued) payloads, the local Dexie row and the owner /
 * platform-admin paths. The database rule: tests/db/manageProductPriceGate.db.test.ts.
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

const put = vi.fn();
const update = vi.fn();
vi.mock("@/lib/db/instance", () => ({
  getDb: () => ({
    products: {
      put: (...a: unknown[]) => put(...a),
      update: (...a: unknown[]) => update(...a),
      delete: vi.fn(async () => undefined),
      where: () => ({ equals: () => ({ modify: vi.fn(async () => 0) }) }),
    },
  }),
}));

import { useCreateProduct, useUpdateProduct } from "@/hooks/useProducts";
import { useAuthStore } from "@/stores/authStore";

const SHOP = "11111111-1111-4111-8111-111111111111";
const PID = "22222222-2222-4222-8222-222222222222";
const OK = { data: PID, error: null };

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function actAs(role: "owner" | "staff", isAdmin = false) {
  useAuthStore.setState({
    role,
    shopId: SHOP,
    shops: [
      {
        id: SHOP,
        name: "S",
        address: null,
        created_at: "",
        plan: "free",
        role,
      },
    ],
    profile: { id: "u", is_admin: isAdmin } as never,
  });
}

const data = {
  room_id: "r1",
  name: "Tyre",
  sku: "T-1",
  category: "tires",
  quantity: 3,
  min_stock: 2,
  price: 1500,
  size: "205/55R16",
} as never;

const sentProduct = () =>
  rpc.mock.calls[0][1].p_product as Record<string, unknown>;
const queuedProduct = () =>
  enqueue.mock.calls[0][2].product as Record<string, unknown>;

beforeEach(() => {
  rpc.mockReset();
  enqueue.mockReset();
  enqueue.mockResolvedValue("q");
  put.mockReset();
  update.mockReset();
});

describe("useCreateProduct", () => {
  it("staff: a price typed anywhere is sent as 0 (online) and stored locally at 0", async () => {
    actAs("staff");
    rpc.mockResolvedValue(OK);
    const { result } = renderHook(() => useCreateProduct(), { wrapper });
    let res;
    await act(async () => {
      res = await result.current.mutateAsync({ shopId: SHOP, data });
    });
    expect(res).toMatchObject({ status: "success" });
    expect(sentProduct()).toMatchObject({
      price: 0,
      name: "Tyre",
      quantity: 3,
    });
    expect(put.mock.calls[0][0]).toMatchObject({ price: 0 });
  });

  it("staff offline: the queued INSERT carries price 0, so replay can never be refused for a price", async () => {
    actAs("staff");
    rpc.mockRejectedValue(new Error("Failed to fetch"));
    const { result } = renderHook(() => useCreateProduct(), { wrapper });
    let res;
    await act(async () => {
      res = await result.current.mutateAsync({ shopId: SHOP, data });
    });
    expect(res).toMatchObject({ status: "offline", data: { price: 0 } });
    expect(enqueue).toHaveBeenCalledWith(
      SHOP,
      "MANAGE_PRODUCT",
      expect.objectContaining({ op: "INSERT" }),
    );
    expect(queuedProduct()).toMatchObject({ price: 0, quantity: 3 });
  });

  it("owner: price preserved online and in the queue", async () => {
    actAs("owner");
    rpc.mockRejectedValue(new Error("Failed to fetch"));
    const { result } = renderHook(() => useCreateProduct(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ shopId: SHOP, data });
    });
    expect(sentProduct()).toMatchObject({ price: 1500 });
    expect(queuedProduct()).toMatchObject({ price: 1500 });
  });

  it("platform admin acting as staff in a shop keeps the price", async () => {
    actAs("staff", true);
    rpc.mockResolvedValue(OK);
    const { result } = renderHook(() => useCreateProduct(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ shopId: SHOP, data });
    });
    expect(sentProduct()).toMatchObject({ price: 1500 });
  });

  it("a staff role in the TARGET shop wins over the active role (owner of A, staff of B)", async () => {
    const B = "99999999-9999-4999-8999-999999999999";
    useAuthStore.setState({
      role: "owner",
      shopId: SHOP,
      shops: [
        {
          id: SHOP,
          name: "A",
          address: null,
          created_at: "",
          plan: "free",
          role: "owner",
        },
        {
          id: B,
          name: "B",
          address: null,
          created_at: "",
          plan: "free",
          role: "staff",
        },
      ],
      profile: { id: "u", is_admin: false } as never,
    });
    rpc.mockResolvedValue(OK);
    const { result } = renderHook(() => useCreateProduct(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({ shopId: B, data });
    });
    expect(sentProduct()).toMatchObject({ price: 0 });
  });
});

describe("useUpdateProduct", () => {
  const changes = {
    name: "Renamed",
    min_stock: 4,
    price: 999,
    quantity: 3,
  } as never;

  it("staff: the price is not sent, not queued offline and not written locally; other edits are", async () => {
    actAs("staff");
    rpc.mockRejectedValue(new Error("Failed to fetch"));
    const { result } = renderHook(() => useUpdateProduct(), { wrapper });
    let res;
    await act(async () => {
      res = await result.current.mutateAsync({
        shopId: SHOP,
        productId: PID,
        changes,
      });
    });
    expect(res).toMatchObject({ status: "offline" });
    expect(sentProduct()).toMatchObject({ name: "Renamed", min_stock: 4 });
    expect(sentProduct()).not.toHaveProperty("price");
    expect(queuedProduct()).toMatchObject({ name: "Renamed", min_stock: 4 });
    expect(queuedProduct()).not.toHaveProperty("price");
    expect(update.mock.calls[0][1]).not.toHaveProperty("price");
  });

  it("owner: price preserved online, queued and locally", async () => {
    actAs("owner");
    rpc.mockRejectedValue(new Error("Failed to fetch"));
    const { result } = renderHook(() => useUpdateProduct(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync({
        shopId: SHOP,
        productId: PID,
        changes,
      });
    });
    expect(sentProduct()).toMatchObject({ price: 999 });
    expect(queuedProduct()).toMatchObject({ price: 999 });
    expect(update.mock.calls[0][1]).toMatchObject({ price: 999 });
  });
});
