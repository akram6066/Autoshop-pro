/**
 * Date-range filter for the admin dashboard (today / 7d / 30d / 90d / custom). Pure.
 * Days are Nairobi days (UTC+3, no daylight saving), the same boundary billing uses.
 */

export const RANGE_PRESETS = ["today", "7d", "30d", "90d"] as const;
export type RangePreset = (typeof RANGE_PRESETS)[number];

export const RANGE_LABELS: Record<RangePreset | "custom", string> = {
  today: "Today",
  "7d": "7 days",
  "30d": "30 days",
  "90d": "90 days",
  custom: "Custom",
};

const EAT_OFFSET_MS = 3 * 3_600_000;
const DAY_MS = 86_400_000;
/** Longest custom range accepted (keeps the aggregate queries bounded). */
export const MAX_RANGE_DAYS = 731;

export interface ResolvedRange {
  key: RangePreset | "custom";
  from: Date;
  to: Date;
}

/** Start of the Nairobi day containing `at`, as a UTC instant. */
export function startOfNairobiDay(at: Date): Date {
  const shifted = at.getTime() + EAT_OFFSET_MS;
  return new Date(Math.floor(shifted / DAY_MS) * DAY_MS - EAT_OFFSET_MS);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

function parseDay(value: string | undefined): Date | null {
  if (!value || !ISO_DAY.test(value)) return null;
  const d = new Date(`${value}T00:00:00+03:00`);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Unknown or invalid input falls back to the last 30 days, never throws. */
export function resolveRange(
  input: { range?: string; from?: string; to?: string },
  now: Date = new Date(),
): ResolvedRange {
  const today = startOfNairobiDay(now);

  if (input.range === "custom") {
    const from = parseDay(input.from);
    const toDay = parseDay(input.to);
    if (from && toDay && toDay >= from) {
      const to = new Date(
        Math.min(toDay.getTime() + DAY_MS - 1, now.getTime()),
      );
      const spanDays = (to.getTime() - from.getTime()) / DAY_MS;
      if (to >= from && spanDays <= MAX_RANGE_DAYS) {
        return { key: "custom", from, to };
      }
    }
  }

  switch (input.range) {
    case "today":
      return { key: "today", from: today, to: now };
    case "7d":
      return {
        key: "7d",
        from: new Date(today.getTime() - 6 * DAY_MS),
        to: now,
      };
    case "90d":
      return {
        key: "90d",
        from: new Date(today.getTime() - 89 * DAY_MS),
        to: now,
      };
    default:
      return {
        key: "30d",
        from: new Date(today.getTime() - 29 * DAY_MS),
        to: now,
      };
  }
}
