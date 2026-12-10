/** A staff member without "stock adjustments" is refused before anything is sent, queued or changed locally. */
const rpc = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ rpc, from: vi.fn(), auth: {} }),
}));

import React from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useRecordInventoryMovement } from "@/hooks/useInventoryMovements";
import { useAuthStore } from "@/stores/authStore";

const SHOP = "10000000-0000-4000-8000-000000000001";
const wrapper = ({ children }: { children: React.ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>
    {children}
  </QueryClientProvider>
);
const run = async (movement_type: string) => {
  const { result } = renderHook(() => useRecordInventoryMovement(), {
    wrapper,
  });
  let out: unknown;
  await act(async () => {
    out = await result.current.mutateAsync({
      shop_id: SHOP,
      product_id: "p1",
      movement_type,
      quantity: 1,
    } as never);
  });
  return out as { status: string; error?: { message?: string } };
};

beforeEach(() => {
  rpc
    .mockReset()
    .mockResolvedValue({ error: { message: "stop here", code: "XX000" } });
  useAuthStore.getState().reset();
  useAuthStore.setState({
    role: "staff",
    shopId: SHOP,
    shops: [{ id: SHOP, role: "staff" } as never],
  });
});

describe("adjust_stock guard", () => {
  it.each(["ADJUSTMENT_IN", "ADJUSTMENT_OUT", "DAMAGE", "LOSS", "FOUND"])(
    "%s is refused without the permission, nothing sent",
    async (t) => {
      useAuthStore.getState().setPermissions(SHOP, { adjust_stock: false });
      const r = await run(t);
      expect(r.status).toBe("error");
      expect(r.error?.message).toMatch(/permission to adjust stock/);
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it("receiving stock is still allowed", async () => {
    useAuthStore.getState().setPermissions(SHOP, { adjust_stock: false });
    await run("RESTOCK");
    expect(rpc).toHaveBeenCalled();
  });

  it("staff keep adjustments by default, and owners always have them", async () => {
    await run("LOSS");
    expect(rpc).toHaveBeenCalledTimes(1);
    useAuthStore.setState({
      role: "owner",
      shops: [{ id: SHOP, role: "owner" } as never],
    });
    useAuthStore.getState().setPermissions(SHOP, { adjust_stock: false });
    await run("LOSS");
    expect(rpc).toHaveBeenCalledTimes(2);
  });
});
