/**
 * KES 0 products in the POS: clearly marked, and never charged silently.
 * Staff may still create products at 0 (see productPrice*.test) and may still
 * sell above or below the catalog price (override unchanged).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";

import { isUnpriced, unpricedLines } from "@/lib/pos/unpriced";
import { ProductCard } from "@/components/pos/ProductCard";
import { CartItemList } from "@/app/(shop)/pos/_components/CartItemList";
import { VariantPickerModal } from "@/app/(shop)/pos/_components/VariantPickerModal";
import type { CartItem, Product, ProductVariant } from "@/types/app";

const product = (price: number, id = "p1"): Product =>
  ({
    id,
    shop_id: "s1",
    name: id === "p1" ? "Tyre" : "Battery",
    sku: "T",
    category: "Tire",
    quantity: 10,
    min_stock: 1,
    price,
    size: null,
    room_id: "r1",
    is_archived: false,
    updated_at: "",
  }) as unknown as Product;

const line = (p: Product, unit_price: number): CartItem => ({
  cartKey: p.id,
  product: p,
  maxQuantity: 10,
  quantity: 1,
  unit_price,
});

describe("isUnpriced / unpricedLines", () => {
  it("0, negative, NaN and missing are unpriced; any positive price is not", () => {
    for (const v of [0, -1, NaN, null, undefined])
      expect(isUnpriced(v as never)).toBe(true);
    for (const v of [0.5, 1, 18500]) expect(isUnpriced(v)).toBe(false);
  });
  it("picks only the lines at 0", () => {
    const a = line(product(0), 0);
    const b = line(product(500, "p2"), 500);
    expect(unpricedLines([a, b])).toEqual([a]);
    expect(unpricedLines([b])).toEqual([]);
  });
  it("a staff override above or below catalog is NOT unpriced", () => {
    expect(unpricedLines([line(product(1000), 1)])).toEqual([]);
    expect(unpricedLines([line(product(0), 250)])).toEqual([]);
  });
});

describe("POS components mark KES 0", () => {
  it("ProductCard: badge for a KES 0 product, none for a priced one", () => {
    const { rerender } = render(
      <ProductCard product={product(0)} onAdd={vi.fn()} />,
    );
    expect(screen.getByTestId("unpriced-badge")).toBeInTheDocument();
    rerender(<ProductCard product={product(500)} onAdd={vi.fn()} />);
    expect(screen.queryByTestId("unpriced-badge")).toBeNull();
  });

  it("ProductCard stays addable at 0 (staff can still sell it after pricing the line)", () => {
    const onAdd = vi.fn();
    render(<ProductCard product={product(0)} onAdd={onAdd} />);
    fireEvent.click(screen.getByTestId("product-card"));
    expect(onAdd).toHaveBeenCalledTimes(1);
  });

  it("cart line at 0 is badged; once the cashier prices it, the badge goes", () => {
    const p = product(0);
    const props = {
      rooms: [],
      onQtyChange: vi.fn(),
      onRemove: vi.fn(),
      onPriceEdit: vi.fn(),
    };
    const { rerender } = render(
      <CartItemList items={[line(p, 0)]} {...(props as never)} />,
    );
    expect(screen.getByTestId("unpriced-badge")).toBeInTheDocument();
    rerender(<CartItemList items={[line(p, 500)]} {...(props as never)} />);
    expect(screen.queryByTestId("unpriced-badge")).toBeNull();
  });

  it("variant picker marks a size priced at 0", () => {
    const variants = [
      {
        id: "v1",
        product_id: "p1",
        size: "205",
        sku: null,
        price: 0,
        quantity: 5,
        min_stock: 1,
        created_at: "",
      },
      {
        id: "v2",
        product_id: "p1",
        size: "225",
        sku: null,
        price: 900,
        quantity: 5,
        min_stock: 1,
        created_at: "",
      },
    ] as ProductVariant[];
    render(
      <VariantPickerModal
        product={product(0)}
        variants={variants}
        onSelect={vi.fn()}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getAllByTestId("unpriced-badge")).toHaveLength(1);
  });
});

// ─── The checkout gate on the real POS page ──────────────────────────────────

const mocks = vi.hoisted(() => ({
  recordSale: vi.fn(),
  products: [] as unknown[],
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));
vi.mock("next/dynamic", () => ({ default: () => () => null }));
vi.mock("@/lib/monitoring/sentry", () => ({ captureException: vi.fn() }));
vi.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ gte: () => Promise.resolve({ count: 0, error: null }) }),
      }),
    }),
  }),
}));
vi.mock("@/stores/authStore", () => ({
  useAuthStore: (sel: (s: unknown) => unknown) =>
    sel({ shopId: "s1", user: { id: "u1" }, role: "staff" }),
  selectShopId: (s: { shopId: string }) => s.shopId,
  selectUser: (s: { user: unknown }) => s.user,
}));
vi.mock("@/hooks/useProducts", () => ({
  useProducts: () => ({ data: mocks.products, isLoading: false }),
}));
vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: [] }),
}));
vi.mock("@/hooks/useRooms", () => ({ useRooms: () => ({ data: [] }) }));
vi.mock("@/hooks/useInventoryLevels", () => ({
  useInventoryLevels: () => ({ data: [] }),
}));
vi.mock("@/hooks/useVariants", () => ({
  useShopVariants: () => ({ data: [] }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ sub: null }),
}));
vi.mock("@/hooks/useShopLimits", () => ({
  useShopLimits: () => ({ limits: null, limitsLoading: false }),
}));
vi.mock("@/hooks/useCustomers", () => ({
  useCustomers: () => ({ data: [] }),
  useCreateCustomer: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useSales", () => ({
  useRecordSale: () => ({ mutateAsync: mocks.recordSale, isPending: false }),
}));
vi.mock("@/app/(shop)/pos/_components/ProductGrid", () => ({
  ProductGrid: ({
    products,
    onAdd,
  }: {
    products: Product[];
    onAdd: (p: Product) => void;
  }) => (
    <div>
      {products.map((p) => (
        <button key={p.id} onClick={() => onAdd(p)}>{`add ${p.name}`}</button>
      ))}
    </div>
  ),
}));
vi.mock("@/app/(shop)/pos/_components/MobileCartBar", () => ({
  MobileCartBar: () => null,
}));

import POSPage from "@/app/(shop)/pos/page";

describe("POS checkout never charges KES 0 silently", () => {
  beforeEach(() => {
    sessionStorage.clear();
    mocks.recordSale.mockReset();
    mocks.recordSale.mockResolvedValue({
      sale: { id: "sale1" },
      offline: false,
    });
    mocks.products = [product(0, "p1"), product(500, "p2")];
  });

  const charge = () =>
    fireEvent.click(screen.getByRole("button", { name: /^Charge/ }));
  async function addAndWait(name: string) {
    // useCart hydrates from sessionStorage on a 0ms timer after mount; adding
    // before that would be overwritten by the empty hydration.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    fireEvent.click(screen.getByText(name));
    await waitFor(() =>
      expect(screen.getAllByTitle("Override price").length).toBeGreaterThan(0),
    );
  }

  it("a KES 0 total opens the confirmation instead of recording the sale", async () => {
    render(<POSPage />);
    await addAndWait("add Tyre");
    charge();
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText(/totals KES 0/i)).toBeInTheDocument();
    expect(within(dialog).getByTestId("zero-price-lines")).toHaveTextContent(
      "Tyre",
    );
    expect(mocks.recordSale).not.toHaveBeenCalled();
  });

  it("Go back closes the dialog and records nothing", async () => {
    render(<POSPage />);
    await addAndWait("add Tyre");
    charge();
    fireEvent.click(
      await screen.findByRole("button", { name: /go back and set price/i }),
    );
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(mocks.recordSale).not.toHaveBeenCalled();
  });

  it("Sell at KES 0 is the deliberate path: recorded once, with the line at 0", async () => {
    render(<POSPage />);
    await addAndWait("add Tyre");
    charge();
    fireEvent.click(
      await screen.findByRole("button", { name: /sell at kes 0/i }),
    );
    await waitFor(() => expect(mocks.recordSale).toHaveBeenCalledTimes(1));
    expect(mocks.recordSale.mock.calls[0][0].items[0]).toMatchObject({
      unit_price: 0,
    });
  });

  it("a mixed cart (one priced, one unpriced line) also asks, naming only the unpriced line", async () => {
    render(<POSPage />);
    await addAndWait("add Tyre");
    await addAndWait("add Battery");
    charge();
    const dialog = await screen.findByRole("alertdialog");
    expect(
      within(dialog).getByText(/Some items have no price/i),
    ).toBeInTheDocument();
    expect(within(dialog).getByTestId("zero-price-lines")).toHaveTextContent(
      "Tyre",
    );
    expect(
      within(dialog).getByTestId("zero-price-lines"),
    ).not.toHaveTextContent("Battery");
    expect(mocks.recordSale).not.toHaveBeenCalled();
  });

  it("a normally priced cart is recorded straight away (no dialog)", async () => {
    render(<POSPage />);
    await addAndWait("add Battery");
    charge();
    await waitFor(() => expect(mocks.recordSale).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });
});
