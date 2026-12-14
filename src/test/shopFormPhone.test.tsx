import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  waitFor,
  act,
} from "@testing-library/react";
import { ShopForm } from "@/app/(shop)/settings/_components/ShopForm";
import { useAuthStore } from "@/stores/authStore";
import type { ShopWithRole } from "@/types/app";

const rpcMock = vi.fn();
const seedShopMock = vi.fn().mockResolvedValue(undefined);

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    rpc: rpcMock,
  }),
}));

vi.mock("@/lib/db/instance", () => ({
  seedShop: (...args: unknown[]) => seedShopMock(...args),
}));

vi.mock("@/hooks/useMounted", () => ({
  useMounted: () => true,
}));

const SHOP_1: ShopWithRole = {
  id: "shop-1",
  name: "Nairobi Auto Spares",
  address: "Kirinyaga Rd",
  phone: "+254 799 964 428",
  created_at: "2026-01-01T00:00:00Z",
  plan: "pro",
  role: "owner",
};

const SHOP_2: ShopWithRole = {
  id: "shop-2",
  name: "Mombasa Branch",
  address: "Moi Ave",
  phone: null,
  created_at: "2026-02-01T00:00:00Z",
  plan: "pro",
  role: "owner",
};

describe("ShopForm phone sync & save", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.getState().reset();
  });

  it("populates fields once shop arrives after initial null render and updates when switching shops", () => {
    render(<ShopForm />);

    const phoneInput = screen.getByPlaceholderText(
      "Optional, e.g. +254 799 964 428",
    ) as HTMLInputElement;
    expect(phoneInput.value).toBe("");

    // Simulate hydration / fetch completing after mount
    act(() => {
      useAuthStore.setState({
        shop: SHOP_1,
        shopId: SHOP_1.id,
        shops: [SHOP_1, SHOP_2],
      });
    });

    expect(phoneInput.value).toBe("+254 799 964 428");

    // Simulate switching active shop
    act(() => {
      useAuthStore.setState({
        shop: SHOP_2,
        shopId: SHOP_2.id,
      });
    });

    expect(phoneInput.value).toBe("");
  });

  it("saves updated phone via update_shop_details and updates authStore shop, shops, and IndexedDB", async () => {
    useAuthStore.setState({
      shop: SHOP_2,
      shopId: SHOP_2.id,
      shops: [SHOP_1, SHOP_2],
    });

    const returnedShop = {
      ...SHOP_2,
      phone: "0712 345 678",
    };
    rpcMock.mockResolvedValueOnce({ data: returnedShop, error: null });

    render(<ShopForm />);

    const phoneInput = screen.getByPlaceholderText(
      "Optional, e.g. +254 799 964 428",
    ) as HTMLInputElement;
    fireEvent.change(phoneInput, { target: { value: "0712 345 678" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(rpcMock).toHaveBeenCalledWith("update_shop_details", {
        p_shop_id: "shop-2",
        p_name: "Mombasa Branch",
        p_address: "Moi Ave",
        p_phone: "0712 345 678",
      });
    });

    await waitFor(() => {
      expect(screen.getByText("Saved!")).toBeInTheDocument();
    });

    expect(useAuthStore.getState().shop?.phone).toBe("0712 345 678");
    expect(
      useAuthStore.getState().shops.find((s) => s.id === "shop-2")?.phone,
    ).toBe("0712 345 678");
    expect(seedShopMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: "shop-2", phone: "0712 345 678" }),
    );
  });
});
