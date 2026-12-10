import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SaleDetailModal } from "@/app/(shop)/sales/_components/SaleDetailModal";

// Self-contained: only mocks the network/state boundaries the modal touches.
// The real SaleDetailModal and the real friendlyError() run unmocked.

const mockFrom = vi.fn();
const mockVoidSale = vi.fn();

vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ from: mockFrom, rpc: vi.fn() }),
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
    role: "owner",
  };
  const hook = (selector: (s: typeof state) => unknown) => selector(state);
  hook.getState = () => state;
  return {
    useAuthStore: hook,
    selectShopId: (s: typeof state) => s.shopId,
    selectIsOwner: (s: typeof state) => s.role === "owner",
  };
});

vi.mock("@/hooks/useSales", () => ({
  useVoidSale: () => ({ mutateAsync: mockVoidSale, isPending: false }),
}));

const FRIENDLY_MISMATCH =
  "This sale has an item whose variant doesn't match its product, so it can't be voided. Please contact support.";

const MISMATCH_MESSAGE =
  "Sale item variant bbbbbbbb-1111-0000-0000-000000000001 does not belong to product aaaaaaaa-0000-0000-0000-000000000001";

describe("SaleDetailModal void_sale error handling", () => {
  beforeEach(() => {
    mockFrom.mockReset();
    mockVoidSale.mockReset();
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
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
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
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Void sale" }));
    fireEvent.click(screen.getByRole("button", { name: "Yes, void sale" }));
    await waitFor(() => expect(mockVoidSale).toHaveBeenCalledTimes(1));
  }

  it("shows the friendly message for SQLSTATE 23503 'does not belong to product'", async () => {
    await voidWithError({ code: "23503", message: MISMATCH_MESSAGE });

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
    await voidWithError({ code: "P0001", message: MISMATCH_MESSAGE });

    // existing friendlyError behaviour: unmatched short messages pass through
    expect(await screen.findByText(MISMATCH_MESSAGE)).toBeInTheDocument();
    expect(screen.queryByText(FRIENDLY_MISMATCH)).not.toBeInTheDocument();
  });

  it("keeps existing handling for a permission-denied error", async () => {
    await voidWithError({
      code: "42501",
      message: "permission denied for table sales",
    });

    expect(
      await screen.findByText(
        "You do not have permission to do this. Ask the shop owner if you need access.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(FRIENDLY_MISMATCH)).not.toBeInTheDocument();
  });
});
