import { describe, it, expect } from "vitest";
import {
  LEDGER_GROUPS,
  isShrinkage,
  localDayKey,
  sanitizeSearchTerm,
  typesForGroup,
} from "@/app/(shop)/stock-ledger/_lib/ledgerFilters";
import { filterNav, NAV } from "@/lib/nav";

describe("stock ledger filters", () => {
  it("ALL applies no type filter; other groups map to the right types", () => {
    expect(typesForGroup("ALL")).toBeNull();
    expect(typesForGroup("OUT")).toEqual(["SALE", "SALE_VOID"]);
    expect(typesForGroup("TRANSFER")).toEqual(["TRANSFER_OUT", "TRANSFER_IN"]);
    expect(typesForGroup("ADJUST")).toContain("DAMAGE");
    expect(typesForGroup("IN")).toContain("RECEIVE");
  });

  it("every selectable group has a label and a type mapping", () => {
    for (const g of LEDGER_GROUPS) {
      if (g.id !== "ALL")
        expect(typesForGroup(g.id)?.length).toBeGreaterThan(0);
    }
  });

  it("every movement type belongs to exactly one non-ALL group", () => {
    const all = LEDGER_GROUPS.filter((g) => g.id !== "ALL").flatMap(
      (g) => typesForGroup(g.id) ?? [],
    );
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(13);
  });

  it("sanitizes search terms so filter syntax cannot be injected", () => {
    expect(sanitizeSearchTerm("brake),shop_id.eq.x")).toBe(
      "brake shop id.eq.x",
    );
    expect(sanitizeSearchTerm("  50%  *pad\\ ")).toBe("50 pad");
    expect(sanitizeSearchTerm("205/55-R16")).toBe("205/55-R16");
    expect(sanitizeSearchTerm("x".repeat(200))).toHaveLength(60);
  });

  it("groups by LOCAL day, not the UTC date", () => {
    const local = new Date(2026, 11, 6, 1, 30); // 01:30 local on 6 Dec
    expect(localDayKey(local.toISOString())).toBe("2026-12-06");
  });

  it("flags only loss-type movements as shrinkage", () => {
    expect(isShrinkage("DAMAGE")).toBe(true);
    expect(isShrinkage("LOSS")).toBe(true);
    expect(isShrinkage("ADJUSTMENT_OUT")).toBe(true);
    expect(isShrinkage("SALE")).toBe(false);
    expect(isShrinkage("TRANSFER_OUT")).toBe(false);
  });
});

describe("sidebar: Stock Ledger entry", () => {
  const inventory = (role: string | null) =>
    filterNav(NAV, { role, isPaidPlan: true, shopCount: 1 }).find(
      (i) => i.id === "inventory",
    );

  it("owners see Products, Stock Ledger, Stock Alerts, Transfers, Purchases", () => {
    expect(inventory("owner")?.children?.map((c) => c.label)).toEqual([
      "Products",
      "Stock Ledger",
      "Stock Alerts",
      "Transfers",
      "Purchases",
    ]);
  });

  it("staff keep Transfers and also get the Stock Ledger (no Purchases)", () => {
    expect(inventory("staff")?.children?.map((c) => c.label)).toEqual([
      "Products",
      "Stock Ledger",
      "Stock Alerts",
      "Transfers",
    ]);
  });
});
