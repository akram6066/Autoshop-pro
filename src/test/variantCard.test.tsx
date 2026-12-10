/**
 * VariantCard: details (size / SKU / price / minimum stock) are saved through
 * update_product_variant, a quantity change is a relative ledger movement, and
 * only an owner is offered Delete. The hooks themselves are tested in
 * variantRpcHooks.test.tsx and the SQL in tests/db/variantUpdateDeleteRpcs.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  del: vi.fn(),
  move: vi.fn(),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  auth: {
    role: "owner" as "owner" | "staff",
    profile: undefined as undefined | { is_admin: boolean },
  },
  levels: undefined as
    | undefined
    | Array<{
        product_id: string;
        variant_id: string | null;
        room_id: string;
        quantity: number;
      }>,
  rooms: undefined as undefined | Array<{ id: string; name: string }>,
}));

vi.mock("sonner", () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));
vi.mock("@/hooks/useMounted", () => ({ useMounted: () => true }));
vi.mock("@/hooks/useVariants", async (orig) => ({
  ...(await orig<typeof import("@/hooks/useVariants")>()),
  useUpdateVariant: () => ({ mutateAsync: mocks.update, isPending: false }),
  useDeleteVariant: () => ({ mutateAsync: mocks.del, isPending: false }),
}));
vi.mock("@/hooks/useInventoryMovements", () => ({
  useRecordInventoryMovement: () => ({
    mutateAsync: mocks.move,
    isPending: false,
  }),
}));
vi.mock("@/hooks/useInventoryLevels", () => ({
  useInventoryLevels: () => ({ data: mocks.levels }),
}));
vi.mock("@/hooks/useRooms", () => ({
  useRooms: () => ({ data: mocks.rooms }),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: { role: string }) => unknown) =>
    selector(mocks.auth),
  selectIsOwner: (s: { role: string }) => s.role === "owner",
}));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({ rpc: vi.fn(), from: vi.fn() }),
}));
vi.mock("@/lib/db/instance", () => ({
  getDb: () => ({}),
  getPendingDeductions: vi.fn(),
}));

import { VariantCard } from "@/app/(shop)/inventory/[id]/_components/VariantCard";

const SHOP = "11111111-1111-4111-8111-111111111111";
const variant = {
  id: "44444444-4444-4444-8444-444444444441",
  product_id: "33333333-3333-4333-8333-333333333331",
  size: "205/55R16",
  sku: "TYR-205",
  price: 100,
  quantity: 10,
  min_stock: 2,
  created_at: "2026-11-01T00:00:00Z",
};

function renderCard(
  role: "owner" | "staff" = "owner",
  shopId: string | null = SHOP,
  isAdmin = false,
) {
  mocks.auth.role = role;
  mocks.auth.profile = isAdmin ? { is_admin: true } : undefined;
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <VariantCard variant={variant} shopId={shopId} />
    </QueryClientProvider>,
  );
}

/** Opens the edit form; inputs are in order: size, sku, price, quantity, min stock. */
function openEdit() {
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const inputs = Array.from(
    document.querySelectorAll("input"),
  ) as HTMLInputElement[];
  const set = (i: number, v: string) =>
    fireEvent.change(inputs[i], { target: { value: v } });
  return {
    set,
    save: () => fireEvent.click(screen.getByRole("button", { name: "Save" })),
  };
}

const level = (room_id: string, quantity: number) => ({
  product_id: variant.product_id,
  variant_id: variant.id,
  room_id,
  quantity,
});

beforeEach(() => {
  vi.clearAllMocks();
  // default: one location holding the whole stock of the size
  mocks.rooms = [{ id: "r1", name: "Front" }];
  mocks.levels = [level("r1", 10)];
  mocks.update.mockResolvedValue({ changed: true });
  mocks.del.mockResolvedValue({ deleted: true });
  mocks.move.mockResolvedValue({
    status: "success",
    data: { movementId: "m" },
  });
});

describe("who sees what", () => {
  it("an owner is offered Edit and Delete", () => {
    renderCard("owner");
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
  });

  it("staff can edit but are not offered Delete (the server refuses it as well)", () => {
    renderCard("staff");
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Delete" }),
    ).not.toBeInTheDocument();
  });
});

describe("stock in several locations", () => {
  const qtyInput = () =>
    (Array.from(document.querySelectorAll("input")) as HTMLInputElement[])[3];

  it("a size stocked in ONE non-primary location is adjusted in THAT location, explicitly", async () => {
    mocks.rooms = [
      { id: "r1", name: "Front" },
      { id: "r2", name: "Back" },
      { id: "r3", name: "Yard" },
    ];
    mocks.levels = [level("r2", 10), level("r1", 0)];
    renderCard("staff");
    const f = openEdit();
    expect(screen.getByText("Applied to Back")).toBeInTheDocument();
    f.set(3, "14");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      movement_type: "ADJUSTMENT_IN",
      quantity: 4,
      location_id: "r2",
    });
  });

  it("a size stocked in TWO locations: the quantity box is locked and says to use the per-location adjustment", () => {
    mocks.rooms = [
      { id: "r1", name: "Front" },
      { id: "r2", name: "Back" },
    ];
    mocks.levels = [level("r1", 6), level("r2", 4)];
    renderCard("owner");
    openEdit();
    expect(qtyInput().disabled).toBe(true);
    expect(
      screen.getByText(
        /This size has stock in 2 locations\. Use the Stock locations tab/,
      ),
    ).toBeInTheDocument();
  });

  it("... and details can still be saved, with NO stock movement", async () => {
    mocks.rooms = [
      { id: "r1", name: "Front" },
      { id: "r2", name: "Back" },
    ];
    mocks.levels = [level("r1", 6), level("r2", 4)];
    renderCard("owner");
    const f = openEdit();
    f.set(4, "9");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls[0][0].updates).toEqual({ min_stock: 9 });
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("a stock change is refused (nothing sent, not even the details) if the locations became ambiguous after the edit started", async () => {
    renderCard("owner");
    const f = openEdit();
    f.set(2, "150"); // a details change that would otherwise be saved first
    f.set(3, "13");
    // another device moved stock into a second location while the form was open
    mocks.rooms = [
      { id: "r1", name: "Front" },
      { id: "r2", name: "Back" },
    ];
    mocks.levels = [level("r1", 6), level("r2", 4)];
    f.set(4, "3"); // a real state change re-renders the card with the new data
    f.save();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError.mock.calls[0][0]).toMatch(/2 locations/);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("while the locations are still loading the quantity box is locked and a stock change is not attempted", async () => {
    mocks.levels = undefined;
    renderCard("owner");
    const f = openEdit();
    expect(qtyInput().disabled).toBe(true);
    expect(screen.getByText("Checking stock locations…")).toBeInTheDocument();
    f.set(2, "150");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("a new size (no stock yet) in a shop with several locations needs a location: locked, never defaulted", () => {
    mocks.rooms = [
      { id: "r1", name: "Front" },
      { id: "r2", name: "Back" },
    ];
    mocks.levels = [];
    renderCard("owner"); // the card's size has quantity 10 in the fixture: records disagree -> ambiguous
    openEdit();
    expect(qtyInput().disabled).toBe(true);
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("a one-location shop shows no 'Applied to' note (nothing to disambiguate) and still sends the room", async () => {
    renderCard("staff");
    const f = openEdit();
    expect(screen.queryByText(/^Applied to/)).not.toBeInTheDocument();
    f.set(3, "9");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][0].location_id).toBe("r1");
  });
});

describe("price is an owner decision", () => {
  it("an owner can edit the price field", () => {
    renderCard("owner");
    openEdit();
    const price = (
      Array.from(document.querySelectorAll("input")) as HTMLInputElement[]
    )[2];
    expect(price.disabled).toBe(false);
  });

  it("staff see the price field read-only, with the reason", () => {
    renderCard("staff");
    openEdit();
    const price = (
      Array.from(document.querySelectorAll("input")) as HTMLInputElement[]
    )[2];
    expect(price.disabled).toBe(true);
    expect(price.title).toBe("Only owners can change prices");
  });

  it("platform admin who is staff in this shop: price editable and sent, Delete still owner-only here", async () => {
    renderCard("staff", SHOP, true);
    const f = openEdit();
    const price = (
      Array.from(document.querySelectorAll("input")) as HTMLInputElement[]
    )[2];
    expect(price.disabled).toBe(false);
    f.set(2, "250");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls[0][0].updates).toEqual({ price: 250 });
  });

  it("staff can still save size, SKU and minimum stock, and the price is never sent", async () => {
    renderCard("staff");
    const f = openEdit();
    f.set(0, "225/45R17");
    f.set(1, "NEW-SKU");
    f.set(4, "6");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update.mock.calls[0][0].updates).toEqual({
      size: "225/45R17",
      sku: "NEW-SKU",
      min_stock: 6,
    });
    expect(mocks.update.mock.calls[0][0].updates).not.toHaveProperty("price");
  });

  it("staff can still adjust stock (the ledger path), without any details update", async () => {
    renderCard("staff");
    const f = openEdit();
    f.set(3, "12");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      movement_type: "ADJUSTMENT_IN",
      quantity: 2,
    });
  });

  it("if the server still refuses a price (e.g. a role changed meanwhile), the reason is shown and the stock change is not attempted", async () => {
    mocks.update.mockRejectedValue({
      code: "42501",
      message: "Only owners can change prices",
    });
    renderCard("owner");
    const f = openEdit();
    f.set(2, "150");
    f.set(3, "12");
    f.save();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith(
        "Only owners can change prices",
      ),
    );
    expect(mocks.move).not.toHaveBeenCalled();
  });
});

describe("offline", () => {
  it("an offline details edit shows the offline message and no stock change is attempted", async () => {
    mocks.update.mockRejectedValue(
      new Error(
        "You are offline. Sizes can only be edited or deleted while you are online.",
      ),
    );
    renderCard("owner");
    const f = openEdit();
    f.set(0, "other");
    f.set(3, "12");
    f.save();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError.mock.calls[0][0]).toBe(
      "You are offline. Sizes can only be edited or deleted while you are online.",
    );
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("a quantity-only edit still goes to the (offline-capable) movement path", async () => {
    renderCard("staff");
    const f = openEdit();
    f.set(3, "7");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe("saving an edit", () => {
  it("sends only what changed to update_product_variant, and no stock movement for a price change", async () => {
    renderCard();
    const f = openEdit();
    f.set(2, "150");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
    expect(mocks.update).toHaveBeenCalledWith({
      variantId: variant.id,
      productId: variant.product_id,
      updates: { price: 150 },
    });
    expect(mocks.move).not.toHaveBeenCalled();
    expect(mocks.toastSuccess).toHaveBeenCalledWith("Size updated");
  });

  it("clearing the SKU sends sku: null", async () => {
    renderCard();
    const f = openEdit();
    f.set(1, "   ");
    f.save();
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(mocks.update.mock.calls[0][0].updates).toEqual({ sku: null });
  });

  it("a quantity increase is a relative ADJUSTMENT_IN movement, not an overwrite, and sends no details update", async () => {
    renderCard();
    const f = openEdit();
    f.set(3, "13");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.move).toHaveBeenCalledWith(
      expect.objectContaining({
        shop_id: SHOP,
        product_id: variant.product_id,
        variant_id: variant.id,
        movement_type: "ADJUSTMENT_IN",
        quantity: 3,
        location_id: "r1",
        reference_type: "variant_edit",
        metadata: { previous_quantity: 10, new_quantity: 13 },
      }),
    );
  });

  it("a quantity decrease is an ADJUSTMENT_OUT of the absolute difference", async () => {
    renderCard();
    const f = openEdit();
    f.set(3, "4");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      movement_type: "ADJUSTMENT_OUT",
      quantity: 6,
    });
  });

  it("details and quantity together: the details are saved first, then the movement", async () => {
    renderCard();
    const f = openEdit();
    f.set(0, "225/45R17");
    f.set(3, "11");
    f.save();
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.update).toHaveBeenCalledTimes(1);
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.move.mock.invocationCallOrder[0],
    );
  });

  it("nothing changed: no call at all, back to the view", async () => {
    renderCard();
    const f = openEdit();
    f.save();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument(),
    );
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("an invalid quantity is refused before any call", async () => {
    renderCard();
    const f = openEdit();
    f.set(3, "");
    f.save();
    await waitFor(() =>
      expect(mocks.toastError).toHaveBeenCalledWith("Enter a valid quantity"),
    );
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("if the details update fails, the stock movement is NOT attempted", async () => {
    mocks.update.mockRejectedValue({
      message:
        "Invalid size: another size of this product already uses that name",
    });
    renderCard();
    const f = openEdit();
    f.set(0, "other");
    f.set(3, "12");
    f.save();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.move).not.toHaveBeenCalled();
    expect(mocks.toastError.mock.calls[0][0]).toBe(
      "Another size of this product already uses that name",
    );
  });

  it("if the movement fails after the details were saved, the message says exactly that", async () => {
    mocks.move.mockResolvedValue({
      status: "error",
      error: new Error("Insufficient stock (available: 2, requested: 6)"),
    });
    renderCard();
    const f = openEdit();
    f.set(2, "120");
    f.set(3, "4");
    f.save();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError.mock.calls[0][0]).toMatch(
      /^Details saved, but the stock change failed: /,
    );
  });

  it("without a shop the stock change cannot be recorded and says so", async () => {
    renderCard("owner", null);
    const f = openEdit();
    f.set(3, "12");
    f.save();
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.move).not.toHaveBeenCalled();
  });
});

describe("deleting", () => {
  it("an owner confirms and the delete call carries only the ids", async () => {
    renderCard("owner");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(
      screen.getByText(/no stock and no sales, return or transfer history/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
    await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
    expect(mocks.del).toHaveBeenCalledWith({
      variantId: variant.id,
      productId: variant.product_id,
    });
    expect(mocks.toastSuccess).toHaveBeenCalledWith(`Size "205/55R16" deleted`);
  });

  it("a refusal for stock or history is shown as its reason", async () => {
    mocks.del.mockRejectedValue({
      message:
        "Invalid delete: this size has sales, return or transfer history and cannot be deleted",
    });
    renderCard("owner");
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(mocks.toastError.mock.calls[0][0]).toBe(
      "This size has sales, return or transfer history and cannot be deleted",
    );
  });
});
