import { describe, expect, it } from "vitest";
import {
  DASHBOARD_LOW_STOCK_PREVIEW_LIMIT,
  buildLocalLowStockItems,
  countLowStockBreakdown,
  enrichOnlineLowStockItems,
  filterLowStockItems,
  getDashboardLowStockPreview,
  lowStockRowKey,
  maxIsoTimestamp,
  sortLowStockItems,
  type LowStockLevelRow,
  type LowStockVariantRow,
} from "@/lib/inventory/lowStock";
import type { LowStockProduct, Product } from "@/types/app";

const makeProduct = (overrides: Partial<Product> = {}): Product => ({
  id: "prod-1",
  shop_id: "shop-1",
  room_id: "room-1",
  name: "Brake Pad",
  sku: "BP-001",
  category: "Brake",
  quantity: 2,
  min_stock: 5,
  price: 1500,
  size: null,
  is_archived: false,
  updated_at: "2026-12-01T10:00:00.000Z",
  ...overrides,
});

const makeVariant = (
  overrides: Partial<LowStockVariantRow> = {},
): LowStockVariantRow => ({
  id: "var-1",
  product_id: "prod-1",
  size: "Large",
  sku: "BP-001-L",
  quantity: 1,
  min_stock: 4,
  created_at: "2026-11-20T10:00:00.000Z",
  ...overrides,
});

const makeLowStock = (
  overrides: Partial<LowStockProduct> = {},
): LowStockProduct => ({
  id: "prod-1",
  name: "Brake Pad",
  sku: "BP-001",
  quantity: 2,
  min_stock: 5,
  room_id: "room-1",
  category: "Brake",
  ...overrides,
});

describe("maxIsoTimestamp", () => {
  it("picks the newest valid timestamp and ignores invalid or empty values", () => {
    expect(
      maxIsoTimestamp(
        null,
        undefined,
        "not-a-date",
        "2026-11-01T10:00:00.000Z",
        "2026-12-01T12:30:00.000Z",
        "2026-11-15T08:00:00.000Z",
      ),
    ).toBe("2026-12-01T12:30:00.000Z");

    expect(maxIsoTimestamp(null, undefined, "invalid")).toBeNull();
  });
});

describe("getDashboardLowStockPreview", () => {
  it("caps at 5 items by default and orders latest updatedAt first, then quantity ASC, then name ASC", () => {
    const items: LowStockProduct[] = [
      makeLowStock({
        id: "p1",
        name: "Oldest",
        quantity: 0,
        updatedAt: "2026-12-01T01:00:00Z",
      }),
      makeLowStock({ id: "p2", name: "Null ts", quantity: 0, updatedAt: null }),
      makeLowStock({
        id: "p3",
        name: "Latest B",
        quantity: 3,
        updatedAt: "2026-12-02T10:00:00Z",
      }),
      makeLowStock({
        id: "p4",
        name: "Latest A",
        quantity: 1,
        updatedAt: "2026-12-02T10:00:00Z",
      }),
      makeLowStock({
        id: "p5",
        name: "Mid 1",
        quantity: 2,
        updatedAt: "2026-12-02T09:00:00Z",
      }),
      makeLowStock({
        id: "p6",
        name: "Mid 2 Alpha",
        quantity: 2,
        updatedAt: "2026-12-02T08:00:00Z",
      }),
      makeLowStock({
        id: "p7",
        name: "Mid 2 Beta",
        quantity: 2,
        updatedAt: "2026-12-02T08:00:00Z",
      }),
    ];

    const preview = getDashboardLowStockPreview(items);
    expect(DASHBOARD_LOW_STOCK_PREVIEW_LIMIT).toBe(5);
    expect(preview).toHaveLength(5);
    expect(preview.map((i) => i.id)).toEqual(["p4", "p3", "p5", "p6", "p7"]);
  });

  it("returns empty array when limit <= 0", () => {
    expect(getDashboardLowStockPreview([makeLowStock()], 0)).toEqual([]);
  });
});

describe("enrichOnlineLowStockItems", () => {
  it("excludes archived products and matches multiple variants of the same product with unique rowKeys", () => {
    const activeProducts: Product[] = [
      makeProduct({
        id: "sized-1",
        name: "Amaron Battery",
        sku: "AMR",
        quantity: 0,
        min_stock: 0,
        updated_at: "2026-11-30T10:00:00.000Z",
      }),
      makeProduct({
        id: "simple-1",
        name: "Oil Filter",
        sku: "OIL-1",
        size: "Standard",
        quantity: 1,
        min_stock: 5,
        updated_at: "2026-12-01T10:00:00.000Z",
      }),
      makeProduct({
        id: "archived-1",
        name: "Old Part",
        sku: "OLD",
        is_archived: true,
      }),
    ];

    const variants: LowStockVariantRow[] = [
      makeVariant({
        id: "v-70",
        product_id: "sized-1",
        size: "70Ah",
        sku: "AMR-70",
        quantity: 0,
        min_stock: 3,
        created_at: "2026-11-01T10:00:00.000Z",
      }),
      makeVariant({
        id: "v-100",
        product_id: "sized-1",
        size: "100Ah",
        sku: "AMR-100",
        quantity: 2,
        min_stock: 5,
        created_at: "2026-11-02T10:00:00.000Z",
      }),
    ];

    const levels: LowStockLevelRow[] = [
      {
        product_id: "sized-1",
        variant_id: "v-70",
        updated_at: "2026-12-02T11:00:00.000Z",
      },
      {
        product_id: "simple-1",
        variant_id: null,
        updated_at: "2026-12-02T14:00:00.000Z",
      },
    ];

    const rpcRows: LowStockProduct[] = [
      makeLowStock({
        id: "sized-1",
        name: "Amaron Battery — 70Ah",
        sku: "AMR-70",
        quantity: 0,
        min_stock: 3,
        room_id: "room-1",
        category: "Battery",
      }),
      makeLowStock({
        id: "sized-1",
        name: "Amaron Battery — 100Ah",
        sku: "AMR-100",
        quantity: 2,
        min_stock: 5,
        room_id: "room-1",
        category: "Battery",
      }),
      makeLowStock({
        id: "simple-1",
        name: "Oil Filter",
        sku: "OIL-1",
        quantity: 1,
        min_stock: 5,
        room_id: "room-1",
        category: "Filter",
      }),
      makeLowStock({
        id: "archived-1",
        name: "Old Part",
        sku: "OLD",
        quantity: 0,
        min_stock: 2,
      }),
    ];

    const enriched = enrichOnlineLowStockItems({
      rpcRows,
      activeProducts,
      variants,
      levels,
      variantsLoaded: true,
    });

    expect(enriched).toHaveLength(3);
    expect(enriched[0]).toMatchObject({
      id: "sized-1",
      variantId: "v-70",
      hasVariants: true,
      baseName: "Amaron Battery",
      size: "70Ah",
      rowKey: "sized-1:v-70",
      updatedAt: "2026-12-02T11:00:00.000Z",
    });
    expect(enriched[1]).toMatchObject({
      id: "sized-1",
      variantId: "v-100",
      hasVariants: true,
      baseName: "Amaron Battery",
      size: "100Ah",
      rowKey: "sized-1:v-100",
      updatedAt: "2026-11-30T10:00:00.000Z",
    });
    expect(enriched[2]).toMatchObject({
      id: "simple-1",
      variantId: null,
      hasVariants: false,
      baseName: "Oil Filter",
      size: "Standard",
      rowKey: "simple-1:simple",
      updatedAt: "2026-12-02T14:00:00.000Z",
    });

    const keys = enriched.map((item, i) => lowStockRowKey(item, i));
    expect(new Set(keys).size).toBe(3);
  });

  it("falls back safely when variantsLoaded is false", () => {
    const activeProducts = [
      makeProduct({ id: "sized-1", name: "Battery", sku: "BAT" }),
      makeProduct({ id: "simple-1", name: "Wiper", sku: "WIP" }),
    ];
    const rpcRows = [
      makeLowStock({ id: "sized-1", name: "Battery — 70Ah", sku: "BAT-70" }),
      makeLowStock({ id: "simple-1", name: "Wiper", sku: "WIP" }),
    ];

    const enriched = enrichOnlineLowStockItems({
      rpcRows,
      activeProducts,
      variants: [],
      levels: [],
      variantsLoaded: false,
    });

    expect(enriched[0].hasVariants).toBe(true);
    expect(enriched[0].variantId).toBeNull();
    expect(enriched[1].hasVariants).toBe(false);
  });
});

describe("buildLocalLowStockItems", () => {
  it("evaluates variant products per variant, ignores 0-qty parents and archived products", () => {
    const products: Product[] = [
      makeProduct({
        id: "sized-1",
        name: "Tire",
        sku: "TIR",
        quantity: 0,
        min_stock: 0, // parent has 0 <= 0, must NOT emit a parent row
      }),
      makeProduct({
        id: "simple-low",
        name: "Spark Plug",
        sku: "SPK",
        quantity: 2,
        min_stock: 5,
      }),
      makeProduct({
        id: "simple-ok",
        name: "Coolant",
        sku: "COO",
        quantity: 10,
        min_stock: 3,
      }),
      makeProduct({
        id: "archived",
        name: "Archived Tire",
        sku: "ARC",
        quantity: 0,
        min_stock: 5,
        is_archived: true,
      }),
    ];

    const variants: LowStockVariantRow[] = [
      makeVariant({
        id: "v-low",
        product_id: "sized-1",
        size: "205/55R16",
        sku: "TIR-205",
        quantity: 0,
        min_stock: 4,
      }),
      makeVariant({
        id: "v-ok",
        product_id: "sized-1",
        size: "225/45R17",
        sku: "TIR-225",
        quantity: 8,
        min_stock: 4,
      }),
    ];

    const levels: LowStockLevelRow[] = [
      {
        product_id: "sized-1",
        variant_id: "v-low",
        updated_at: "2026-12-02T12:00:00.000Z",
      },
    ];

    const result = buildLocalLowStockItems({ products, variants, levels });
    expect(result).toHaveLength(2);
    expect(result[0]).toMatchObject({
      id: "sized-1",
      name: "Tire — 205/55R16",
      variantId: "v-low",
      hasVariants: true,
      quantity: 0,
      updatedAt: "2026-12-02T12:00:00.000Z",
    });
    expect(result[1]).toMatchObject({
      id: "simple-low",
      name: "Spark Plug",
      variantId: null,
      hasVariants: false,
      quantity: 2,
    });
  });
});

describe("filterLowStockItems, sortLowStockItems, countLowStockBreakdown", () => {
  const roomMap = new Map([
    ["room-1", "Front Store"],
    ["room-2", "Warehouse"],
  ]);

  const sample: LowStockProduct[] = [
    makeLowStock({
      id: "a",
      name: "Air Filter",
      sku: "AIR-1",
      quantity: 0,
      min_stock: 6,
      room_id: "room-1",
      category: "Filter",
      updatedAt: "2026-12-01T10:00:00Z",
    }),
    makeLowStock({
      id: "b",
      name: "Brake Pad",
      sku: "BRK-2",
      quantity: 2,
      min_stock: 10,
      room_id: "room-2",
      category: "Brake",
      updatedAt: "2026-12-02T10:00:00Z",
    }),
    makeLowStock({
      id: "c",
      name: "Coolant",
      sku: "CLN-3",
      quantity: 1,
      min_stock: 3,
      room_id: "room-1",
      category: "Fluid",
      updatedAt: "2026-12-02T08:00:00Z",
    }),
  ];

  it("counts out of stock and running low breakdown", () => {
    expect(countLowStockBreakdown(sample)).toEqual({
      total: 3,
      outOfStock: 1,
      runningLow: 2,
    });
  });

  it("filters by status, room, category, and search query including room name", () => {
    expect(
      filterLowStockItems(sample, { status: "out" }).map((i) => i.id),
    ).toEqual(["a"]);
    expect(
      filterLowStockItems(sample, { status: "low" }).map((i) => i.id),
    ).toEqual(["b", "c"]);
    expect(
      filterLowStockItems(sample, { roomId: "room-2" }).map((i) => i.id),
    ).toEqual(["b"]);
    expect(
      filterLowStockItems(sample, { category: "Fluid" }).map((i) => i.id),
    ).toEqual(["c"]);
    expect(
      filterLowStockItems(sample, { search: "warehouse", roomMap }).map(
        (i) => i.id,
      ),
    ).toEqual(["b"]);
    expect(
      filterLowStockItems(sample, { search: "cln-3" }).map((i) => i.id),
    ).toEqual(["c"]);
  });

  it("sorts across all 4 sort modes", () => {
    expect(sortLowStockItems(sample, "recent").map((i) => i.id)).toEqual([
      "b",
      "c",
      "a",
    ]);
    expect(sortLowStockItems(sample, "qty-asc").map((i) => i.id)).toEqual([
      "a",
      "c",
      "b",
    ]);
    expect(sortLowStockItems(sample, "deficit-desc").map((i) => i.id)).toEqual([
      "b",
      "a",
      "c",
    ]);
    expect(sortLowStockItems(sample, "name-asc").map((i) => i.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });
});
