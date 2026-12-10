/**
 * Canonical Africa/Nairobi (EAT, UTC+3) calendar-month helpers.
 *
 * Kenya does not observe Daylight Saving Time, so Africa/Nairobi is a fixed
 * UTC+03:00 offset year-round. Using this module everywhere ensures PostgreSQL
 * (`public.nairobi_month_start()`), Next.js APIs, Dashboard counters, Settings
 * meters, and POS UI always agree on monthly sales quota boundaries regardless
 * of the browser or server's local timezone.
 */

export const NAIROBI_TIMEZONE = "Africa/Nairobi" as const;
const NAIROBI_OFFSET_MS = 3 * 60 * 60 * 1000;

export interface NairobiMonthBounds {
  /** Inclusive start of the current Nairobi calendar month in UTC ISO-8601. */
  monthStartIso: string;
  /** Exclusive start of the next Nairobi calendar month in UTC ISO-8601. */
  nextMonthStartIso: string;
  /** Canonical YYYY-MM key in Africa/Nairobi time (e.g. "2026-11"). */
  monthKey: string;
  /** Always "Africa/Nairobi". */
  timezone: typeof NAIROBI_TIMEZONE;
}

/**
 * Returns the exact [monthStart, nextMonthStart) boundaries for the calendar
 * month containing `date` in Africa/Nairobi (UTC+3).
 */
export function getNairobiMonthBounds(
  date: Date = new Date(),
): NairobiMonthBounds {
  const nairobiShifted = new Date(date.getTime() + NAIROBI_OFFSET_MS);
  const year = nairobiShifted.getUTCFullYear();
  const monthIndex = nairobiShifted.getUTCMonth(); // 0..11

  const startUtcMs =
    Date.UTC(year, monthIndex, 1, 0, 0, 0, 0) - NAIROBI_OFFSET_MS;
  const nextMonthStartUtcMs =
    Date.UTC(year, monthIndex + 1, 1, 0, 0, 0, 0) - NAIROBI_OFFSET_MS;

  const monthStr = String(monthIndex + 1).padStart(2, "0");

  return {
    monthStartIso: new Date(startUtcMs).toISOString(),
    nextMonthStartIso: new Date(nextMonthStartUtcMs).toISOString(),
    monthKey: `${year}-${monthStr}`,
    timezone: NAIROBI_TIMEZONE,
  };
}
