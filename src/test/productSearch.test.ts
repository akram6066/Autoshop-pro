import { describe, expect, it } from "vitest";
import { matchProduct, searchTerms } from "@/lib/products/productSearch";
import type { ProductVariant } from "@/types/app";

const tyre = {
  name: "Michelin Pilot Sport 4",
  sku: "MPS4",
  category: "Tyres",
  size: null,
};
const v = (size: string, sku: string | null = null): ProductVariant => ({
  id: size,
  product_id: "p",
  size,
  sku,
  price: 1,
  quantity: 1,
  min_stock: 0,
  created_at: "",
});
const variants = [
  v("205/55R16", "MPS4-2055516"),
  v("225/45R17", "MPS4-2254517"),
];
const hit = (q: string, p = tyre, vs = variants, extra = "") =>
  matchProduct(searchTerms(q), p, vs, extra).matches;

describe("product search", () => {
  it("empty query matches everything", () => expect(hit("")).toBe(true));

  it("name only, size only, sku only", () => {
    expect(hit("michelin")).toBe(true);
    expect(hit("205/55")).toBe(true);
    expect(hit("MPS4-2254517")).toBe(true);
  });

  it("name + size in either order", () => {
    expect(hit("michelin 205/55")).toBe(true);
    expect(hit("205/55 michelin")).toBe(true);
    expect(hit("pilot 225/45")).toBe(true);
  });

  it("every word must match: a size that does not exist narrows to nothing", () => {
    expect(hit("michelin 195/65")).toBe(false);
    expect(hit("bridgestone")).toBe(false);
  });

  it("name + size must belong to the SAME size line, not two different ones", () => {
    const r = matchProduct(searchTerms("205/55 225/45"), tyre, variants);
    expect(r.matches).toBe(false);
  });

  it("returns only the sizes that match", () => {
    const r = matchProduct(searchTerms("michelin 225"), tyre, variants);
    expect(r.matchingVariants.map((x) => x.size)).toEqual(["225/45R17"]);
  });

  it("ignores size punctuation and spacing", () => {
    expect(hit("205 55 16")).toBe(true);
    expect(hit("20555r16")).toBe(true);
    expect(hit("michelin 205-55r16")).toBe(true);
  });

  it("is case-insensitive", () => expect(hit("MICHELIN pilot")).toBe(true));

  it("products without sizes match on their own sku and size field", () => {
    const battery = {
      name: "Amaron",
      sku: "AM-55",
      category: "Batteries",
      size: "55AH",
    };
    expect(hit("amaron 55ah", battery, [])).toBe(true);
    expect(hit("am-55", battery, [])).toBe(true);
    expect(hit("amaron 70ah", battery, [])).toBe(false);
  });

  it("location / extra text is searchable", () => {
    expect(hit("michelin warehouse", tyre, variants, "Warehouse")).toBe(true);
  });

  it("a one-character term does not match through punctuation-stripping", () => {
    expect(hit("m/")).toBe(false);
  });
});
