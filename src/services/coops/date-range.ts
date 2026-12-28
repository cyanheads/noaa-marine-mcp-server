/**
 * @fileoverview Strict calendar-date range validation shared by the CO-OPS date tools
 *   (tide predictions, water level, monthly means, currents), the verification-lag window
 *   rule the verified-product tools share, the rule for a window that starts after the
 *   station's current date, and US daylight-saving clock-change helpers for `lst_ldt` series.
 * @module services/coops/date-range
 *
 * The tools accept each date as `YYYYMMDD` or `YYYY-MM-DD`; CO-OPS takes `YYYYMMDD`. The
 * hyphens are stripped here, once, so calendar validation, the span, and the request the
 * service sends all read the same compact date — while every rejection names the date the
 * caller actually sent.
 *
 * `new Date(...)` silently normalizes impossible calendar dates (20250231 → Mar 3,
 * month 00/13 rolls the year), so a bad date reaches CO-OPS and returns HTTP 400 —
 * which the tools then mislabel as `station_not_found`. This validator rejects those
 * locally before any upstream call, and rejects reversed ranges (begin after end).
 * It deliberately does not enforce a maximum span: each tool keeps its own limit
 * (365 days for tide predictions, 31 or 365 for currents by interval, 31 to 3,655 for water
 * level by interval, 73,000 for monthly means).
 */

/** Parsed range plus its span in whole days (both endpoints at midnight UTC). */
export interface CoopsDateRange {
  begin: Date;
  /** `begin_date` as CO-OPS takes it, `YYYYMMDD`. */
  beginDate: string;
  end: Date;
  /** `end_date` as CO-OPS takes it, `YYYYMMDD`. */
  endDate: string;
  /** Whole-day span from begin to end (end − begin). */
  spanDays: number;
}

/** Validation outcome — a valid range, or a message naming the offending date as given. */
export type CoopsDateRangeResult = ({ ok: true } & CoopsDateRange) | { ok: false; error: string };

/** The two accepted spellings of one calendar date, shared by the tool input schemas. */
export const COOPS_DATE_FORM = /^(\d{8}|\d{4}-\d{2}-\d{2})$/;

/**
 * Strictly parse a `YYYYMMDD` string into a midnight-UTC Date, rejecting any value
 * that `Date` would normalize (Feb 31, month 00/13, day 00). Returns null on any
 * malformed or impossible input.
 */
function parseYyyymmdd(s: string): Date | null {
  if (!/^\d{8}$/.test(s)) return null;
  const year = Number(s.slice(0, 4));
  const month = Number(s.slice(4, 6));
  const day = Number(s.slice(6, 8));
  const date = new Date(Date.UTC(year, month - 1, day));
  // Reconstruct and compare — a normalized (rolled-over) date won't round-trip.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

/**
 * Reads either accepted spelling into its compact `YYYYMMDD` form and the calendar date it
 * names. Null for any other string, and for a date the calendar does not have.
 */
function parseCalendarDate(s: string): { compact: string; date: Date } | null {
  if (!COOPS_DATE_FORM.test(s)) return null;
  const compact = s.replaceAll('-', '');
  const date = parseYyyymmdd(compact);
  return date ? { compact, date } : null;
}

/**
 * Whether a window ending on `end` can still be waiting for CO-OPS verification.
 *
 * CO-OPS verifies its coarser products monthly, for the prior month, and answers an unverified
 * window with the same `may not be offered at this station at the requested time` sentence it
 * sends for a window before the station's record begins. The window's end is what separates
 * the two: one ending on or after the first day of the prior month (UTC) may not be verified
 * yet, and any earlier one had its chance to be. `now` is injectable so the boundary is testable.
 */
export function awaitsVerification(end: Date, now: Date = new Date()): boolean {
  const priorMonthStart = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  return end.getTime() >= priorMonthStart;
}

/** The zones CO-OPS reads a request's dates in: UTC, local standard, local standard/daylight. */
export type CoopsTimeZone = 'gmt' | 'lst' | 'lst_ldt';

/** A station's clock as its catalog row publishes it. */
export interface StationClock {
  /** Whether the station keeps daylight time (`observedst`). */
  observesDst: boolean;
  /** Standard-time offset from UTC in hours (`timezonecorr`). */
  utcOffsetHours: number;
}

/**
 * The offsets no station's local date falls outside: CO-OPS gauges run from UTC−11 to UTC+12,
 * plus a daylight hour, and the bounds keep a margin past both ends.
 */
const WESTMOST_OFFSET_HOURS = -12;
const EASTMOST_OFFSET_HOURS = 14;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Uniform US DST rules took effect under the Uniform Time Act in 1967. */
const FIRST_UNIFORM_DST_MS = Date.UTC(1967, 0, 1);

/** Matches a CO-OPS local timestamp inside the skipped spring 02:00 hour (`YYYY-MM-DD 02:MM`). */
const SPRING_DST_SKIPPED_HOUR_PATTERN = /^(\d{4}-\d{2}-\d{2}) 02:[0-5]\d(?::[0-5]\d)?$/;

const NY_SHORT_OFFSET_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  timeZoneName: 'shortOffset',
});

/** UTC offset in minutes for `America/New_York` at `utcMs` (e.g. -300 for EST, -240 for EDT). */
function nyUtcOffsetMinutes(utcMs: number): number {
  const part = NY_SHORT_OFFSET_FORMAT.formatToParts(new Date(utcMs)).find(
    (entry) => entry.type === 'timeZoneName',
  )?.value;
  if (!part || part === 'GMT') return 0;
  const match = /^GMT([+-])(\d{1,2})(?::(\d{2}))?$/.exec(part);
  if (!match) return 0;
  const sign = match[1] === '-' ? -1 : 1;
  return sign * (Number(match[2]) * 60 + Number(match[3] ?? 0));
}

/** `A`, `A and B`, `A, B, and C`. */
function joinAnd(items: readonly string[]): string {
  if (items.length <= 2) return items.join(' and ');
  return `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`;
}

/** US daylight-saving clock-change dates inside a requested range, as `YYYY-MM-DD`. */
export interface DstClockChangeDates {
  /** Clock-back dates (25-hour days where CO-OPS omits the first 01:00 hour under `lst_ldt`). */
  autumn: string[];
  /** Clock-forward dates (23-hour days where CO-OPS pads `02:00`–`02:59` with blank rows). */
  spring: string[];
}

/**
 * All US DST clock-change dates (`YYYY-MM-DD`) in `[beginCompact, endCompact]` from 1967 onward,
 * detected from `America/New_York` UTC-offset shifts via `Intl.DateTimeFormat`. Accepts either
 * `YYYYMMDD` or `YYYY-MM-DD`; returns empty arrays for invalid, reversed, or pre-1967 ranges.
 */
export function dstClockChangeDates(beginCompact: string, endCompact: string): DstClockChangeDates {
  const begin = parseCalendarDate(beginCompact);
  const end = parseCalendarDate(endCompact);
  const autumn: string[] = [];
  const spring: string[] = [];
  if (!begin || !end || begin.date.getTime() > end.date.getTime()) {
    return { autumn, spring };
  }

  const endMs = end.date.getTime();
  if (endMs < FIRST_UNIFORM_DST_MS) {
    return { autumn, spring };
  }

  const startMs = Math.max(begin.date.getTime(), FIRST_UNIFORM_DST_MS);
  // Compare 12:00 UTC (07:00 EST / 08:00 EDT) across consecutive calendar days: US transitions
  // happen at 02:00 local time, cleanly between the prior day's noon UTC and this day's noon UTC.
  let prevOffset = nyUtcOffsetMinutes(startMs - DAY_MS + 12 * HOUR_MS);
  for (let ms = startMs; ms <= endMs; ms += DAY_MS) {
    const offset = nyUtcOffsetMinutes(ms + 12 * HOUR_MS);
    if (offset !== prevOffset) {
      const isoDate = new Date(ms).toISOString().slice(0, 10);
      if (offset > prevOffset) spring.push(isoDate);
      else autumn.push(isoDate);
      prevOffset = offset;
    }
  }
  return { autumn, spring };
}

/**
 * Whether a CO-OPS local timestamp (`YYYY-MM-DD HH:MM`) falls inside the skipped `02:00`–`02:59`
 * hour on one of `springDates` (`YYYY-MM-DD`).
 */
export function isSpringDstSkippedHour(
  timestamp: string,
  springDates: ReadonlySet<string>,
): boolean {
  if (springDates.size === 0) return false;
  const match = SPRING_DST_SKIPPED_HOUR_PATTERN.exec(timestamp);
  return match?.[1] !== undefined && springDates.has(match[1]);
}

/**
 * Shared caller-facing notice for `lst_ldt` ranges that cross one or more autumn clock-back dates.
 * Returns an empty string when `autumnDates` is empty or `observedst === false`. When
 * `observedst === null` (station metadata omitted it or could not be read), words the omission
 * conditionally so a non-DST station is not misstated.
 */
export function autumnDstNotice(
  autumnDates: readonly string[],
  observedst: boolean | null,
): string {
  if (autumnDates.length === 0 || observedst === false) return '';
  const multiple = autumnDates.length > 1;
  const dates = joinAnd(autumnDates);
  const datePhrase = multiple
    ? `daylight-saving clock-back dates ${dates}`
    : `daylight-saving clock-back date ${dates}`;
  const perDate = multiple ? ' on each date' : '';
  const dayPhrase = multiple ? '25-hour days' : '25-hour day';
  if (observedst === true) {
    return `This range includes ${datePhrase}; under time_zone="lst_ldt", CO-OPS omits the first (daylight-time) 01:00 hour from the returned rows${perDate}. Request time_zone="gmt" for the full ${dayPhrase}.`;
  }
  return `This range includes ${datePhrase}; if this station keeps daylight time, CO-OPS omits the first (daylight-time) 01:00 hour from time_zone="lst_ldt" rows${perDate}. Request time_zone="gmt" for the full ${dayPhrase}.`;
}

/** The calendar date `offsetHours` from UTC at `now`, as midnight UTC on that date. */
function dateAtOffset(now: Date, offsetHours: number): number {
  const shifted = new Date(now.getTime() + offsetHours * HOUR_MS);
  return Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
}

/**
 * Whether a window beginning on `begin` starts after the station's current date, in the zone
 * CO-OPS reads the request's dates in — so it cannot hold an observation yet.
 *
 * Under `gmt` that is the UTC date, exactly. Under `lst` and `lst_ldt` it is the station's local
 * date, which runs up to a day either side of UTC, so the station's clock is read only where
 * stations disagree: a `begin` on or before the date at UTC−12 has arrived everywhere, and one
 * after the date at UTC+14 has arrived nowhere. Between them the clock is the station's standard
 * offset, plus an hour under `lst_ldt` where it keeps daylight time — applied year-round, so it
 * can only place the local date later than it is. A missing clock falls back to the UTC+14 bound,
 * which inside that band never refuses. The rule therefore never refuses a window that can hold
 * data; a near-midnight window or an unknown station is left to CO-OPS to answer.
 *
 * `now` is injectable so the boundaries are testable.
 */
export async function beginsAfterStationDate(
  begin: Date,
  timeZone: CoopsTimeZone,
  stationClock: () => Promise<StationClock | undefined>,
  now: Date = new Date(),
): Promise<boolean> {
  const beginsAfter = (offsetHours: number) => begin.getTime() > dateAtOffset(now, offsetHours);
  if (timeZone === 'gmt') return beginsAfter(0);
  if (!beginsAfter(WESTMOST_OFFSET_HOURS)) return false;
  if (beginsAfter(EASTMOST_OFFSET_HOURS)) return true;
  const clock = await stationClock();
  if (!clock) return false;
  const daylightHours = timeZone === 'lst_ldt' && clock.observesDst ? 1 : 0;
  return beginsAfter(clock.utcOffsetHours + daylightHours);
}

/**
 * Validate a CO-OPS `begin_date`/`end_date` pair, each as `YYYYMMDD` or `YYYY-MM-DD`. On
 * success returns the parsed dates, the compact strings to send CO-OPS, and the span in
 * days; on failure returns an actionable message naming the impossible or reversed date
 * exactly as it was given.
 */
export function validateCoopsDateRange(beginDate: string, endDate: string): CoopsDateRangeResult {
  const begin = parseCalendarDate(beginDate);
  if (!begin) {
    return { ok: false, error: `begin_date "${beginDate}" is not a real calendar date.` };
  }
  const end = parseCalendarDate(endDate);
  if (!end) {
    return { ok: false, error: `end_date "${endDate}" is not a real calendar date.` };
  }
  if (begin.date.getTime() > end.date.getTime()) {
    return {
      ok: false,
      error: `begin_date "${beginDate}" is after end_date "${endDate}" — provide the earlier date first.`,
    };
  }
  const spanDays = (end.date.getTime() - begin.date.getTime()) / (1000 * 60 * 60 * 24);
  return {
    ok: true,
    begin: begin.date,
    beginDate: begin.compact,
    end: end.date,
    endDate: end.compact,
    spanDays,
  };
}
