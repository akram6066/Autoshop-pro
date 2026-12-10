import { describe, it, expect } from "vitest";
import { resolveCategoryName } from "@/lib/products/category";

const cats = [{ name: "Tyres" }, { name: "Batteries" }];

describe("resolveCategoryName", () => {
  it("a brand-new name stays as typed (trimmed) and does not exist", () => {
    const r = resolveCategoryName("  Wipers ", cats);
    expect(r).toEqual({ typed: "Wipers", existing: undefined, name: "Wipers" });
  });

  it("matches an existing category ignoring case and uses its spelling", () => {
    const r = resolveCategoryName("tyres", cats);
    expect(r.existing).toBe(cats[0]);
    expect(r.name).toBe("Tyres");
    expect(resolveCategoryName("  BATTERIES  ", cats).name).toBe("Batteries");
  });

  it("nothing typed resolves to nothing", () => {
    expect(resolveCategoryName("   ", cats)).toEqual({
      typed: "",
      existing: undefined,
      name: "",
    });
  });

  it("works with no categories yet", () => {
    expect(resolveCategoryName("First", []).name).toBe("First");
  });
});
