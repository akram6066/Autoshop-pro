/**
 * StockAdjustmentModal on a product that HAS SIZES: the person must choose the
 * size before anything is recorded, the size and the location both reach the
 * mutation, and the stock figures are the chosen size's, not the product total.
 * (The database refuses a movement that names no size on such a product, see
 * tests/db/requireRoomAndSize.db.test.ts; a product WITHOUT sizes is unchanged.)
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  move: vi.fn(),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
  rooms: [
    { id: "room-front", name: "Front" },
    { id: "room-back", name: "Back" },
  ] as Array<{ id: string; name: string }>,
}));

vi.mock("sonner", () => ({
  toast: {
    success: mocks.toastSuccess,
    warning: mocks.toastWarning,
    error: mocks.toastError,
  },
}));
vi.mock("@/hooks/useInventoryMovements", () => ({
  useRecordInventoryMovement: () => ({
    mutateAsync: mocks.move,
    isPending: false,
  }),
}));
vi.mock("@/hooks/useRooms", () => ({
  useRooms: () => ({ data: mocks.rooms }),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (selector: (s: { shopId: string }) => unknown) =>
    selector({ shopId: "shop-1" }),
}));

import { StockAdjustmentModal } from "@/app/(shop)/inventory/_components/StockAdjustmentModal";

const product = {
  id: "prod-1",
  name: "Amaron Battery",
  sku: "AMR",
  currentQty: 12,
  room_id: "room-front",
};
const sizes = [
  { id: "size-a", size: "70Ah", sku: "AMR-70", quantity: 4 },
  { id: "size-b", size: "100Ah", sku: "AMR-100", quantity: 8 },
];

const qtyInput = () =>
  screen.getByPlaceholderText("e.g. 10") as HTMLInputElement;
/** the number shown in the "Current Stock" cell (not "New Stock", which can be equal) */
const currentStock = () =>
  (screen.getByText(/Current Stock:/).parentElement as HTMLElement).textContent
    ?.replace("Current Stock:", "")
    .trim();
function submitButton(): HTMLButtonElement {
  const form = qtyInput().closest("form")!;
  return form.querySelector('button[type="submit"]') as HTMLButtonElement;
}

beforeEach(() => {
  mocks.move.mockReset();
  mocks.move.mockResolvedValue({
    status: "success",
    data: { movementId: "m1" },
  });
  mocks.toastSuccess.mockReset();
  mocks.toastWarning.mockReset();
  mocks.toastError.mockReset();
});

describe("a product WITH sizes", () => {
  it("shows a required Size selector with no default, and the submit button is disabled until a size is chosen", () => {
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        onClose={() => {}}
      />,
    );
    const select = screen.getByLabelText(/size/i) as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(select.required).toBe(true);
    fireEvent.change(qtyInput(), { target: { value: "5" } });
    expect(submitButton().disabled).toBe(true);
    // the figures are not the product total while no size is chosen
    expect(currentStock()).toBe("—");
  });

  it("sends the CHOSEN size and the location to the mutation", async () => {
    const onClose = vi.fn();
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        defaultType="RESTOCK"
        onClose={onClose}
      />,
    );
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-b" },
    });
    fireEvent.change(qtyInput(), { target: { value: "5" } });
    expect(submitButton().disabled).toBe(false);
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.move).toHaveBeenCalledTimes(1));
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      shop_id: "shop-1",
      product_id: "prod-1",
      variant_id: "size-b",
      location_id: "room-front",
      movement_type: "RESTOCK",
      quantity: 5,
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it("uses the chosen size's own stock for the figures and for the out-of-stock guard", async () => {
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        defaultType="ADJUSTMENT_OUT"
        onClose={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-a" },
    }); // 4 in stock; the product total is 12
    expect(currentStock()).toBe("4");
    fireEvent.change(qtyInput(), { target: { value: "6" } }); // fits the TOTAL (12) but not the size (4)
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(String(mocks.toastError.mock.calls[0][0])).toMatch(
      /current stock is only 4/,
    );
    expect(mocks.move).not.toHaveBeenCalled();
  });

  it("changing the size changes the figures", () => {
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        onClose={() => {}}
      />,
    );
    expect(currentStock()).toBe("—"); // no size chosen yet
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-a" },
    });
    expect(currentStock()).toBe("4");
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-b" },
    });
    expect(currentStock()).toBe("8");
  });

  it("a size preset by the caller needs no selector and is the one sent", async () => {
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        variantId="size-a"
        onClose={() => {}}
      />,
    );
    expect(screen.queryByLabelText(/size/i)).toBeNull();
    fireEvent.change(qtyInput(), { target: { value: "2" } });
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      variant_id: "size-a",
      quantity: 2,
    });
  });

  it("an offline result is reported as queued, and the queued payload carried the size", async () => {
    mocks.move.mockResolvedValue({
      status: "offline",
      data: { movementId: "m2" },
    });
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        onClose={() => {}}
      />,
    );
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-b" },
    });
    fireEvent.change(qtyInput(), { target: { value: "3" } });
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.toastWarning).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][0].variant_id).toBe("size-b");
  });

  it("a refusal from the server is shown as an error and the modal stays open", async () => {
    mocks.move.mockResolvedValue({
      status: "error",
      error: new Error("Choose which size to adjust: this product has sizes"),
    });
    const onClose = vi.fn();
    render(
      <StockAdjustmentModal
        product={product}
        variants={sizes}
        onClose={onClose}
      />,
    );
    fireEvent.change(screen.getByLabelText(/size/i), {
      target: { value: "size-a" },
    });
    fireEvent.change(qtyInput(), { target: { value: "1" } });
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.toastError).toHaveBeenCalled());
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("a product WITHOUT sizes is unchanged", () => {
  it("has no size selector and sends no variant_id", async () => {
    render(<StockAdjustmentModal product={product} onClose={() => {}} />);
    expect(screen.queryByLabelText(/size/i)).toBeNull();
    fireEvent.change(qtyInput(), { target: { value: "7" } });
    expect(submitButton().disabled).toBe(false);
    fireEvent.submit(qtyInput().closest("form")!);
    await waitFor(() => expect(mocks.move).toHaveBeenCalled());
    expect(mocks.move.mock.calls[0][0]).toMatchObject({
      product_id: "prod-1",
      variant_id: null,
      location_id: "room-front",
      quantity: 7,
    });
    // the product total is what is shown and guarded
    expect(currentStock()).toBe("12");
  });
});
