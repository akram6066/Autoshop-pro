import { describe, expect, it } from "vitest";
import { chargeKes, perMonthKes } from "@/lib/subscription/pricing";

describe("chargeKes", () => {
  it("monthly is the list price", () => {
    expect(chargeKes(1000, 20, "monthly")).toBe(1000);
  });

  it("annual is 12 months less the discount", () => {
    expect(chargeKes(1000, 20, "annual")).toBe(9600);
    expect(chargeKes(2500, 20, "annual")).toBe(24000);
  });

  it("rounds once, on the annual total (the amount the phone is asked for)", () => {
    // 1250 at 15% is 1062.5/month: rounding the month first would show 12,756, the charge is 12,750.
    expect(chargeKes(1250, 15, "annual")).toBe(12750);
  });

  it("a missing or invalid discount means no discount, never an implicit default", () => {
    expect(chargeKes(1000, null, "annual")).toBe(12000);
    expect(chargeKes(1000, undefined, "annual")).toBe(12000);
    expect(chargeKes(1000, Number.NaN, "annual")).toBe(12000);
  });

  it("clamps the discount to 0-100%", () => {
    expect(chargeKes(1000, -50, "annual")).toBe(12000);
    expect(chargeKes(1000, 250, "annual")).toBe(0);
  });

  it("free or invalid prices are 0", () => {
    expect(chargeKes(0, 20, "annual")).toBe(0);
    expect(chargeKes(-5, 20, "monthly")).toBe(0);
  });

  it("treats any non-annual cycle as monthly", () => {
    expect(chargeKes(1000, 20, "weekly")).toBe(1000);
  });
});

describe("perMonthKes (display only)", () => {
  it("spreads the annual charge over 12 months", () => {
    expect(perMonthKes(1000, 20, "annual")).toBe(800);
    expect(perMonthKes(1000, 20, "monthly")).toBe(1000);
    expect(perMonthKes(0, 20, "annual")).toBe(0);
  });
});
