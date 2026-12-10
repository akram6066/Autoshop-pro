import { describe, expect, it } from "vitest";
import {
  buildPickerOptions,
  filterPickerOptions,
  findAnyDuplicate,
  findDuplicateLine,
  optionKey,
  type PickerProduct,
  type PickerVariant,
} from "@/lib/purchasing/productPicker";

const P = (
  id: string,
  name: string,
  extra: Partial<PickerProduct> = {},
): PickerProduct => ({
  id,
  name,
  sku: `SKU-${id}`,
  category: "Tyres",
  size: null,
  is_archived: false,
  ...extra,
});
const V = (
  id: string,
  product_id: string,
  size: string,
  sku: string | null = null,
): PickerVariant => ({
  id,
  product_id,
  size,
  sku,
});

const products = [
  P("p1", "Bridgestone Turanza"),
  P("p2", "Michelin Primacy"),
  P("p3", "Exide Battery", { category: "Batteries", size: "NS60" }),
  P("p4", "Old Tyre", { is_archived: true }),
];
const variants = [
  V("v1", "p1", "205/55R16"),
  V("v2", "p1", "195/65R15", "BT-195"),
  V("v3", "p2", "205/55R16"),
];
const options = buildPickerOptions(products, variants);

describe("buildPickerOptions", () => {
  it("offers one option per size for sized products and one for plain products", () => {
    expect(options.map((o) => o.key)).toEqual([
      "p1|v1",
      "p1|v2",
      "p2|v3",
      "p3|",
      "p4|",
    ]);
  });
  it("a size option sets both product and size", () => {
    const o = options.find((x) => x.key === "p1|v2")!;
    expect(o.productId).toBe("p1");
    expect(o.variantId).toBe("v2");
    expect(o.detail).toBe("195/65R15 · BT-195");
  });
});

describe("filterPickerOptions", () => {
  it("returns everything (up to the limit) for an empty query, never archived ones", () => {
    expect(filterPickerOptions(options, "").map((o) => o.key)).toEqual([
      "p1|v1",
      "p1|v2",
      "p2|v3",
      "p3|",
    ]);
    expect(filterPickerOptions(options, "", { limit: 2 })).toHaveLength(2);
  });
  it("narrows by several terms across name, size and sku", () => {
    expect(
      filterPickerOptions(options, "michelin 205/55").map((o) => o.key),
    ).toEqual(["p2|v3"]);
    expect(filterPickerOptions(options, "205/55").map((o) => o.key)).toEqual([
      "p1|v1",
      "p2|v3",
    ]);
    expect(filterPickerOptions(options, "bt-195").map((o) => o.key)).toEqual([
      "p1|v2",
    ]);
    expect(filterPickerOptions(options, "ns60").map((o) => o.key)).toEqual([
      "p3|",
    ]);
  });
  it("is case and spacing insensitive and returns nothing for no match", () => {
    expect(
      filterPickerOptions(options, "  BRIDGESTONE   turanza "),
    ).toHaveLength(2);
    expect(filterPickerOptions(options, "zzz")).toEqual([]);
  });
  it("keeps an archived product only when it is already chosen on the line", () => {
    expect(filterPickerOptions(options, "old")).toEqual([]);
    expect(
      filterPickerOptions(options, "old", { keepKey: "p4|" }).map((o) => o.key),
    ).toEqual(["p4|"]);
  });
});

describe("duplicate lines", () => {
  const lines = [
    { key: "a", product_id: "p1", variant_id: "v1" },
    { key: "b", product_id: "p3", variant_id: "" },
    { key: "c", product_id: "", variant_id: "" },
  ];
  it("finds the other line holding the same product and size (1-based)", () => {
    expect(findDuplicateLine(lines, "p1", "v1", "c")).toBe(1);
    expect(findDuplicateLine(lines, "p3", null, "c")).toBe(2); // "" and null are the same
    expect(findDuplicateLine(lines, "p1", "v2", "c")).toBeNull(); // another size is fine
  });
  it("ignores the line being edited and empty lines", () => {
    expect(findDuplicateLine(lines, "p1", "v1", "a")).toBeNull();
    expect(findDuplicateLine(lines, "", "", "a")).toBeNull();
  });
  it("findAnyDuplicate reports the first repeated pair, or null", () => {
    expect(findAnyDuplicate(lines)).toBeNull();
    expect(
      findAnyDuplicate([
        ...lines,
        { key: "d", product_id: "p3", variant_id: "" },
      ]),
    ).toEqual({ first: 2, second: 4 });
  });
  it("optionKey treats a missing size as empty", () => {
    expect(optionKey("p", undefined)).toBe("p|");
    expect(optionKey("p", null)).toBe("p|");
  });
});
