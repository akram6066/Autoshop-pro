import { describe, expect, it } from "vitest";
import { getNairobiMonthBounds, NAIROBI_TIMEZONE } from "@/lib/time/nairobi";

describe("getNairobiMonthBounds (Africa/Nairobi UTC+3)", () => {
  it("computes exact UTC ISO boundaries for a mid-month Nairobi date", () => {
    // 2026-11-19 12:00:00 EAT = 2026-11-19T09:00:00.000Z
    const bounds = getNairobiMonthBounds(new Date("2026-11-19T09:00:00.000Z"));
    expect(bounds).toEqual({
      monthStartIso: "2026-10-31T21:00:00.000Z",
      nextMonthStartIso: "2026-11-30T21:00:00.000Z",
      monthKey: "2026-11",
      timezone: NAIROBI_TIMEZONE,
    });
  });

  it("handles the exact UTC+3 midnight month rollover boundary", () => {
    // 1 second before Nairobi midnight on Nov 1 -> still October!
    const octLastSec = getNairobiMonthBounds(
      new Date("2026-10-31T20:59:59.000Z"),
    );
    expect(octLastSec.monthKey).toBe("2026-10");
    expect(octLastSec.monthStartIso).toBe("2026-09-30T21:00:00.000Z");
    expect(octLastSec.nextMonthStartIso).toBe("2026-10-31T21:00:00.000Z");

    // Exact Nairobi midnight on Nov 1 -> November!
    const novFirstSec = getNairobiMonthBounds(
      new Date("2026-10-31T21:00:00.000Z"),
    );
    expect(novFirstSec.monthKey).toBe("2026-11");
    expect(novFirstSec.monthStartIso).toBe("2026-10-31T21:00:00.000Z");
    expect(novFirstSec.nextMonthStartIso).toBe("2026-11-30T21:00:00.000Z");
  });

  it("handles year rollover (December -> January) in Nairobi time", () => {
    const dec = getNairobiMonthBounds(new Date("2026-12-31T20:59:59.000Z"));
    expect(dec.monthKey).toBe("2026-12");
    expect(dec.nextMonthStartIso).toBe("2026-12-31T21:00:00.000Z");

    const jan = getNairobiMonthBounds(new Date("2026-12-31T21:00:00.000Z"));
    expect(jan.monthKey).toBe("2027-01");
    expect(jan.monthStartIso).toBe("2026-12-31T21:00:00.000Z");
    expect(jan.nextMonthStartIso).toBe("2027-01-31T21:00:00.000Z");
  });

  it("handles leap year February (2028) correctly", () => {
    const leapFeb = getNairobiMonthBounds(new Date("2028-02-29T10:00:00.000Z"));
    expect(leapFeb.monthKey).toBe("2028-02");
    expect(leapFeb.monthStartIso).toBe("2028-01-31T21:00:00.000Z");
    expect(leapFeb.nextMonthStartIso).toBe("2028-02-29T21:00:00.000Z");
  });
});
