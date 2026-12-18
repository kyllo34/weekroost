import { describe, expect, it } from "vitest";

import {
  isoWeekOfWeekStart,
  isoWeeksInSeason,
  isoYearOfWeekStart,
  isTuesdayStart,
  seasonForDate,
  seasonStartWeek,
  seasonWeekStarts,
} from "./weeks";

/**
 * Unit tests for the week/season arithmetic (PLAN §12: Tuesday starts,
 * 53-week years, DST-safe math). These are the pure invariants the DB
 * constraints (`isodow = 2`) and the season filter (`isoyear`) mirror; the
 * grid service integration test cross-checks them against Postgres itself.
 */

describe("isTuesdayStart", () => {
  it("accepts canonical Tuesdays", () => {
    for (const w of ["2027-01-05", "2027-01-12", "2042-12-30", "2025-12-30"]) {
      expect(isTuesdayStart(w), w).toBe(true);
    }
  });

  it("rejects non-Tuesdays, malformed dates, and overflowing literals", () => {
    expect(isTuesdayStart("2027-01-06")).toBe(false); // Wednesday
    expect(isTuesdayStart("2027-01-04")).toBe(false); // Monday
    expect(isTuesdayStart("2027-02-30")).toBe(false); // no such date
    expect(isTuesdayStart("garbage")).toBe(false);
    expect(isTuesdayStart("")).toBe(false);
    expect(isTuesdayStart("2027-1-05")).toBe(false); // not zero-padded
  });
});

describe("isoYearOfWeekStart (the season of a week)", () => {
  it("a late-Dec week whose Thursday is in January belongs to the next season", () => {
    // 2042-12-30 is a Tuesday; its Thursday (2043-01-01) is in 2043.
    expect(isoYearOfWeekStart("2042-12-30")).toBe(2043);
    // The first week of season 2027 starts on 2027-01-05 (Thursday 01-07).
    expect(isoYearOfWeekStart("2027-01-05")).toBe(2027);
    // A mid-season week stays in its own year.
    expect(isoYearOfWeekStart("2042-06-03")).toBe(2042);
  });

  it("a season-start week in December still reports the season year", () => {
    // Season 2026 opens on Tue 2025-12-30 (Thursday 2026-01-01).
    expect(isoYearOfWeekStart("2025-12-30")).toBe(2026);
  });
});

describe("isoWeeksInSeason", () => {
  it("53-week seasons", () => {
    // ISO rule: Jan 1 is Thursday, or leap year starting on Wednesday.
    expect(isoWeeksInSeason(2020)).toBe(53); // leap, Jan 1 Wed
    expect(isoWeeksInSeason(2015)).toBe(53); // Jan 1 Thu
    expect(isoWeeksInSeason(2004)).toBe(53); // leap, Jan 1 Wed
    expect(isoWeeksInSeason(2026)).toBe(53); // Jan 1 Thu
    expect(isoWeeksInSeason(2043)).toBe(53); // Jan 1 Thu
  });

  it("52-week seasons", () => {
    expect(isoWeeksInSeason(2027)).toBe(52);
    expect(isoWeeksInSeason(2042)).toBe(52); // Jan 1 Wed, but not a leap year
    expect(isoWeeksInSeason(2025)).toBe(52);
  });
});

describe("seasonStartWeek", () => {
  it("returns the Tuesday of ISO week 1 (may be in the prior calendar year)", () => {
    expect(seasonStartWeek(2027)).toBe("2027-01-05");
    expect(seasonStartWeek(2026)).toBe("2025-12-30");
    expect(seasonStartWeek(2043)).toBe("2042-12-30");
    for (const year of [2020, 2026, 2027, 2042, 2043]) {
      expect(isTuesdayStart(seasonStartWeek(year)), `start of ${year}`).toBe(true);
    }
  });
});

describe("seasonWeekStarts", () => {
  it("produces the right count and every date is a canonical Tuesday of that season", () => {
    for (const season of [2020, 2026, 2027, 2042, 2043]) {
      const weeks = seasonWeekStarts(season);
      expect(weeks, `count for ${season}`).toHaveLength(isoWeeksInSeason(season));
      expect(weeks[0]).toBe(seasonStartWeek(season));
      for (const w of weeks) {
        expect(isTuesdayStart(w), `${season}/${w} is Tuesday`).toBe(true);
        expect(isoYearOfWeekStart(w), `${season}/${w} season`).toBe(season);
      }
    }
  });

  it("is contiguous 7-day steps, strictly ascending", () => {
    const weeks = seasonWeekStarts(2027);
    for (let i = 1; i < weeks.length; i += 1) {
      const prev = new Date(`${weeks[i - 1]}T00:00:00Z`).getTime();
      const cur = new Date(`${weeks[i]}T00:00:00Z`).getTime();
      expect(cur - prev).toBe(7 * 86_400_000);
    }
  });

  it("season 2027 begins on the fixture week 2027-01-05", () => {
    expect(seasonWeekStarts(2027)[0]).toBe("2027-01-05");
  });
});

describe("isoWeekOfWeekStart", () => {
  it("numbers weeks 1..N within the season", () => {
    expect(isoWeekOfWeekStart("2027-01-05")).toBe(1); // season 2027 week 1
    expect(isoWeekOfWeekStart("2027-01-12")).toBe(2);
    const weeks = seasonWeekStarts(2027);
    expect(isoWeekOfWeekStart(weeks[weeks.length - 1])).toBe(weeks.length);
  });
});

describe("seasonForDate", () => {
  it("maps a calendar date to its week's season (Thursday rule)", () => {
    // Thursday 2043-01-01 is in the season-2043 week that starts 2042-12-30.
    expect(seasonForDate(new Date("2043-01-01T00:00:00Z"))).toBe(2043);
    // Monday 2025-12-29 is the travel-gap day of the season-2026 week whose
    // Thursday is 2026-01-01 — the calendar year (2025) is not the season.
    expect(seasonForDate(new Date("2025-12-29T00:00:00Z"))).toBe(2026);
    // Monday 2027-01-04 closes the season-2026 week? No: its Thursday is
    // 2027-01-07, so it already belongs to season 2027 (week 1, Tue 01-05).
    expect(seasonForDate(new Date("2027-01-04T00:00:00Z"))).toBe(2027);
    expect(seasonForDate(new Date("2027-01-05T00:00:00Z"))).toBe(2027);
  });
});
