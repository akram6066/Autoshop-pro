import { describe, expect, it } from "vitest";
import { resolveRange, startOfNairobiDay } from "@/lib/admin/dateRange";
import {
  annualRecurringRevenue,
  monthlyRecurringRevenue,
  percent,
} from "@/lib/admin/revenue";

// 2026-12-09 22:30 UTC is already 2026-12-10 01:30 in Nairobi.
const NOW = new Date("2026-12-09T22:30:00Z");

describe("resolveRange", () => {
  it("days start at Nairobi midnight", () => {
    expect(startOfNairobiDay(NOW).toISOString()).toBe(
      "2026-12-09T21:00:00.000Z",
    );
  });

  it("today / 7d / 30d / 90d", () => {
    expect(resolveRange({ range: "today" }, NOW).from.toISOString()).toBe(
      "2026-12-09T21:00:00.000Z",
    );
    expect(resolveRange({ range: "7d" }, NOW).from.toISOString()).toBe(
      "2026-12-03T21:00:00.000Z",
    );
    expect(resolveRange({ range: "30d" }, NOW).key).toBe("30d");
    expect(resolveRange({ range: "90d" }, NOW).from.toISOString()).toBe(
      "2026-09-11T21:00:00.000Z",
    );
  });

  it("unknown or missing range falls back to 30 days", () => {
    expect(resolveRange({}, NOW).key).toBe("30d");
    expect(resolveRange({ range: "forever" }, NOW).key).toBe("30d");
  });

  it("custom range uses the dates, and the end day is inclusive", () => {
    const r = resolveRange(
      { range: "custom", from: "2026-11-01", to: "2026-11-30" },
      NOW,
    );
    expect(r.key).toBe("custom");
    expect(r.from.toISOString()).toBe("2026-10-31T21:00:00.000Z");
    expect(r.to.toISOString()).toBe("2026-11-30T20:59:59.999Z");
  });

  it("custom range in the future is clipped to now", () => {
    const r = resolveRange(
      { range: "custom", from: "2026-12-01", to: "2027-06-01" },
      NOW,
    );
    expect(r.to.getTime()).toBe(NOW.getTime());
  });

  it("invalid custom input falls back instead of throwing", () => {
    for (const bad of [
      { range: "custom" },
      { range: "custom", from: "nope", to: "2026-11-30" },
      { range: "custom", from: "2026-12-05", to: "2026-12-01" },
      { range: "custom", from: "2020-01-01", to: "2026-12-01" }, // longer than the cap
    ]) {
      expect(resolveRange(bad, NOW).key).toBe("30d");
    }
  });
});

describe("recurring revenue", () => {
  const rows = [
    { price_kes: 1000, discount_pct: 20, cycle: "monthly", count: 3 },
    { price_kes: 1000, discount_pct: 20, cycle: "annual", count: 2 }, // 800 / month
    { price_kes: 2500, discount_pct: 20, cycle: "monthly", count: 1 },
  ];

  it("MRR counts annual subscribers at their discounted per-month price", () => {
    expect(monthlyRecurringRevenue(rows)).toBe(3 * 1000 + 2 * 800 + 2500);
  });

  it("ARR is MRR x 12", () => {
    expect(annualRecurringRevenue(rows)).toBe(
      monthlyRecurringRevenue(rows) * 12,
    );
  });

  it("no paying subscribers means zero, not NaN", () => {
    expect(monthlyRecurringRevenue([])).toBe(0);
  });

  it("percent is null without a base", () => {
    expect(percent(1, 0)).toBeNull();
    expect(percent(1, 4)).toBe(25);
  });
});
