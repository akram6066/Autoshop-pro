/**
 * Restocking an existing product while also updating its price: the price
 * update's RESULT must be checked. The stock is added either way, a refused or
 * failed price change is reported (not claimed as done) and a failed price
 * never turns an applied restock into a "failed restock".
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { settlePriceUpdate } from "@/lib/products/priceUpdateOutcome";

describe("settlePriceUpdate", () => {
  it("success and offline-queued updates are ok", async () => {
    expect(
      await settlePriceUpdate(async () => ({ status: "success" })),
    ).toEqual({ ok: true });
    expect(
      await settlePriceUpdate(async () => ({ status: "offline" })),
    ).toEqual({ ok: true });
  });

  it("a resolved status:error is a failure carrying the readable message", async () => {
    const out = await settlePriceUpdate(async () => ({
      status: "error",
      error: Object.assign(new Error("Only owners can change prices"), {
        code: "42501",
      }),
    }));
    expect(out.ok).toBe(false);
    expect(out).toMatchObject({ message: expect.any(String) });
    expect((out as { message: string }).message.length).toBeGreaterThan(0);
  });

  it("a thrown error is a failure too, never an unhandled rejection", async () => {
    const out = await settlePriceUpdate(async () => {
      throw new Error("network exploded");
    });
    expect(out.ok).toBe(false);
  });
});

// ─── The real page ────────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => ({
  restock: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  push: vi.fn(),
  canPrice: true,
}));

const SHOP = "11111111-1111-4111-8111-111111111111";
const ROOM = "22222222-2222-4222-8222-222222222222";
const existing = {
  id: "33333333-3333-4333-8333-333333333333",
  shop_id: SHOP,
  room_id: ROOM,
  name: "Tyre",
  sku: "TYR-1",
  category: "Tire",
  quantity: 4,
  min_stock: 1,
  price: 1000,
  size: "205",
  is_archived: false,
  updated_at: "",
};

vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: mocks.push, back: vi.fn() }),
}));
vi.mock("@/hooks/useMounted", () => ({ useMounted: () => true }));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ shopId: SHOP }),
  selectShopId: (s: { shopId: string }) => s.shopId,
  selectPurchasingEnabled: () => true,
}));
vi.mock("@/hooks/usePurchasing", () => ({
  useRecordReceivedPurchase: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useOnlineStatus", () => ({
  useOnlineStatus: () => ({ isOnline: true }),
}));
vi.mock("@/hooks/useCanSetPrices", () => ({
  useCanSetPrices: () => mocks.canPrice,
}));
vi.mock("@/hooks/useProducts", () => ({
  useCreateProduct: () => ({ mutateAsync: mocks.create, isPending: false }),
  useRestockProduct: () => ({ mutateAsync: mocks.restock }),
  useUpdateProduct: () => ({ mutateAsync: mocks.update }),
  useProducts: () => ({ data: [existing] }),
}));
vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: [{ id: "c", name: "Tire" }] }),
  useCreateCategory: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useRooms", () => ({
  useRooms: () => ({
    data: [{ id: ROOM, name: "Main", shop_id: SHOP, created_at: "" }],
  }),
  useCreateRoom: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/useShopLimits", () => ({
  useShopLimits: () => ({ limits: null, limitsLoading: false }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ eq: () => Promise.resolve({ count: 0 }) }),
      }),
    }),
  }),
}));
vi.mock("@/app/(shop)/inventory/new/_components/ProductLimitBanner", () => ({
  ProductLimitBanner: () => null,
}));
vi.mock("@/app/(shop)/inventory/new/_components/VariantTable", () => ({
  VariantTable: () => null,
}));
vi.mock("@/app/(shop)/inventory/new/_components/ProductSuccessModal", () => ({
  ProductSuccessModal: () => null,
}));
vi.mock("@/components/shop/CustomerDisplayModal", () => ({
  CustomerDisplayModal: () => null,
}));
vi.mock("@/app/(shop)/inventory/new/_components/SimpleProductFields", () => ({
  SimpleProductFields: (p: {
    onSizeChange: (v: string) => void;
    onQuantityChange: (v: number) => void;
    onPriceChange: (v: number) => void;
  }) => (
    <div>
      <button
        type="button"
        onClick={() => {
          p.onSizeChange("205");
          p.onQuantityChange(6);
          p.onPriceChange(1200);
        }}
      >
        fill
      </button>
    </div>
  ),
}));
vi.mock("@/app/(shop)/inventory/new/_components/DuplicateProductModal", () => ({
  DuplicateProductModal: (p: {
    isOpen: boolean;
    onConfirmRestock?: (o: { updatePrice: boolean }) => Promise<void>;
  }) =>
    p.isOpen ? (
      <button
        type="button"
        onClick={() => void p.onConfirmRestock?.({ updatePrice: true })}
      >
        confirm restock
      </button>
    ) : null,
}));
vi.mock("@/app/(shop)/inventory/new/_components/ImportSheet", () => ({
  ImportSheet: (p: {
    onImport: (
      rows: unknown[],
      o: { mode: string; updatePrice: boolean },
    ) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        p.onImport(
          [
            {
              _key: "1",
              name: "Tyre",
              size: "205",
              sku: "TYR-1",
              category: "Tire",
              location: "",
              room_id: ROOM,
              quantity: 6,
              min_stock: 1,
              price: 1200,
              existing,
            },
          ],
          { mode: "restock", updatePrice: true },
        )
      }
    >
      run import
    </button>
  ),
}));

import NewProductPage from "@/app/(shop)/inventory/new/page";

const REFUSED = {
  status: "error",
  error: Object.assign(new Error("Only owners can change prices"), {
    code: "42501",
  }),
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ json: async () => ({ error: "none" }) })),
  );
  mocks.canPrice = true;
  mocks.restock.mockResolvedValue({ status: "success", data: {} });
  mocks.update.mockResolvedValue({ status: "success", data: {} });
});

async function openSingleRestock() {
  const { container } = render(<NewProductPage />);
  fireEvent.change(
    container.querySelector('input[placeholder^="e.g. Michelin"]')!,
    { target: { value: "Tyre" } },
  );
  fireEvent.click(screen.getByText("fill"));
  fireEvent.submit(container.querySelector("form")!);
  fireEvent.click(await screen.findByText("confirm restock"));
}

describe("single duplicate restock + price update", () => {
  it("price applied: restock, update, plain success", async () => {
    await openSingleRestock();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledTimes(1));
    expect(mocks.restock).toHaveBeenCalledTimes(1);
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ changes: { price: 1200 } }),
    );
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });

  it("price refused: the stock is added, the user is told the price was NOT updated, no success claimed", async () => {
    mocks.update.mockResolvedValue(REFUSED);
    await openSingleRestock();
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1));
    expect(mocks.toast.warning.mock.calls[0][0]).toMatch(/restocked/i);
    expect(mocks.toast.warning.mock.calls[0][0]).toMatch(
      /price was NOT updated/i,
    );
    expect(mocks.toast.success).not.toHaveBeenCalled();
    expect(mocks.toast.error).not.toHaveBeenCalled();
  });

  it("price update throwing is handled the same way", async () => {
    mocks.update.mockRejectedValue(new Error("boom"));
    await openSingleRestock();
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1));
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("a staff member (no price rights) never calls the price update", async () => {
    mocks.canPrice = false;
    await openSingleRestock();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledTimes(1));
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it("a failed restock stops before any price update", async () => {
    mocks.restock.mockResolvedValue({
      status: "error",
      error: new Error("nope"),
    });
    await openSingleRestock();
    await waitFor(() => expect(mocks.toast.error).toHaveBeenCalledTimes(1));
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("spreadsheet restock + price update", () => {
  async function runImport() {
    render(<NewProductPage />);
    fireEvent.click(
      screen.getByRole("button", { name: /import/i, hidden: true }),
    );
    fireEvent.click(await screen.findByText("run import"));
  }

  it("price refused: the row still counts as restocked, the failure is reported", async () => {
    mocks.update.mockResolvedValue(REFUSED);
    await runImport();
    await waitFor(() => expect(mocks.toast.warning).toHaveBeenCalledTimes(1));
    const msg = mocks.toast.warning.mock.calls[0][0] as string;
    expect(msg).toMatch(/1 of 1 existing product restocked/);
    expect(msg).toMatch(/1 price update failed/);
    expect(mocks.toast.error).not.toHaveBeenCalled();
    expect(mocks.toast.success).not.toHaveBeenCalled();
  });

  it("price applied: plain success", async () => {
    await runImport();
    await waitFor(() => expect(mocks.toast.success).toHaveBeenCalledTimes(1));
    expect(mocks.toast.warning).not.toHaveBeenCalled();
  });
});
