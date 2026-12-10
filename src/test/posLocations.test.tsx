import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  renderHook,
  act,
} from "@testing-library/react";
import {
  resolveProductLocations,
  type LevelRow,
} from "@/hooks/useInventoryLevels";
import { ProductCard } from "@/components/pos/ProductCard";
import { ProductGrid } from "@/app/(shop)/pos/_components/ProductGrid";
import { VariantPickerModal } from "@/app/(shop)/pos/_components/VariantPickerModal";
import { CartItemList } from "@/app/(shop)/pos/_components/CartItemList";
import { useCart } from "@/hooks/useCart";
import type { Product, ProductVariant, Room } from "@/types/app";

const ROOM_MAIN = "11111111-1111-1111-1111-111111111111";
const ROOM_STORE = "22222222-2222-2222-2222-222222222222";
const ROOM_ANNEX = "33333333-3333-3333-3333-333333333333";

const ROOMS: Room[] = [
  {
    id: ROOM_MAIN,
    shop_id: "shop-1",
    name: "Main Floor",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: ROOM_STORE,
    shop_id: "shop-1",
    name: "Store B",
    created_at: "2026-01-01T00:00:00Z",
  },
  {
    id: ROOM_ANNEX,
    shop_id: "shop-1",
    name: "Annex Warehouse",
    created_at: "2026-01-01T00:00:00Z",
  },
];

const ROOM_MAP = new Map(ROOMS.map((r) => [r.id, r.name]));

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: "prod-1",
    shop_id: "shop-1",
    room_id: ROOM_MAIN,
    name: "Michelin Pilot Sport 4",
    sku: "TIR-MIC-205",
    category: "Tire",
    quantity: 12,
    min_stock: 3,
    price: 18500,
    size: "205/55R16",
    is_archived: false,
    updated_at: "2026-10-29T00:00:00Z",
    ...overrides,
  };
}

function makeVariant(overrides: Partial<ProductVariant> = {}): ProductVariant {
  return {
    id: "var-1",
    product_id: "prod-1",
    size: "205/55R16",
    sku: "TIR-MIC-205-A",
    price: 18500,
    quantity: 10,
    min_stock: 2,
    created_at: "2026-01-01T00:00:00Z",
    ...overrides,
  };
}

describe("resolveProductLocations", () => {
  it("returns empty array when roomMap is empty", () => {
    const product = makeProduct();
    expect(resolveProductLocations(product, [], new Map())).toEqual([]);
  });

  it("returns multiple locations sorted by largest stock first", () => {
    const product = makeProduct({ quantity: 12 });
    const levels = [
      { room_id: ROOM_MAIN, quantity: 4 },
      { room_id: ROOM_STORE, quantity: 8 },
    ];

    expect(resolveProductLocations(product, levels, ROOM_MAP)).toEqual([
      { roomId: ROOM_STORE, roomName: "Store B", quantity: 8 },
      { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 4 },
    ]);
  });

  it("prioritizes primary room_id when quantities are tied", () => {
    const product = makeProduct({ room_id: ROOM_MAIN, quantity: 10 });
    const levels = [
      { room_id: ROOM_STORE, quantity: 5 },
      { room_id: ROOM_MAIN, quantity: 5 },
    ];

    expect(resolveProductLocations(product, levels, ROOM_MAP)).toEqual([
      { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 5 },
      { roomId: ROOM_STORE, roomName: "Store B", quantity: 5 },
    ]);
  });

  it("aggregates variant quantities per room", () => {
    const product = makeProduct({ quantity: 0 });
    const levels = [
      { room_id: ROOM_MAIN, quantity: 3 },
      { room_id: ROOM_MAIN, quantity: 2 },
      { room_id: ROOM_ANNEX, quantity: 7 },
    ];

    expect(resolveProductLocations(product, levels, ROOM_MAP)).toEqual([
      { roomId: ROOM_ANNEX, roomName: "Annex Warehouse", quantity: 7 },
      { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 5 },
    ]);
  });

  it("shows actual holding room when all stock transferred away from primary room", () => {
    const product = makeProduct({ room_id: ROOM_MAIN, quantity: 6 });
    const levels = [
      { room_id: ROOM_MAIN, quantity: 0 },
      { room_id: ROOM_STORE, quantity: 6 },
    ];

    expect(resolveProductLocations(product, levels, ROOM_MAP)).toEqual([
      { roomId: ROOM_STORE, roomName: "Store B", quantity: 6 },
    ]);
  });

  it("falls back to product.room_id when offline (empty levels) or out of stock", () => {
    const offlineProduct = makeProduct({ room_id: ROOM_STORE, quantity: 9 });
    expect(resolveProductLocations(offlineProduct, [], ROOM_MAP)).toEqual([
      { roomId: ROOM_STORE, roomName: "Store B", quantity: 9 },
    ]);

    const outOfStockProduct = makeProduct({ room_id: ROOM_MAIN, quantity: 0 });
    expect(
      resolveProductLocations(
        outOfStockProduct,
        [{ room_id: ROOM_MAIN, quantity: 0 }],
        ROOM_MAP,
      ),
    ).toEqual([{ roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 0 }]);
  });
});

describe("POS ProductCard, ProductGrid & Room-Aware Selection", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("renders single location badge without redundant qty on simple ProductCard", () => {
    const product = makeProduct({ quantity: 12 });
    render(
      <ProductCard
        product={product}
        locations={[
          { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 12 },
        ]}
        onAdd={vi.fn()}
      />,
    );

    const locContainer = screen.getByTestId("product-card-locations");
    expect(locContainer).toHaveTextContent("Main Floor");
    expect(locContainer).not.toHaveTextContent("· 12");
  });

  it("renders all locations and per-location quantities when product stays in multiple locations", () => {
    const product = makeProduct({ quantity: 12 });
    const onAdd = vi.fn();

    render(
      <ProductCard
        product={product}
        locations={[
          { roomId: ROOM_STORE, roomName: "Store B", quantity: 8 },
          { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 4 },
        ]}
        onAdd={onAdd}
      />,
    );

    const locContainer = screen.getByTestId("product-card-locations");
    expect(locContainer).toHaveTextContent("Store B");
    expect(locContainer).toHaveTextContent("· 8");
    expect(locContainer).toHaveTextContent("Main Floor");
    expect(locContainer).toHaveTextContent("· 4");

    fireEvent.click(screen.getByTestId("product-card"));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("distinguishes separate per-location product rows and supports searching by location name in ProductGrid", () => {
    const p1 = makeProduct({
      id: "prod-main",
      room_id: ROOM_MAIN,
      quantity: 5,
    });
    const p2 = makeProduct({
      id: "prod-store",
      room_id: ROOM_STORE,
      quantity: 9,
    });
    const levels: LevelRow[] = [
      {
        product_id: "prod-main",
        variant_id: null,
        room_id: ROOM_MAIN,
        quantity: 5,
      },
      {
        product_id: "prod-store",
        variant_id: null,
        room_id: ROOM_STORE,
        quantity: 9,
      },
    ];
    const onAdd = vi.fn();

    render(
      <ProductGrid
        products={[p1, p2]}
        isLoading={false}
        categories={[{ name: "Tire" }]}
        rooms={ROOMS}
        levels={levels}
        variantsByProduct={new Map()}
        onAdd={onAdd}
      />,
    );

    expect(screen.getAllByTestId("product-card")).toHaveLength(2);

    // Filter by typing location name in POS search
    const searchInput = screen.getByPlaceholderText(/search products/i);
    fireEvent.change(searchInput, { target: { value: "Store B" } });

    expect(screen.getAllByTestId("product-card")).toHaveLength(1);
    fireEvent.click(screen.getByTestId("product-card"));
    expect(onAdd).toHaveBeenCalledWith(p2, undefined, {
      roomId: ROOM_STORE,
      roomName: "Store B",
      maxQuantity: 9,
    });
  });

  it("renders separate per-location POS cards when a product holds stock across multiple rooms and adds in 1 tap from the clicked room", () => {
    const multiProd = makeProduct({
      id: "prod-multi",
      name: "Chloride Exide N50",
      sku: "BAT-CL-N50",
      room_id: ROOM_MAIN,
      min_stock: 2,
      quantity: 6,
    });
    const levels: LevelRow[] = [
      {
        product_id: "prod-multi",
        variant_id: null,
        room_id: ROOM_MAIN,
        quantity: 4,
      },
      {
        product_id: "prod-multi",
        variant_id: null,
        room_id: ROOM_STORE,
        quantity: 1,
      },
      {
        product_id: "prod-multi",
        variant_id: null,
        room_id: ROOM_ANNEX,
        quantity: 1,
      },
    ];
    const onAdd = vi.fn();

    render(
      <ProductGrid
        products={[multiProd]}
        isLoading={false}
        categories={[{ name: "Battery" }]}
        rooms={ROOMS}
        levels={levels}
        variantsByProduct={new Map()}
        onAdd={onAdd}
      />,
    );

    // Renders 3 separate cards — one per location holding stock
    const cards = screen.getAllByTestId("product-card");
    expect(cards).toHaveLength(3);

    expect(cards[0]).toHaveTextContent("Main Floor");
    expect(cards[0]).toHaveTextContent("4");
    expect(cards[0]).not.toHaveTextContent("Low");

    expect(cards[1]).toHaveTextContent("Annex Warehouse");
    expect(cards[1]).toHaveTextContent("1");
    expect(cards[1]).toHaveTextContent("Low");

    expect(cards[2]).toHaveTextContent("Store B");
    expect(cards[2]).toHaveTextContent("1");
    expect(cards[2]).toHaveTextContent("Low");

    // 1-tap on Store B card adds directly from ROOM_STORE capped at 1 (no extra modal)
    fireEvent.click(cards[2]);
    expect(onAdd).toHaveBeenCalledWith(multiProd, undefined, {
      roomId: ROOM_STORE,
      roomName: "Store B",
      maxQuantity: 1,
    });

    // Searching by location name shows ONLY that room's card
    const searchInput = screen.getByPlaceholderText(/search products/i);
    fireEvent.change(searchInput, { target: { value: "Annex" } });
    const annexCards = screen.getAllByTestId("product-card");
    expect(annexCards).toHaveLength(1);
    expect(annexCards[0]).toHaveTextContent("Annex Warehouse");
  });

  it("renders separate per-location cards for multi-room variant products and initializes VariantPickerModal to the tapped card's room", async () => {
    const varProd = makeProduct({
      id: "prod-var-grid",
      room_id: ROOM_MAIN,
      quantity: 9,
    });
    const varA = makeVariant({
      id: "v-a",
      product_id: "prod-var-grid",
      size: "205/55R16",
      quantity: 6,
    });
    const varB = makeVariant({
      id: "v-b",
      product_id: "prod-var-grid",
      size: "225/45R17",
      quantity: 3,
    });
    const levels: LevelRow[] = [
      {
        product_id: "prod-var-grid",
        variant_id: "v-a",
        room_id: ROOM_MAIN,
        quantity: 6,
      },
      {
        product_id: "prod-var-grid",
        variant_id: "v-b",
        room_id: ROOM_STORE,
        quantity: 3,
      },
    ];
    const onAdd = vi.fn();

    render(
      <ProductGrid
        products={[varProd]}
        isLoading={false}
        categories={[{ name: "Tire" }]}
        rooms={ROOMS}
        levels={levels}
        variantsByProduct={new Map([["prod-var-grid", [varA, varB]]])}
        onAdd={onAdd}
      />,
    );

    const cards = screen.getAllByTestId("product-card");
    expect(cards).toHaveLength(2);
    expect(cards[0]).toHaveTextContent("Main Floor");
    expect(cards[0]).toHaveTextContent("· 6");
    expect(cards[1]).toHaveTextContent("Store B");
    expect(cards[1]).toHaveTextContent("· 3");

    // Click Store B card -> VariantPickerModal opens pre-selected to Store B
    fireEvent.click(cards[1]);
    const vBButton = await screen.findByRole("button", { name: /225\/45R17/i });
    const vAButton = screen.getByRole("button", { name: /205\/55R16/i });
    expect(vAButton).toBeDisabled(); // 0 in Store B
    expect(vBButton).not.toBeDisabled(); // 3 in Store B

    fireEvent.click(vBButton);
    expect(onAdd).toHaveBeenCalledWith(varProd, varB, {
      roomId: ROOM_STORE,
      roomName: "Store B",
      maxQuantity: 3,
    });
  });

  it("adds directly from the filtered location without extra modal when POS location filter is active", () => {
    const multiProd = makeProduct({
      id: "prod-multi",
      room_id: ROOM_MAIN,
      quantity: 12,
    });
    const levels: LevelRow[] = [
      {
        product_id: "prod-multi",
        variant_id: null,
        room_id: ROOM_MAIN,
        quantity: 4,
      },
      {
        product_id: "prod-multi",
        variant_id: null,
        room_id: ROOM_STORE,
        quantity: 8,
      },
    ];
    const onAdd = vi.fn();

    render(
      <ProductGrid
        products={[multiProd]}
        isLoading={false}
        categories={[{ name: "Tire" }]}
        rooms={ROOMS}
        levels={levels}
        variantsByProduct={new Map()}
        onAdd={onAdd}
      />,
    );

    fireEvent.change(screen.getByLabelText("Filter by location"), {
      target: { value: ROOM_MAIN },
    });

    const card = screen.getByTestId("product-card");
    expect(card).toHaveTextContent("Main Floor");
    expect(card).toHaveTextContent("4");

    fireEvent.click(card);
    expect(onAdd).toHaveBeenCalledWith(multiProd, undefined, {
      roomId: ROOM_MAIN,
      roomName: "Main Floor",
      maxQuantity: 4,
    });
  });

  it("does not nest <button> inside <button> when onShowCustomer is provided", () => {
    const errorSpy = vi.spyOn(console, "error");
    const onAdd = vi.fn();
    const onShowCustomer = vi.fn();
    const product = makeProduct();

    render(
      <ProductCard
        product={product}
        locations={[
          { roomId: ROOM_MAIN, roomName: "Main Floor", quantity: 12 },
        ]}
        onAdd={onAdd}
        onShowCustomer={onShowCustomer}
      />,
    );

    expect(
      errorSpy.mock.calls.some((args) =>
        args.some((a) => String(a).includes("<button> cannot")),
      ),
    ).toBe(false);

    fireEvent.click(screen.getByLabelText("Show Customer View"));
    expect(onShowCustomer).toHaveBeenCalledOnce();
    expect(onAdd).not.toHaveBeenCalled();

    const card = screen.getByTestId("product-card");
    fireEvent.keyDown(card, { key: "Enter" });
    expect(onAdd).toHaveBeenCalledOnce();

    errorSpy.mockRestore();
  });
});

describe("VariantPickerModal room-specific variant availability", () => {
  it("validates variant stock against the selected room, disables 0-stock variants in that room, and caps maxQuantity", () => {
    const product = makeProduct({ id: "prod-var", quantity: 15 });
    const varSmall = makeVariant({
      id: "var-s",
      product_id: "prod-var",
      size: "195/65R15",
      quantity: 10, // 10 in Main Floor, 0 in Store B
    });
    const varLarge = makeVariant({
      id: "var-l",
      product_id: "prod-var",
      size: "225/45R17",
      quantity: 5, // 1 in Main Floor, 4 in Store B
    });

    const levels: LevelRow[] = [
      {
        product_id: "prod-var",
        variant_id: "var-s",
        room_id: ROOM_MAIN,
        quantity: 10,
      },
      {
        product_id: "prod-var",
        variant_id: "var-s",
        room_id: ROOM_STORE,
        quantity: 0,
      },
      {
        product_id: "prod-var",
        variant_id: "var-l",
        room_id: ROOM_MAIN,
        quantity: 1,
      },
      {
        product_id: "prod-var",
        variant_id: "var-l",
        room_id: ROOM_STORE,
        quantity: 4,
      },
    ];

    const onSelect = vi.fn();
    const onClose = vi.fn();

    render(
      <VariantPickerModal
        product={product}
        variants={[varSmall, varLarge]}
        rooms={ROOMS}
        levels={levels}
        initialRoomId={ROOM_STORE}
        onSelect={onSelect}
        onClose={onClose}
      />,
    );

    // In Store B: varSmall has 0 (must be disabled despite shop-wide quantity=10!), varLarge has 4
    const smallBtn = screen.getByRole("button", { name: /195\/65R15/i });
    const largeBtn = screen.getByRole("button", { name: /225\/45R17/i });

    expect(smallBtn).toBeDisabled();
    expect(smallBtn).toHaveTextContent("Out of stock");
    expect(largeBtn).not.toBeDisabled();
    expect(largeBtn).toHaveTextContent("4 in stock");

    // Switch room pill to Main Floor -> varSmall becomes 10 in stock, varLarge becomes 1 in stock
    fireEvent.click(screen.getByRole("button", { name: /Main Floor · 11/i }));
    expect(smallBtn).not.toBeDisabled();
    expect(smallBtn).toHaveTextContent("10 in stock");
    expect(largeBtn).toHaveTextContent("1 in stock");

    // Switch back to Store B and select varLarge -> capped at 4 in ROOM_STORE
    fireEvent.click(screen.getByRole("button", { name: /Store B · 4/i }));
    fireEvent.click(largeBtn);

    expect(onSelect).toHaveBeenCalledWith(varLarge, {
      roomId: ROOM_STORE,
      roomName: "Store B",
      maxQuantity: 4,
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("useCart & CartItemList multi-room lines", () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it("maintains independent cart lines for the same product across rooms and caps each line to its room stock", () => {
    const { result } = renderHook(() => useCart());
    const canonicalProduct = makeProduct({
      id: "prod-1",
      room_id: ROOM_MAIN,
      quantity: 12,
    });

    act(() => {
      result.current.add(canonicalProduct, undefined, {
        roomId: ROOM_MAIN,
        roomName: "Main Floor",
        maxQuantity: 2,
      });
    });
    act(() => {
      result.current.add(canonicalProduct, undefined, {
        roomId: ROOM_STORE,
        roomName: "Store B",
        maxQuantity: 8,
      });
    });

    expect(result.current.items).toHaveLength(2);
    expect(result.current.items[0].roomId).toBe(ROOM_MAIN);
    expect(result.current.items[0].maxQuantity).toBe(2);
    expect(result.current.items[1].roomId).toBe(ROOM_STORE);
    expect(result.current.items[1].maxQuantity).toBe(8);

    // Attempt to exceed ROOM_MAIN maxQuantity (2) via updateQty and repeated add
    const mainKey = result.current.items[0].cartKey;
    act(() => {
      result.current.updateQty(mainKey, 5);
    });
    expect(result.current.items[0].quantity).toBe(2);

    act(() => {
      result.current.add(canonicalProduct, undefined, {
        roomId: ROOM_MAIN,
        roomName: "Main Floor",
        maxQuantity: 2,
      });
    });
    expect(result.current.items[0].quantity).toBe(2);
    // ROOM_STORE line remains untouched at 1
    expect(result.current.items[1].quantity).toBe(1);

    // Render CartItemList and verify both room badges display
    render(
      <CartItemList
        items={result.current.items}
        roomMap={ROOM_MAP}
        onQtyChange={vi.fn()}
        onRemove={vi.fn()}
        onPriceEdit={vi.fn()}
      />,
    );
    expect(screen.getByText("Main Floor")).toBeInTheDocument();
    expect(screen.getByText("Store B")).toBeInTheDocument();
  });
});
