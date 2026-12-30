/**
 * @fileoverview CO-OPS Data Products API High Tide Flooding (HTF) endpoints, Zod schemas,
 * year-range resolution, annual filtering, partial-year monthly coverage parsing,
 * meteorological-year outlook selection, and decadal projection flattening.
 * @module services/coops/flood-days
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

const HTF_BASE_URL = 'https://api.tidesandcurrents.noaa.gov/dpapi/prod/webapi/htf';

/** Annual high-tide flooding counts per station (`?station={id}&application=...`). */
export const HTF_ANNUAL_URL = `${HTF_BASE_URL}/htf_annual.json`;

/** Monthly high-tide flooding counts per station and year (`?station={id}&year={year}&application=...`). */
export const HTF_MONTHLY_URL = `${HTF_BASE_URL}/htf_monthly.json`;

/** Meteorological-year (May–April) annual high-tide flooding outlook per station. */
export const HTF_OUTLOOK_URL = `${HTF_BASE_URL}/htf_met_year_annual_outlook.json`;

/** Decadal high-tide flooding projections (2020–2100) across five SLR scenarios. */
export const HTF_PROJECTION_DECADAL_URL = `${HTF_BASE_URL}/htf_projection_decadal.json`;

/** Per-attempt timeout for the primary `htf_annual.json` fetch (retried via `withRetry`). */
export const HTF_PRIMARY_TIMEOUT_MS = 20_000;

/**
 * Single-request deadline for optional HTF side reads (`monthly`, `outlook`, and `projections`),
 * headers and body together, with no retry. Runs only after `htf_annual.json` confirms non-empty
 * coverage.
 */
export const HTF_OPTIONAL_BUDGET_MS = 5_000;

/** High-tide flooding severity levels published in decadal projections, in canonical order. */
export const HTF_PROJECTION_SEVERITIES = ['minor', 'moderate', 'major'] as const;

/** A decadal projection severity bucket. */
export type HtfProjectionSeverity = (typeof HTF_PROJECTION_SEVERITIES)[number];

/** One parsed annual high-tide flooding row, cached without the clock-dependent `year_to_date`. */
export interface AnnualFloodRow {
  major_days: number | null;
  minor_days: number | null;
  missing_days: number | null;
  moderate_days: number | null;
  percent_complete: number | null;
  year: number;
}

/** One annual high-tide flooding row returned by `noaa_marine_get_flood_days`. */
export interface AnnualFloodYearEntry extends AnnualFloodRow {
  through_month?: number;
  year_to_date?: true;
}

/** Outcome of reading a station's monthly HTF coverage for one calendar year from CO-OPS DPAPI. */
export type HtfMonthlyCoverageRead =
  { kind: 'ok'; maxMonth: number } | { kind: 'empty' } | { kind: 'failed'; throttled: boolean };

/** Deterministic HTTP 200 monthly coverage outcomes cached per `(station, year)` for 6 hours. */
export type HtfMonthlyCachedOutcome = Exclude<HtfMonthlyCoverageRead, { kind: 'failed' }>;

/** Validated and ascending-sorted annual HTF payload cached per station. */
export interface ParsedAnnualFloodData {
  publishedEndYear: number | null;
  publishedStartYear: number | null;
  rows: readonly AnnualFloodRow[];
  stationId: string;
  stationName?: string;
}

/** Latest published meteorological-year (May–April) high-tide flooding outlook for a station. */
export interface HtfAnnualOutlook {
  high_days: number;
  issued_date: string;
  low_days: number;
  met_year: number;
  method?: string;
}

/** Outcome of reading a station's annual HTF outlook from CO-OPS DPAPI. */
export type HtfOutlookRead =
  | { kind: 'ok'; outlook: HtfAnnualOutlook }
  | { kind: 'empty' }
  | { kind: 'failed'; throttled: boolean };

/** Deterministic HTTP 200 outlook outcomes cached per station for 6 hours. */
export type HtfOutlookCachedOutcome = Exclude<HtfOutlookRead, { kind: 'failed' }>;

/** One flattened decadal projection row (`severity` × `decade`) across the five SLR scenarios. */
export interface HtfDecadalProjection {
  decade: number;
  high: number | null;
  int_high: number | null;
  int_low: number | null;
  intermediate: number | null;
  low: number | null;
  severity: HtfProjectionSeverity;
  source?: string;
}

/** Outcome of reading a station's decadal HTF projections from CO-OPS DPAPI. */
export type HtfProjectionsRead =
  | { kind: 'ok'; projections: readonly HtfDecadalProjection[] }
  | { kind: 'empty' }
  | { kind: 'failed'; throttled: boolean };

/** Deterministic HTTP 200 decadal projection outcomes cached per station for 6 hours. */
export type HtfProjectionsCachedOutcome = Exclude<HtfProjectionsRead, { kind: 'failed' }>;

/** Resolved inclusive calendar-year range, or a local validation error before any CO-OPS call. */
export type FloodYearRangeResult =
  | {
      beginYear: number;
      currentUtcYear: number;
      endYear: number;
      ok: true;
    }
  | {
      error: string;
      ok: false;
    };

/**
 * Resolves optional `begin_year` and `end_year` inputs against `currentUtcYear` (UTC):
 * - both omitted → `currentUtcYear - 9` .. `currentUtcYear`
 * - only `begin_year` → `begin_year` .. `currentUtcYear`
 * - only `end_year` → `end_year - 9` .. `end_year`
 * - both given → `begin_year` .. `end_year`
 *
 * Rejects `beginYear > endYear` locally without capping `end_year` at `currentUtcYear`.
 */
export function resolveFloodYearRange(
  beginYearInput: number | undefined,
  endYearInput: number | undefined,
  currentUtcYear: number = new Date().getUTCFullYear(),
): FloodYearRangeResult {
  const endYear = endYearInput ?? currentUtcYear;
  const beginYear = beginYearInput ?? endYear - 9;

  if (beginYear > endYear) {
    const endDetail =
      endYearInput === undefined
        ? `defaulted end_year (${endYear}, current UTC year) — pass an explicit end_year >= ${beginYear}`
        : `end_year (${endYear})`;
    return {
      ok: false,
      error: `Invalid year range: begin_year (${beginYear}) is after ${endDetail}.`,
    };
  }

  return { ok: true, beginYear, endYear, currentUtcYear };
}

function nonBlank(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseJsonBody(text: string, label: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    throw serviceUnavailable(`The CO-OPS ${label} response was not JSON.`, undefined, {
      cause: err,
    });
  }
}

const annualRowSchema = z.object({
  stnId: z.string(),
  stnName: z.string().nullish(),
  year: z.number().int(),
  minCount: z.number().int().nullish(),
  modCount: z.number().int().nullish(),
  majCount: z.number().int().nullish(),
  nanCount: z.number().int().nullish(),
  percent_completeness: z.number().finite().nullish(),
});

const annualEnvelopeSchema = z.object({
  count: z.number().optional(),
  AnnualFloodCount: z.array(z.unknown()),
});

/**
 * Parses and validates an `htf_annual.json` HTTP 200 body.
 *
 * Preserves null counts and null completeness values without fabricating zeros, sorts rows
 * ascending by `year`, and throws `ServiceUnavailable` on invalid JSON, wrong envelope/row shape,
 * or station ID mismatch (schema failures marked `retryable: false`).
 */
export function parseAnnualFloodCounts(
  text: string,
  expectedStationId: string,
): ParsedAnnualFloodData {
  const body = parseJsonBody(text, 'annual high-tide flooding');

  const envelope = annualEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw serviceUnavailable(
      'The CO-OPS annual high-tide flooding response did not have the expected shape.',
      { retryable: false },
    );
  }

  const expectedUpper = expectedStationId.trim().toUpperCase();
  const rows: AnnualFloodRow[] = [];
  let stationName: string | undefined;

  for (const raw of envelope.data.AnnualFloodCount) {
    const parsed = annualRowSchema.safeParse(raw);
    if (!parsed.success) {
      throw serviceUnavailable(
        'A row in the CO-OPS annual high-tide flooding response could not be parsed.',
        { retryable: false },
      );
    }
    if (parsed.data.stnId.trim().toUpperCase() !== expectedUpper) {
      throw serviceUnavailable(
        `CO-OPS annual high-tide flooding response returned station ${parsed.data.stnId.trim()} instead of requested ${expectedStationId}.`,
        { retryable: false },
      );
    }
    if (stationName === undefined) {
      stationName = nonBlank(parsed.data.stnName);
    }
    rows.push({
      year: parsed.data.year,
      minor_days: parsed.data.minCount ?? null,
      moderate_days: parsed.data.modCount ?? null,
      major_days: parsed.data.majCount ?? null,
      missing_days: parsed.data.nanCount ?? null,
      percent_complete: parsed.data.percent_completeness ?? null,
    });
  }

  rows.sort((a, b) => a.year - b.year);
  const first = rows[0];
  const last = rows.at(-1);

  return {
    stationId: expectedStationId,
    ...(stationName !== undefined ? { stationName } : {}),
    rows,
    publishedStartYear: first?.year ?? null,
    publishedEndYear: last?.year ?? null,
  };
}

/**
 * Identifies calendar years in `rows` that may still be partial in CO-OPS's monthly HTF pipeline
 * and warrant an `htf_monthly.json?year={year}` coverage check:
 * - `currentUtcYear` (always checked when present), and
 * - `currentUtcYear - 1` when `currentUtcMonth <= 4` (early-year lag before Nov–Dec are processed)
 *   or when it is still the station's latest published year (`year === publishedEndYear`).
 *
 * Historical-only windows return an empty array (zero monthly requests).
 */
export function selectPartialCoverageCandidateYears(
  rows: readonly AnnualFloodRow[],
  publishedEndYear: number | null,
  currentUtcYear: number,
  currentUtcMonth: number,
): number[] {
  const candidates: number[] = [];
  for (const row of rows) {
    if (
      (row.year === currentUtcYear ||
        (row.year === currentUtcYear - 1 &&
          (currentUtcMonth <= 4 || row.year === publishedEndYear))) &&
      !candidates.includes(row.year)
    ) {
      candidates.push(row.year);
    }
  }
  return candidates;
}

/**
 * Filters parsed annual rows to `[beginYear, endYear]` ascending and attaches partial-year
 * markers (`year_to_date` and `through_month`):
 * - Verified monthly coverage (`{ kind: 'ok', maxMonth }`): sets `year_to_date: true` and
 *   `through_month: maxMonth` when `maxMonth < 12`, and omits both when `maxMonth === 12`.
 * - Unverified/omitted monthly coverage: sets `year_to_date: true` (without `through_month`) only
 *   on `currentUtcYear`, omitting both on all other years.
 */
export function selectAnnualFloodYears(
  data: ParsedAnnualFloodData,
  beginYear: number,
  endYear: number,
  currentUtcYear: number,
  monthlyCoverage?: ReadonlyMap<number, HtfMonthlyCoverageRead>,
): AnnualFloodYearEntry[] {
  const selected: AnnualFloodYearEntry[] = [];
  for (const row of data.rows) {
    if (row.year < beginYear || row.year > endYear) continue;
    const coverage = monthlyCoverage?.get(row.year);
    if (coverage?.kind === 'ok') {
      selected.push(
        coverage.maxMonth < 12
          ? { ...row, year_to_date: true as const, through_month: coverage.maxMonth }
          : { ...row },
      );
    } else {
      selected.push({
        ...row,
        ...(row.year === currentUtcYear ? { year_to_date: true as const } : {}),
      });
    }
  }
  return selected;
}

const monthlyRowSchema = z.object({
  stnId: z.string(),
  year: z.number().int(),
  month: z.number().int().min(1).max(12),
});

const monthlyEnvelopeSchema = z.object({
  count: z.number().optional(),
  MonthlyFloodCount: z.array(z.unknown()),
});

/**
 * Parses and validates an `htf_monthly.json?station={id}&year={year}` HTTP 200 body and returns
 * the maximum calendar month (`1..12`) present across rows.
 *
 * Returns `{ kind: 'empty' }` when `MonthlyFloodCount` is empty; throws `ServiceUnavailable` on
 * malformed JSON/envelope/rows or station/year mismatch so operational failures remain uncached.
 */
export function parseHtfMonthlyCoverage(
  text: string,
  expectedStationId: string,
  expectedYear: number,
): HtfMonthlyCachedOutcome {
  const body = parseJsonBody(text, 'HTF monthly coverage');

  const envelope = monthlyEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw serviceUnavailable(
      'The CO-OPS HTF monthly coverage response did not have the expected shape.',
    );
  }

  const rawRows = envelope.data.MonthlyFloodCount;
  if (rawRows.length === 0) {
    return { kind: 'empty' };
  }

  const expectedUpper = expectedStationId.trim().toUpperCase();
  let maxMonth = 0;

  for (const raw of rawRows) {
    const parsed = monthlyRowSchema.safeParse(raw);
    if (!parsed.success) {
      throw serviceUnavailable(
        'A row in the CO-OPS HTF monthly coverage response could not be parsed.',
      );
    }
    if (parsed.data.stnId.trim().toUpperCase() !== expectedUpper) {
      throw serviceUnavailable(
        `CO-OPS HTF monthly coverage response returned station ${parsed.data.stnId.trim()} instead of requested ${expectedStationId}.`,
      );
    }
    if (parsed.data.year !== expectedYear) {
      throw serviceUnavailable(
        `CO-OPS HTF monthly coverage response returned year ${parsed.data.year} instead of requested ${expectedYear}.`,
      );
    }
    if (parsed.data.month > maxMonth) {
      maxMonth = parsed.data.month;
    }
  }

  return { kind: 'ok', maxMonth };
}

const outlookRowSchema = z.object({
  stnId: z.string(),
  metYear: z.number().int(),
  lowConf: z.number().finite().nullish(),
  highConf: z.number().finite().nullish(),
  projectDate: z.string().nullish(),
  projectMethod: z.string().nullish(),
});

const outlookEnvelopeSchema = z.object({
  count: z.number().optional(),
  MetYearAnnualOutlook: z.array(z.unknown()),
});

/**
 * Parses and validates an `htf_met_year_annual_outlook.json` HTTP 200 body and selects the
 * latest outlook by maximum `metYear` (tie-breaking on later `projectDate`).
 *
 * Skips blank placeholder rows where `lowConf`, `highConf`, and trimmed `projectDate` are all
 * absent/null/blank after validating `stnId` and `metYear`. Returns `{ kind: 'empty' }` when
 * `MetYearAnnualOutlook` is empty or contains only blank placeholder rows; throws
 * `ServiceUnavailable` on malformed JSON, partially populated/type-invalid rows, or station ID
 * mismatch so operational failures remain uncached.
 */
export function parseHtfAnnualOutlook(
  text: string,
  expectedStationId: string,
): HtfOutlookCachedOutcome {
  const body = parseJsonBody(text, 'HTF annual outlook');

  const envelope = outlookEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw serviceUnavailable(
      'The CO-OPS HTF annual outlook response did not have the expected shape.',
    );
  }

  const rawRows = envelope.data.MetYearAnnualOutlook;
  if (rawRows.length === 0) {
    return { kind: 'empty' };
  }

  const expectedUpper = expectedStationId.trim().toUpperCase();
  let latest: HtfAnnualOutlook | undefined;

  for (const raw of rawRows) {
    const parsed = outlookRowSchema.safeParse(raw);
    if (!parsed.success) {
      throw serviceUnavailable(
        'A row in the CO-OPS HTF annual outlook response could not be parsed.',
      );
    }
    if (parsed.data.stnId.trim().toUpperCase() !== expectedUpper) {
      throw serviceUnavailable(
        `CO-OPS HTF annual outlook response returned station ${parsed.data.stnId.trim()} instead of requested ${expectedStationId}.`,
      );
    }

    const issuedDate = nonBlank(parsed.data.projectDate);
    const lowConf = parsed.data.lowConf ?? undefined;
    const highConf = parsed.data.highConf ?? undefined;
    if (lowConf === undefined && highConf === undefined && issuedDate === undefined) {
      continue;
    }
    if (lowConf === undefined || highConf === undefined || issuedDate === undefined) {
      throw serviceUnavailable(
        'A row in the CO-OPS HTF annual outlook response could not be parsed.',
      );
    }

    const method = nonBlank(parsed.data.projectMethod);
    const candidate: HtfAnnualOutlook = {
      met_year: parsed.data.metYear,
      low_days: lowConf,
      high_days: highConf,
      issued_date: issuedDate,
      ...(method !== undefined ? { method } : {}),
    };

    if (
      latest === undefined ||
      candidate.met_year > latest.met_year ||
      (candidate.met_year === latest.met_year && candidate.issued_date > latest.issued_date)
    ) {
      latest = candidate;
    }
  }

  return latest ? { kind: 'ok', outlook: latest } : { kind: 'empty' };
}

const decadalRowSchema = z.object({
  decade: z.number().int(),
  low: z.number().finite().nullish(),
  intLow: z.number().finite().nullish(),
  intermediate: z.number().finite().nullish(),
  intHigh: z.number().finite().nullish(),
  high: z.number().finite().nullish(),
  source: z.string().nullish(),
});

const decadalGroupSchema = z.object({
  minor: z.array(z.unknown()).nullish(),
  moderate: z.array(z.unknown()).nullish(),
  major: z.array(z.unknown()).nullish(),
});

const decadalEnvelopeSchema = z.object({
  count: z.number().optional(),
  stnId: z.string().nullish(),
  DecadalProjection: z.array(z.unknown()),
});

/**
 * Parses and validates an `htf_projection_decadal.json` HTTP 200 body and flattens the
 * 1-element `DecadalProjection` severity wrapper into ascending-decade rows grouped by
 * `minor`, `moderate`, then `major`.
 *
 * Returns `{ kind: 'empty' }` when no projection rows are present; throws `ServiceUnavailable`
 * on malformed JSON/rows or station ID mismatch so operational failures remain uncached.
 */
export function parseHtfDecadalProjections(
  text: string,
  expectedStationId: string,
): HtfProjectionsCachedOutcome {
  const body = parseJsonBody(text, 'HTF decadal projections');

  const envelope = decadalEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw serviceUnavailable(
      'The CO-OPS HTF decadal projections response did not have the expected shape.',
    );
  }

  const expectedUpper = expectedStationId.trim().toUpperCase();
  const envelopeStation = nonBlank(envelope.data.stnId);
  if (envelopeStation !== undefined && envelopeStation.toUpperCase() !== expectedUpper) {
    throw serviceUnavailable(
      `CO-OPS HTF decadal projections response returned station ${envelopeStation} instead of requested ${expectedStationId}.`,
    );
  }

  if (envelope.data.DecadalProjection.length === 0) {
    return { kind: 'empty' };
  }

  const buckets: Record<HtfProjectionSeverity, HtfDecadalProjection[]> = {
    minor: [],
    moderate: [],
    major: [],
  };

  for (const rawGroup of envelope.data.DecadalProjection) {
    const group = decadalGroupSchema.safeParse(rawGroup);
    if (!group.success) {
      throw serviceUnavailable(
        'A severity group in the CO-OPS HTF decadal projections response could not be parsed.',
      );
    }

    for (const severity of HTF_PROJECTION_SEVERITIES) {
      const rawRows = group.data[severity];
      if (!rawRows) continue;
      for (const rawRow of rawRows) {
        const parsed = decadalRowSchema.safeParse(rawRow);
        if (!parsed.success) {
          throw serviceUnavailable(
            `A ${severity} row in the CO-OPS HTF decadal projections response could not be parsed.`,
          );
        }
        const source = nonBlank(parsed.data.source);
        buckets[severity].push({
          severity,
          decade: parsed.data.decade,
          low: parsed.data.low ?? null,
          int_low: parsed.data.intLow ?? null,
          intermediate: parsed.data.intermediate ?? null,
          int_high: parsed.data.intHigh ?? null,
          high: parsed.data.high ?? null,
          ...(source !== undefined ? { source } : {}),
        });
      }
    }
  }

  const projections: HtfDecadalProjection[] = [];
  for (const severity of HTF_PROJECTION_SEVERITIES) {
    buckets[severity].sort((a, b) => a.decade - b.decade);
    projections.push(...buckets[severity]);
  }

  return projections.length > 0 ? { kind: 'ok', projections } : { kind: 'empty' };
}
