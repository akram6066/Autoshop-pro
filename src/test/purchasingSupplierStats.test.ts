import { describe, expect, it } from "vitest";
import { orderStats, type StatsPurchase } from "@/lib/purchasing/supplierStats";

const p = (
  status: StatsPurchase["status"],
  purchase_date: string | null,
  created_at = "2026-01-01T10:00:00Z",
): StatsPurchase => ({ status, purchase_date, created_at });

describe("orderStats", () => {
  it("counts only real orders, and reports drafts and cancelled separately", () => {
    const s = orderStats([
      p("received", "2026-10-01"),
      p("partial", "2026-11-01"),
      p("ordered", "2026-11-05"),
      p("cancelled", "2026-11-06"),
      p("draft", "2026-11-07"),
    ]);
    expect(s).toMatchObject({
      orders: 3,
      received: 1,
      waiting: 2,
      cancelled: 1,
      drafts: 1,
    });
  });
  it("first and last order ignore cancelled and draft ones, whatever the list order", () => {
    const s = orderStats([
      p("received", "2026-11-01"),
      p("cancelled", "2027-01-01"),
      p("received", "2026-09-15"),
      p("draft", "2027-02-01"),
    ]);
    expect(s.firstOrder).toBe("2026-09-15");
    expect(s.lastOrder).toBe("2026-11-01");
  });
  it("falls back to the created date when there is no purchase date", () => {
    expect(
      orderStats([p("received", null, "2026-08-02T23:00:00Z")]).lastOrder,
    ).toBe("2026-08-02");
  });
  it("is empty and null for a supplier with no real orders", () => {
    expect(orderStats([])).toMatchObject({
      orders: 0,
      firstOrder: null,
      lastOrder: null,
    });
    expect(orderStats([p("draft", null)]).orders).toBe(0);
  });
});
