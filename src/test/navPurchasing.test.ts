import { describe, expect, it } from "vitest";
import { filterNav, NAV } from "@/lib/nav";

const labels = (ctx: Parameters<typeof filterNav>[1]) =>
  filterNav(NAV, ctx).flatMap((i) => [
    i.label,
    ...(i.children ?? []).map((c) => c.label),
  ]);

describe("nav: purchasing switch", () => {
  const owner = { role: "owner", isPaidPlan: true, shopCount: 1 };

  it("shows Purchases and Suppliers to an owner when purchasing is on or the setting is unknown", () => {
    for (const ctx of [owner, { ...owner, purchasingEnabled: true }]) {
      const l = labels(ctx);
      expect(l).toContain("Purchases");
      expect(l).toContain("Suppliers");
    }
  });

  it("hides them when the owner turned purchasing off, and keeps Inventory, POS and Customers", () => {
    const l = labels({ ...owner, purchasingEnabled: false });
    expect(l).not.toContain("Purchases");
    expect(l).not.toContain("Suppliers");
    expect(l).toEqual(
      expect.arrayContaining(["POS", "Products", "Stock Ledger", "Customers"]),
    );
  });

  it("staff never see them either way", () => {
    for (const purchasingEnabled of [true, false]) {
      const l = labels({
        role: "staff",
        isPaidPlan: true,
        shopCount: 1,
        purchasingEnabled,
      });
      expect(l).not.toContain("Purchases");
      expect(l).not.toContain("Suppliers");
    }
  });
});
