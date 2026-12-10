/**
 * Product price UI: staff cannot see an editable price field or submit a price
 * anywhere products are created or edited (single product, sizes table,
 * spreadsheet import, duplicate-restock "update price"); owners and platform
 * admins keep every price control. Hooks: productPriceHooks.test.tsx; SQL:
 * tests/db/manageProductPriceGate.db.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  canPrice: true,
  update: vi.fn(),
  toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/hooks/useCanSetPrices", () => ({
  useCanSetPrices: () => mocks.canPrice,
  canSetPricesIn: () => mocks.canPrice,
}));
vi.mock("sonner", () => ({ toast: mocks.toast }));
vi.mock("@/hooks/useMounted", () => ({ useMounted: () => true }));
vi.mock("@/hooks/useProducts", () => ({
  useUpdateProduct: () => ({ mutateAsync: mocks.update, isPending: false }),
}));
vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: [{ id: "c1", name: "tires" }] }),
  useCreateCategory: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ shopId: "shop-1", user: { id: "u1" } }),
  selectShopId: (s: { shopId: string }) => s.shopId,
  selectPurchasingEnabled: () => true,
}));

import { EditForm } from "@/app/(shop)/inventory/[id]/_components/EditProductForm";
import { SimpleProductFields } from "@/app/(shop)/inventory/new/_components/SimpleProductFields";
import { VariantTable } from "@/app/(shop)/inventory/new/_components/VariantTable";
import { PriceInput } from "@/app/(shop)/inventory/new/_components/PriceInput";
import { DuplicateProductModal } from "@/app/(shop)/inventory/new/_components/DuplicateProductModal";
import { ImportSheet } from "@/app/(shop)/inventory/new/_components/ImportSheet";

const product = {
  id: "p1",
  shop_id: "shop-1",
  room_id: "r1",
  name: "Tyre",
  sku: "T-1",
  category: "tires",
  quantity: 5,
  min_stock: 2,
  price: 1500,
  size: "205/55R16",
  updated_at: "",
  is_archived: false,
} as never;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.canPrice = true;
  mocks.update.mockResolvedValue({
    status: "success",
    data: { shopId: "shop-1" },
  });
});

// ─── Edit form ────────────────────────────────────────────────────────────────

describe("EditForm", () => {
  const renderForm = () =>
    render(
      <EditForm
        product={product}
        rooms={[{ id: "r1", name: "Front" } as never]}
        hasVariants={false}
        onSaved={vi.fn()}
      />,
    );
  const priceInput = () =>
    screen
      .getByText("Price (KES)")
      .parentElement!.querySelector("input") as HTMLInputElement;

  it("owner: the price is editable and is submitted", async () => {
    renderForm();
    expect(priceInput()).not.toBeDisabled();
    fireEvent.change(priceInput(), { target: { value: "1800" } });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    expect(mocks.update.mock.calls[0][0].changes).toMatchObject({
      price: 1800,
    });
  });

  it("staff: the price is disabled and NO price key is submitted; other edits still are", async () => {
    mocks.canPrice = false;
    renderForm();
    expect(priceInput()).toBeDisabled();
    expect(priceInput()).toHaveValue(1500);
    fireEvent.change(screen.getByDisplayValue("Tyre"), {
      target: { value: "Tyre X" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const { changes } = mocks.update.mock.calls[0][0];
    expect(changes).toMatchObject({ name: "Tyre X", min_stock: 2 });
    expect(changes).not.toHaveProperty("price");
  });
});

// ─── New-product fields ───────────────────────────────────────────────────────

describe("PriceInput / SimpleProductFields / VariantTable", () => {
  it("owner: PriceInput is a number input that reports changes", () => {
    const onChange = vi.fn();
    render(<PriceInput value={0} onChange={onChange} />);
    fireEvent.change(screen.getByRole("spinbutton"), {
      target: { value: "250" },
    });
    expect(onChange).toHaveBeenCalledWith(250);
  });

  it("staff: PriceInput is disabled, empty, explained, and never calls onChange", () => {
    mocks.canPrice = false;
    const onChange = vi.fn();
    render(<PriceInput value={0} onChange={onChange} />);
    const el = screen.getByLabelText(
      "Price (set by owner)",
    ) as HTMLInputElement;
    expect(el).toBeDisabled();
    expect(el.value).toBe("");
    expect(el.title).toMatch(/Only owners set prices/);
    fireEvent.change(el, { target: { value: "250" } });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("spinbutton")).toBeNull();
  });

  const simpleProps = () => ({
    sku: "",
    size: "",
    quantity: 0,
    minStock: 0,
    price: 0,
    name: "Tyre",
    category: "tires",
    onSkuChange: vi.fn(),
    onSizeChange: vi.fn(),
    onQuantityChange: vi.fn(),
    onMinStockChange: vi.fn(),
    onPriceChange: vi.fn(),
    onNameChange: vi.fn(),
    onCategoryChange: vi.fn(),
  });

  it("SimpleProductFields: staff gets the locked price, owner the editable one", () => {
    mocks.canPrice = false;
    const staff = render(<SimpleProductFields {...(simpleProps() as never)} />);
    expect(screen.getByLabelText("Price (set by owner)")).toBeDisabled();
    staff.unmount();
    mocks.canPrice = true;
    render(<SimpleProductFields {...(simpleProps() as never)} />);
    expect(screen.queryByLabelText("Price (set by owner)")).toBeNull();
  });

  const row = {
    _key: "k1",
    size: "205/55R16",
    sku: "",
    quantity: 1,
    min_stock: 0,
    price: 0,
  };
  const table = (onUpdateRow = vi.fn()) => (
    <VariantTable
      variants={[row]}
      productName="Tyre"
      onAddRow={vi.fn()}
      onRemoveRow={vi.fn()}
      onUpdateRow={onUpdateRow}
    />
  );

  it("VariantTable: staff gets a locked price cell in both the desktop and mobile layouts", () => {
    mocks.canPrice = false;
    render(table());
    const locked = screen.getAllByLabelText("Price (set by owner)");
    expect(locked).toHaveLength(2);
    locked.forEach((el) => expect(el).toBeDisabled());
  });

  it("VariantTable: owner can type a row price", () => {
    const onUpdateRow = vi.fn();
    render(table(onUpdateRow));
    expect(screen.queryByLabelText("Price (set by owner)")).toBeNull();
    // desktop layout inputs: qty, min, price (spinbuttons)
    const nums = screen.getAllByRole("spinbutton");
    fireEvent.change(nums[2], { target: { value: "320" } });
    expect(onUpdateRow).toHaveBeenCalledWith("k1", { price: 320 });
  });
});

// ─── Duplicate-product restock ────────────────────────────────────────────────

describe("DuplicateProductModal 'also update price'", () => {
  const renderModal = () => {
    const onConfirmRestock = vi.fn().mockResolvedValue(undefined);
    render(
      <DuplicateProductModal
        isOpen
        onClose={vi.fn()}
        existingProduct={product}
        enteredQuantity={3}
        enteredPrice={2000}
        onConfirmRestock={onConfirmRestock}
      />,
    );
    return onConfirmRestock;
  };
  const restockButton = () =>
    screen
      .getAllByRole("button")
      .find(
        (b) =>
          /restock/i.test(b.textContent ?? "") &&
          !/cancel/i.test(b.textContent ?? ""),
      )!;

  it("owner: the option is offered and defaults to updating the price", () => {
    const confirm = renderModal();
    expect(screen.getByText(/Also update selling price/)).toBeInTheDocument();
    fireEvent.click(restockButton());
    expect(confirm).toHaveBeenCalledWith({ updatePrice: true });
  });

  it("staff: the option is not offered and updatePrice is always false", () => {
    mocks.canPrice = false;
    const confirm = renderModal();
    expect(screen.queryByText(/Also update selling price/)).toBeNull();
    fireEvent.click(restockButton());
    expect(confirm).toHaveBeenCalledWith({ updatePrice: false });
  });
});

// ─── Spreadsheet import ───────────────────────────────────────────────────────

describe("ImportSheet", () => {
  const CSV =
    "Name,Size,Qty,Min,Price\nTyre A,205/55R16,4,1,1500\nTyre B,195/65R15,2,1,not-a-number\n";

  async function upload() {
    const onImport = vi.fn();
    const { container } = render(
      <ImportSheet
        defaultCategory="tires"
        existingCategories={["tires"]}
        rooms={[{ id: "r1", name: "Front" }]}
        existingProducts={[]}
        onImport={onImport}
        onCancel={vi.fn()}
      />,
    );
    const input = container.querySelector(
      'input[type="file"]',
    ) as HTMLInputElement;
    const file = new File([CSV], "stock.csv", { type: "text/csv" });
    fireEvent.change(input, { target: { files: [file] } });
    await screen.findByRole("button", { name: /Import \d+ products?/ });
    return onImport;
  }

  it("owner: sheet prices are kept (an unreadable one blocks its row, as before)", async () => {
    const onImport = await upload();
    fireEvent.click(screen.getByRole("button", { name: /Import 1 product/ }));
    const [rows, options] = onImport.mock.calls[0];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "Tyre A", price: 1500 });
    expect(options.updatePrice).toBe(false);
  });

  it("staff: every row is imported at price 0, the price column is locked and cannot block a row", async () => {
    mocks.canPrice = false;
    const onImport = await upload();
    fireEvent.click(screen.getByRole("button", { name: /Import 2 products/ }));
    const [rows, options] = onImport.mock.calls[0];
    expect(rows.map((r: { price: number }) => r.price)).toEqual([0, 0]);
    expect(options.updatePrice).toBe(false);
    screen
      .getAllByLabelText("Price")
      .forEach((el) => expect(el).toBeDisabled());
  });
});
