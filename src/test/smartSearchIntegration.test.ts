import { describe, it, expect } from "vitest";
import { matchProduct, searchTerms } from "@/lib/products/productSearch";
import {
  buildPickerOptions,
  filterPickerOptions,
} from "@/lib/purchasing/productPicker";
import { filterLowStockItems } from "@/lib/inventory/lowStock";
import type { ProductVariant } from "@/types/app";

const product = (name: string, over: Record<string, unknown> = {}) => ({
  name,
  sku: "",
  category: "Tyres",
  size: "",
  ...over,
});
const variant = (size: string, sku = ""): ProductVariant =>
  ({ id: size, product_id: "p", size, sku }) as unknown as ProductVariant;

describe("matchProduct (shared smart matcher)", () => {
  const michelin = product("Michelin Pilot Sport");
  const sizes = [variant("205/55R16", "MIC-205"), variant("225/45R17")];

  it("name and size in any order", () => {
    for (const q of [
      "michelin 205/55",
      "205/55 michelin",
      "16 pilot",
      "205 55 16 michelin",
    ]) {
      const r = matchProduct(searchTerms(q), michelin, sizes);
      expect(r.matches, q).toBe(true);
    }
  });

  it("narrows to the matching size", () => {
    const r = matchProduct(searchTerms("michelin 225"), michelin, sizes);
    expect(r.matchingVariants.map((v) => v.size)).toEqual(["225/45R17"]);
  });

  it("is strict unless fuzzy is asked for", () => {
    expect(matchProduct(searchTerms("mishelin"), michelin, sizes).matches).toBe(
      false,
    );
    expect(
      matchProduct(searchTerms("mishelin 205"), michelin, sizes, "", {
        fuzzy: true,
      }).matches,
    ).toBe(true);
  });

  it("matches accents and SKU punctuation", () => {
    expect(
      matchProduct(searchTerms("cafe"), product("Café Tyre", { sku: "TYR-01" }))
        .matches,
    ).toBe(true);
    expect(
      matchProduct(searchTerms("tyr01"), product("X", { sku: "TYR-01" }))
        .matches,
    ).toBe(true);
  });
});

describe("purchase product picker", () => {
  const options = buildPickerOptions(
    [
      {
        id: "a",
        name: "Michelin Pilot",
        sku: null,
        category: "Tyres",
        size: null,
      },
      {
        id: "b",
        name: "Bridgestone Turanza",
        sku: null,
        category: "Tyres",
        size: null,
      },
      {
        id: "c",
        name: "Copilot Wipers",
        sku: null,
        category: "Parts",
        size: null,
      },
    ],
    [
      { id: "v1", product_id: "a", size: "205/55R16", sku: "M1" },
      { id: "v2", product_id: "b", size: "195/65R15", sku: "B1" },
    ],
  );

  it("finds by size then name, in any order", () => {
    expect(
      filterPickerOptions(options, "205 55 michelin").map((o) => o.productId),
    ).toEqual(["a"]);
    expect(
      filterPickerOptions(options, "turanza 195").map((o) => o.productId),
    ).toEqual(["b"]);
  });

  it("puts names that start with the query first", () => {
    const out = filterPickerOptions(options, "pilot").map((o) => o.productId);
    expect(out[0]).toBe("a");
    expect(out).toContain("c");
  });

  it("tolerates a typo only when nothing matches exactly", () => {
    expect(
      filterPickerOptions(options, "bridgstone").map((o) => o.productId),
    ).toEqual(["b"]);
  });

  it("returns the first options for an empty query and honours the limit", () => {
    expect(filterPickerOptions(options, "", { limit: 2 })).toHaveLength(2);
  });
});

describe("low stock search", () => {
  const item = (over: Record<string, unknown>) =>
    ({
      name: "Tyre",
      baseName: "Tyre",
      sku: "",
      size: "",
      category: "Tyres",
      quantity: 1,
      room_id: null,
      ...over,
    }) as never;
  const items = [
    item({
      name: "Michelin Pilot 205/55R16",
      baseName: "Michelin Pilot",
      size: "205/55R16",
    }),
    item({
      name: "Bridgestone 195/65R15",
      baseName: "Bridgestone",
      size: "195/65R15",
    }),
  ];

  it("matches name and size together", () => {
    expect(filterLowStockItems(items, { search: "michelin 205" })).toHaveLength(
      1,
    );
    expect(
      filterLowStockItems(items, { search: "195 65 bridgestone" }),
    ).toHaveLength(1);
    expect(filterLowStockItems(items, { search: "michelin 195" })).toHaveLength(
      0,
    );
  });

  it("falls back to a typo-tolerant match", () => {
    expect(filterLowStockItems(items, { search: "mishelin" })).toHaveLength(1);
  });
});

describe("global search across shops", () => {
  const cat = (id: string, names: string[]) =>
    ({
      shop: { id },
      isActive: id === "a",
      products: names.map((name, i) => ({
        id: `${id}${i}`,
        name,
        sku: "",
        category: "Tyres",
        size: "",
      })),
      variantsByProduct: new Map(),
      roomMap: {},
    }) as never;

  it("uses the typo fallback only when NO shop has an exact match", async () => {
    const { searchCatalogs } =
      await import("@/components/shop/search/searchCatalog");
    const a = cat("a", ["Mishelin Special"]); // exact match for "mishelin"
    const b = cat("b", ["Michelin Pilot"]); // only a typo-match
    const exact = searchCatalogs([a, b], "mishelin");
    expect(exact.map((h) => h.product.name)).toEqual(["Mishelin Special"]);

    const onlyFuzzy = searchCatalogs(
      [cat("a", ["Bridgestone"]), b],
      "mishelin",
    );
    expect(onlyFuzzy.map((h) => h.product.name)).toEqual(["Michelin Pilot"]);
  });

  it("ranks the best match first across shops, ties keep shop order", async () => {
    const { searchCatalogs } =
      await import("@/components/shop/search/searchCatalog");
    const a = cat("a", ["Michelin Copilot Wipers"]);
    const b = cat("b", ["Pilot Sport"]);
    const out = searchCatalogs([a, b], "pilot").map((h) => h.product.name);
    expect(out[0]).toBe("Pilot Sport");
  });
});
