import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryDexie } from "./helpers/memoryDexie";
import { __setDbForTests } from "@/lib/db/instance";
import { filterLocalSalesBySearch } from "@/lib/sales/salesSearch";
import SalesPage from "@/app/(shop)/sales/page";
import { SaleDetailModal } from "@/app/(shop)/sales/_components/SaleDetailModal";
import type { AutoShopDatabase } from "@/lib/db/schema";
import type { Sale } from "@/types/app";

const mockRpc = vi.fn();
const mockFrom = vi.fn();

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    rpc: mockRpc,
    from: mockFrom,
  }),
}));

vi.mock("@/stores/authStore", () => {
  const state = {
    shopId: "shop-1",
    shop: {
      id: "shop-1",
      name: "Nairobi Auto Spares",
      address: "Kirinyaga Rd",
      created_at: "2026-01-01T00:00:00Z",
      plan: "pro",
    },
    profile: {
      id: "user-1",
      shop_id: "shop-1",
      full_name: "Jane Doe",
      role: "owner",
      created_at: "2026-01-01T00:00:00Z",
    },
    role: "owner",
  };
  const hook = (selector: (s: typeof state) => unknown) => selector(state);
  hook.getState = () => state;
  return {
    useAuthStore: hook,
    selectShopId: (s: typeof state) => s.shopId,
    selectIsOwner: (s: typeof state) => s.role === "owner",
    selectCan: () => (s: typeof state) => s.role === "owner",
  };
});

const mockVoidSale = vi.fn();

vi.mock("@/hooks/useSales", () => ({
  useVoidSale: () => ({
    mutateAsync: mockVoidSale,
    isPending: false,
  }),
}));

// Bypass debounce timer in UI test so assertions run immediately without fake-timer QueryClient stalls.
vi.mock("@/hooks/useDebounce", () => ({
  useDebounce: <T,>(value: T) => value,
}));

function makeQueryWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
  };
}

const LOCAL_SALES: Sale[] = [
  {
    id: "11111111-1111-4111-8111-111111111111",
    shop_id: "shop-1",
    user_id: "user-1",
    total_amount: 1200,
    payment_method: "cash",
    customer_id: null,
    amount_paid: 1200,
    delivery_address: null,
    synced: false,
    created_at: "2026-11-10T10:00:00Z",
    invoice_number: "INV-2026-0042",
  },
  {
    id: "22222222-2222-4222-8222-222222222222",
    shop_id: "shop-1",
    user_id: "user-1",
    total_amount: 8500,
    payment_method: "mpesa",
    customer_id: null,
    amount_paid: 8500,
    delivery_address: null,
    synced: false,
    created_at: "2026-11-11T10:00:00Z",
    invoice_number: "INV-2026-0043",
  },
  {
    id: "abcdef12-3456-4789-8abc-123456789012",
    shop_id: "shop-1",
    user_id: "user-1",
    total_amount: 500,
    payment_method: "cash",
    customer_id: null,
    amount_paid: 500,
    delivery_address: null,
    synced: false,
    created_at: "2026-11-12T10:00:00Z",
  },
  {
    id: "14999999-4444-4444-8444-444444444444",
    shop_id: "shop-1",
    user_id: "user-1",
    total_amount: 300,
    payment_method: "cash",
    customer_id: null,
    amount_paid: 300,
    delivery_address: null,
    synced: false,
    created_at: "2026-11-09T10:00:00Z",
    invoice_number: "INV-2026-0041",
  },
];

describe("Sales history search", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const memDb = createMemoryDexie();
    __setDbForTests(memDb as unknown as AutoShopDatabase);
  });

  afterEach(() => {
    __setDbForTests(null);
  });

  it("filterLocalSalesBySearch matches invoice #, #XXXXXXXX, product SKU/size, and variant SKU/size", async () => {
    const memDb = createMemoryDexie();
    __setDbForTests(memDb as unknown as AutoShopDatabase);

    await memDb.products.bulkPut([
      {
        id: "prod-filter",
        shop_id: "shop-1",
        room_id: "room-1",
        name: "Oil Filter",
        sku: "FLT-100",
        category: "Filters",
        quantity: 10,
        min_stock: 2,
        price: 1200,
        size: "14",
        updated_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "prod-tyre",
        shop_id: "shop-1",
        room_id: "room-1",
        name: "Road Tyre",
        sku: "TYR-BASE",
        category: "Tyres",
        quantity: 10,
        min_stock: 2,
        price: 8500,
        size: null,
        updated_at: "2026-11-01T00:00:00Z",
      },
    ]);

    await memDb.product_variants.bulkPut([
      {
        id: "var-205",
        product_id: "prod-tyre",
        size: "205/55R16",
        sku: "TYR-205-XL",
        price: 8500,
        quantity: 5,
        min_stock: 1,
        created_at: "2026-11-01T00:00:00Z",
      },
      {
        id: "var-175",
        product_id: "prod-tyre",
        size: "175/65R14",
        sku: "TYR-175-S",
        price: 500,
        quantity: 5,
        min_stock: 1,
        created_at: "2026-11-01T00:00:00Z",
      },
    ]);

    await memDb.sale_items.bulkPut([
      {
        id: "si-1",
        sale_id: LOCAL_SALES[0].id,
        product_id: "prod-filter",
        variant_id: null,
        quantity: 1,
        unit_price: 1200,
        original_price: null,
        override_reason: null,
      },
      {
        id: "si-2",
        sale_id: LOCAL_SALES[1].id,
        product_id: "prod-tyre",
        variant_id: "var-205",
        quantity: 1,
        unit_price: 8500,
        original_price: null,
        override_reason: null,
      },
      {
        id: "si-3",
        sale_id: LOCAL_SALES[2].id,
        product_id: "prod-tyre",
        variant_id: "var-175",
        quantity: 1,
        unit_price: 500,
        original_price: null,
        override_reason: null,
      },
      {
        id: "si-4",
        sale_id: LOCAL_SALES[3].id,
        product_id: "prod-tyre",
        variant_id: null,
        quantity: 1,
        unit_price: 300,
        original_price: null,
        override_reason: null,
      },
    ]);

    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "inv-2026-0042")).map(
        (s) => s.id,
      ),
    ).toEqual([LOCAL_SALES[0].id]);

    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "#abcdef12")).map(
        (s) => s.id,
      ),
    ).toEqual([LOCAL_SALES[2].id]);

    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "flt-100")).map((s) => s.id),
    ).toEqual([LOCAL_SALES[0].id]);

    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "tyr-205-xl")).map(
        (s) => s.id,
      ),
    ).toEqual([LOCAL_SALES[1].id]);

    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "205/55r16")).map(
        (s) => s.id,
      ),
    ).toEqual([LOCAL_SALES[1].id]);

    // Size "14" must match prod-filter (size 14) and var-175 (175/65R14),
    // and NOT falsely match LOCAL_SALES[3] whose UUID starts with "14".
    expect(
      (await filterLocalSalesBySearch(LOCAL_SALES, "14")).map((s) => s.id),
    ).toEqual([LOCAL_SALES[0].id, LOCAL_SALES[2].id]);
  });

  it("SalesPage passes p_search to get_sales_with_staff and allows clearing empty search filters", async () => {
    mockRpc.mockImplementation(
      async (_fn: string, args: { p_search?: string }) => {
        if (args.p_search === "NONE") {
          return { data: [], error: null };
        }
        return {
          data: [
            {
              id: "11111111-1111-4111-8111-111111111111",
              total_amount: 1200,
              payment_method: "cash",
              created_at: "2026-11-13T09:00:00Z",
              staff_name: "Jane Doe",
              total_count: 1,
              status: "completed",
              amount_paid: 1200,
              delivery_address: null,
              invoice_number: "INV-2026-0042",
            },
          ],
          error: null,
        };
      },
    );

    const Wrapper = makeQueryWrapper();
    render(
      <Wrapper>
        <SalesPage />
      </Wrapper>,
    );

    const searchInput = await screen.findByPlaceholderText(
      /Search by invoice #, SKU, or size/i,
    );

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith("get_sales_with_staff", {
        p_shop_id: "shop-1",
        p_offset: 0,
        p_limit: 25,
      });
    });

    fireEvent.change(searchInput, { target: { value: "205/55R16" } });

    await waitFor(() => {
      expect(mockRpc).toHaveBeenCalledWith("get_sales_with_staff", {
        p_shop_id: "shop-1",
        p_offset: 0,
        p_limit: 25,
        p_search: "205/55R16",
      });
    });

    fireEvent.change(searchInput, { target: { value: "NONE" } });

    expect(await screen.findByText("No matching sales")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Clear filters/i }));

    await waitFor(() => {
      expect((searchInput as HTMLInputElement).value).toBe("");
    });
  });

  it("SaleDetailModal displays variant SKU and size for sold items", async () => {
    mockFrom.mockReturnValue({
      select: () => ({
        eq: async () => ({
          data: [
            {
              id: "item-1",
              quantity: 2,
              unit_price: 8500,
              original_price: null,
              override_reason: null,
              products: { name: "Road Tyre", sku: "TYR-BASE", size: null },
              product_variants: { size: "205/55R16", sku: "TYR-205-XL" },
            },
          ],
          error: null,
        }),
      }),
    });

    const Wrapper = makeQueryWrapper();
    render(
      <Wrapper>
        <SaleDetailModal
          sale={{
            id: "22222222-2222-4222-8222-222222222222",
            total_amount: 17000,
            payment_method: "mpesa",
            created_at: "2026-11-13T09:00:00Z",
            staff_name: "Jane Doe",
            status: "completed",
            amount_paid: 17000,
            delivery_address: null,
            invoice_number: "INV-2026-0043",
          }}
          shopId="shop-1"
          canVoid={true}
          onClose={vi.fn()}
          onVoided={vi.fn()}
        />
      </Wrapper>,
    );

    expect(
      await screen.findByText(/TYR-205-XL · Size: 205\/55R16/),
    ).toBeInTheDocument();
  });
});

describe("SaleDetailModal void_sale error handling", () => {
  const FRIENDLY_MISMATCH =
    "This sale has an item whose variant doesn't match its product, so it can't be voided. Please contact support.";

  beforeEach(() => {
    vi.clearAllMocks();
    mockVoidSale.mockReset();
    __setDbForTests(createMemoryDexie() as unknown as AutoShopDatabase);
    vi.spyOn(console, "error").mockImplementation(() => {});
    mockFrom.mockReturnValue({
      select: () => ({ eq: async () => ({ data: [], error: null }) }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function voidWithError(error: unknown) {
    mockVoidSale.mockRejectedValueOnce(error);
    const Wrapper = makeQueryWrapper();
    render(
      <Wrapper>
        <SaleDetailModal
          sale={{
            id: "22222222-2222-4222-8222-222222222222",
            total_amount: 17000,
            payment_method: "mpesa",
            created_at: "2026-11-13T09:00:00Z",
            staff_name: "Jane Doe",
            status: "completed",
            amount_paid: 17000,
            delivery_address: null,
            invoice_number: "INV-2026-0043",
          }}
          shopId="shop-1"
          canVoid={true}
          onClose={vi.fn()}
          onVoided={vi.fn()}
        />
      </Wrapper>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Void sale" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, void sale" }));
    await waitFor(() => expect(mockVoidSale).toHaveBeenCalledTimes(1));
  }

  it("shows the friendly message for SQLSTATE 23503 'does not belong to product'", async () => {
    await voidWithError({
      code: "23503",
      message:
        "Sale item variant bbbbbbbb-1111-0000-0000-000000000001 does not belong to product aaaaaaaa-0000-0000-0000-000000000001",
    });

    expect(await screen.findByText(FRIENDLY_MISMATCH)).toBeInTheDocument();
    // raw message / UUIDs must not leak to the user
    expect(screen.queryByText(/bbbbbbbb-1111/)).not.toBeInTheDocument();
    expect(
      screen.queryByText(/does not belong to product/),
    ).not.toBeInTheDocument();
  });

  it("keeps existing handling for an unrelated 23503 foreign-key error", async () => {
    await voidWithError({
      code: "23503",
      message:
        'insert or update on table "stock_movements" violates foreign key constraint "stock_movements_product_id_fkey"',
    });

    expect(
      await screen.findByText(
        "Cannot remove this item because it is referenced in past sales or activity history.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(FRIENDLY_MISMATCH)).not.toBeInTheDocument();
  });

  it("requires the 23503 code: same message with another code is not rewritten", async () => {
    const message =
      "Sale item variant bbbbbbbb-1111-0000-0000-000000000001 does not belong to product aaaaaaaa-0000-0000-0000-000000000001";
    await voidWithError({ code: "P0001", message });

    // existing friendlyError behaviour: unmatched short messages pass through
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText(FRIENDLY_MISMATCH)).not.toBeInTheDocument();
  });

  it("keeps existing handling for other void errors (owner-only rejection)", async () => {
    await voidWithError({
      code: "42501",
      message: "Only shop owners can void sales",
    });

    // friendlyError matches on message text only; this short message passes through unchanged
    expect(
      await screen.findByText("Only shop owners can void sales"),
    ).toBeInTheDocument();
    expect(screen.queryByText(FRIENDLY_MISMATCH)).not.toBeInTheDocument();
  });
});
