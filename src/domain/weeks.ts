/**
 * Week/season date arithmetic (PLAN §3, §5) — pure, no DB, no clock.
 *
 * The canonical week is Tuesday → Monday; `week_start` is always a Tuesday
 * (the schema enforces `extract(isodow from week_start) = 2`). A "season" is an
 * ISO year: a Tuesday-start week belongs to the ISO year of the Thursday in
 * that week, so a week that starts in late December but whose Thursday falls in
 * January belongs to the NEXT season — the same rule the allocations service
 * season filter uses (`extract(isoyear from week_start)`).
 *
 * All arithmetic is in UTC so no host-local timezone drift can move a week
 * across a day boundary (PLAN §12: DST-safe week math).
 */

/** ISO weekday for a UTC date: Monday = 1 … Sunday = 7. */
function isoDay(date: Date): number {
  return ((date.getUTCDay() + 6) % 7) + 1;
}

/** Date offset in UTC days (never via local-time addDays, which DST breaks). */
function addDays(date: Date, days: number): Date {
  return new Date(
    Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + days),
  );
}

/** Parse a canonical `YYYY-MM-DD` as UTC midnight (no local drift). */
function parse(weekStart: string): Date {
  return new Date(`${weekStart}T00:00:00Z`);
}

/** Render a UTC date back to `YYYY-MM-DD`. */
function format(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

/**
 * True when `value` is an exact canonical week start: a well-formed ISO
 * calendar date that is a Tuesday. The round-trip rejects overflowing
 * literals (e.g. "2027-02-30") and non-Tuesdays alike.
 */
export function isTuesdayStart(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = parse(value);
  if (Number.isNaN(date.getTime()) || !date.toISOString().startsWith(value)) {
    return false;
  }
  return date.getUTCDay() === 2;
}

/** The season (ISO year) a `week_start` belongs to, via its week's Thursday. */
export function isoYearOfWeekStart(weekStart: string): number {
  const date = parse(weekStart);
  // Thursday of the week containing `date` defines the ISO year.
  return addDays(date, 4 - isoDay(date)).getUTCFullYear();
}

/** The ISO week number (1..53) a `week_start` belongs to within its season. */
export function isoWeekOfWeekStart(weekStart: string): number {
  const date = parse(weekStart);
  const thursday = addDays(date, 4 - isoDay(date));
  const seasonYear = thursday.getUTCFullYear();
  const seasonStart = parse(seasonStartWeek(seasonYear));
  return Math.round(
    (thursday.getTime() - seasonStart.getTime()) / (7 * 86_400_000),
  ) + 1;
}

/**
 * Number of ISO weeks in a season (52 or 53). A season has 53 weeks exactly
 * when its Jan 1 is a Thursday, or it is a leap year whose Jan 1 is a
 * Wednesday — the standard ISO-8601 rule.
 */
export function isoWeeksInSeason(seasonYear: number): 52 | 53 {
  const jan1Day = new Date(Date.UTC(seasonYear, 0, 1)).getUTCDay();
  const startsThursday = jan1Day === 4;
  const leapStartsWednesday = jan1Day === 3 && isLeapYear(seasonYear);
  return startsThursday || leapStartsWednesday ? 53 : 52;
}

/**
 * The first canonical week start (a Tuesday) of the given season: the Tuesday
 * of ISO week 1, where week 1 is the week containing the season's first
 * Thursday (equivalently, the week containing Jan 4). This can be a date in
 * the prior calendar year.
 */
export function seasonStartWeek(seasonYear: number): string {
  const jan4 = new Date(Date.UTC(seasonYear, 0, 4));
  const monday = addDays(jan4, 1 - isoDay(jan4));
  return format(addDays(monday, 1)); // Tuesday of that week
}

/**
 * Every canonical week start belonging to the season, in ascending order.
 * Each returned date has `isoYearOfWeekStart(date) === seasonYear` (the
 * invariant the DB season filter enforces) and is a Tuesday.
 */
export function seasonWeekStarts(seasonYear: number): string[] {
  const count = isoWeeksInSeason(seasonYear);
  const first = parse(seasonStartWeek(seasonYear));
  return Array.from({ length: count }, (_, i) =>
    format(addDays(first, 7 * i)),
  );
}

/**
 * The season containing a calendar date (the ISO year of its week's Thursday).
 * Callers supply the date; the module never reads a clock, so the pure layer
 * stays deterministic and testable.
 */
export function seasonForDate(date: Date): number {
  return addDays(date, 4 - isoDay(date)).getUTCFullYear();
}
