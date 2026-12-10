/**
 * After a legacy CREATE_VARIANTS is replayed by the server at the product's
 * price, the browser must replace its local copy of those sizes with the
 * server's rows, even when no screen is currently showing the variants.
 */
import React from "react";
import { describe, expect, it, vi } from "vitest";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const state = vi.hoisted(() => ({
  serverPrice: 1000,
  fetches: 0,
  bulkPut: vi.fn(async (_rows: unknown[]) => undefined),
}));

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => {
      const b: Record<string, unknown> = {};
      for (const m of ["select", "order", "eq"]) b[m] = () => b;
      b.then = (res: (v: unknown) => unknown) => {
        state.fetches++;
        return res({
          data: [
            {
              id: "v1",
              product_id: "p1",
              size: "205",
              sku: null,
              price: state.serverPrice,
              quantity: 2,
              min_stock: 0,
              created_at: "",
            },
          ],
          error: null,
        });
      };
      return b;
    },
  }),
}));
vi.mock("@/lib/db/instance", () => ({
  getDb: () => ({
    product_variants: { bulkPut: state.bulkPut, toArray: async () => [] },
  }),
  getPendingDeductions: async () => new Map(),
  // useShopVariants now seeds the local copy through seedVariants (no pending work here)
  seedVariants: async (_shopId: string, rows: unknown[]) => {
    await state.bulkPut(rows);
    return rows;
  },
  getLocalInventoryLevels: async () => [],
  getLocalProducts: async () => [],
}));
vi.mock("@/hooks/useSyncQueue", () => ({
  useSyncQueue: () => ({
    pending: 0,
    failed: 0,
    firstError: null,
    failedItems: [],
    quarantined: [],
  }),
}));
vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => ({ isOnline: true }),
}));
vi.mock("@/components/shop/sync/useSyncBadgeActions", () => ({
  useSyncBadgeActions: () => ({ busyId: null }),
}));
vi.mock("@/components/shop/sync/FailedSyncPanel", () => ({
  DiscardConfirmModal: () => null,
  FailedSyncPanel: () => null,
}));
vi.mock("@/components/shop/sync/HeldOperations", () => ({
  HeldOperations: () => null,
}));
vi.mock("@/components/shop/sync/OtherShopQueues", () => ({
  OtherShopQueues: () => null,
}));
vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

import { SyncBadge } from "@/components/shop/SyncBadge";
import { useShopVariants } from "@/hooks/useVariants";

const SHOP = "11111111-1111-4111-8111-111111111111";

describe("variant prices after a reconciled sync", () => {
  it("re-reads the server's variants (and re-seeds the local copy) even when nothing is displaying them", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );

    // A screen loaded the variants earlier: the local copy has the OLD price.
    state.serverPrice = 999; // what the staff member queued offline
    const first = renderHook(() => useShopVariants(SHOP), { wrapper });
    await waitFor(() => expect(first.result.current.data?.[0].price).toBe(999));
    expect(state.bulkPut).toHaveBeenLastCalledWith([
      expect.objectContaining({ price: 999 }),
    ]);
    first.unmount(); // no screen shows variants any more
    render(<SyncBadge shopId={SHOP} />, { wrapper });

    // The server replayed the batch at the product's price.
    state.serverPrice = 1000;
    const before = state.fetches;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("autoshop_sync_reconciled", {
          detail: { shopId: SHOP },
        }),
      );
    });
    await waitFor(() => expect(state.fetches).toBeGreaterThan(before));
    await waitFor(() =>
      expect(state.bulkPut).toHaveBeenLastCalledWith([
        expect.objectContaining({ id: "v1", price: 1000 }),
      ]),
    );
  });

  it("a reconcile for another shop does not refetch this shop's variants", async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const first = renderHook(() => useShopVariants(SHOP), { wrapper });
    await waitFor(() => expect(first.result.current.data).toBeDefined());
    first.unmount();
    render(<SyncBadge shopId={SHOP} />, { wrapper });
    const before = state.fetches;
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("autoshop_sync_reconciled", {
          detail: { shopId: "99999999-9999-4999-8999-999999999999" },
        }),
      );
    });
    await new Promise((r) => setTimeout(r, 50));
    expect(state.fetches).toBe(before);
  });
});
