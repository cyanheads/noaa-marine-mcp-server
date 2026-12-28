/**
 * @fileoverview CO-OPS Data Products API (`toptenwaterlevels`) endpoint, schema validation,
 * and mismatch detection for historical station highest water levels.
 * @module services/coops/top-ten-water-levels
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/** CO-OPS DPAPI endpoint serving `name=toptenwaterlevels`. */
export const TOP_TEN_WATER_LEVELS_URL =
  'https://api.tidesandcurrents.noaa.gov/dpapi/prod/webapi/product.json';

/**
 * Deadline for the best-effort top-ten water levels read, headers and body together, with no
 * retry. Runs alongside station metadata only after the observed series succeeds.
 */
export const TOP_TEN_WATER_LEVELS_BUDGET_MS = 5_000;

/** Unit systems accepted by `toptenwaterlevels`. */
export type TopTenUnitSystem = 'english' | 'metric';

/** One historical highest water level entry in NOAA's rank order. */
export interface TopTenWaterLevelEntry {
  /** Peak date (`YYYY-MM-DD`) as published by CO-OPS. */
  date: string;
  /** Event name verbatim from CO-OPS; omitted when null or blank. */
  event?: string;
  /** Record source verbatim from CO-OPS; omitted when null or blank. */
  source?: string;
  /** Peak time in GMT (`HH:MM`); `"00:00"` may indicate an unknown peak time. Omitted when null or blank. */
  time?: string;
  /** Historical peak water height in the requested units and datum. */
  value: number;
}

/** Which requested parameter the upstream `toptenwaterlevels` response disagreed with. */
export type TopTenMismatchField = 'datum' | 'station' | 'units';

/**
 * Outcome of reading a station's top-ten highest water levels from CO-OPS DPAPI.
 *
 * - `ok`                — validated non-empty list in NOAA's rank order
 * - `empty`             — HTTP 200 with matching units and `topTenWaterLevels: []`
 * - `unsupported_datum` — HTTP 200 `{ errorCode: 400 }` (e.g. `CRD`)
 * - `mismatch`          — response units, or any row's `stationId` or `datum`, disagreed with the request
 * - `failed`            — transport, HTTP, timeout, HTML, or parse/schema failure (never cached)
 */
export type TopTenWaterLevelsRead =
  | { entries: readonly TopTenWaterLevelEntry[]; kind: 'ok' }
  | { kind: 'empty' }
  | { kind: 'unsupported_datum' }
  | { expected: string; field: TopTenMismatchField; kind: 'mismatch'; received: string }
  | { kind: 'failed'; throttled: boolean };

/** Deterministic HTTP 200 DPAPI outcomes cached per `(station_id, datum, units)`. */
export type TopTenCachedOutcome = Exclude<TopTenWaterLevelsRead, { kind: 'failed' }>;

const dpapiErrorEnvelope = z.object({
  errorCode: z.number(),
  errorMsg: z.string().optional(),
});

const topTenRowSchema = z.object({
  stationId: z.string(),
  peakDate: z.string(),
  peakTime: z.string().nullish(),
  height: z.number().finite(),
  datum: z.string(),
  event: z.string().nullish(),
  source: z.string().nullish(),
});

const topTenEnvelopeSchema = z.object({
  units: z.string(),
  topTenWaterLevels: z.array(z.unknown()),
});

function nonBlank(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Parses and validates a `toptenwaterlevels` HTTP 200 JSON body against the requested
 * `(stationId, datum, units)`.
 *
 * Throws `ServiceUnavailable` for invalid JSON, non-400 DPAPI error envelopes, unexpected
 * envelope shape, or malformed rows so operational parse failures remain uncached.
 */
export function parseTopTenWaterLevels(
  text: string,
  expected: { datum: string; stationId: string; units: TopTenUnitSystem },
): TopTenCachedOutcome {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (err) {
    throw serviceUnavailable('The top-ten water levels response was not JSON.', undefined, {
      cause: err,
    });
  }

  const dpapiError = dpapiErrorEnvelope.safeParse(body);
  if (dpapiError.success) {
    if (dpapiError.data.errorCode === 400) {
      return { kind: 'unsupported_datum' };
    }
    throw serviceUnavailable(
      `CO-OPS top-ten water levels returned error code ${dpapiError.data.errorCode}.`,
    );
  }

  const envelope = topTenEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    throw serviceUnavailable('The top-ten water levels response did not have the expected shape.');
  }

  const expectedUnits = expected.units === 'metric' ? 'meters' : 'feet';
  const receivedUnits = envelope.data.units.trim();
  if (receivedUnits !== expectedUnits) {
    return {
      kind: 'mismatch',
      field: 'units',
      expected: expectedUnits,
      received: receivedUnits,
    };
  }

  const rawRows = envelope.data.topTenWaterLevels;
  if (rawRows.length === 0) {
    return { kind: 'empty' };
  }

  // Validate every row's schema first so a corrupted payload throws as an uncached failure
  // instead of being cached as a mismatch.
  const parsedRows: z.infer<typeof topTenRowSchema>[] = [];
  for (const raw of rawRows) {
    const row = topTenRowSchema.safeParse(raw);
    if (!row.success || row.data.peakDate.trim().length === 0) {
      throw serviceUnavailable('A row in the top-ten water levels response could not be parsed.');
    }
    parsedRows.push(row.data);
  }

  const expectedStationUpper = expected.stationId.trim().toUpperCase();
  const entries: TopTenWaterLevelEntry[] = [];
  for (const row of parsedRows) {
    const receivedStation = row.stationId.trim();
    if (receivedStation.toUpperCase() !== expectedStationUpper) {
      return {
        kind: 'mismatch',
        field: 'station',
        expected: expected.stationId,
        received: receivedStation,
      };
    }
    const receivedDatum = row.datum.trim();
    if (receivedDatum !== expected.datum) {
      return {
        kind: 'mismatch',
        field: 'datum',
        expected: expected.datum,
        received: receivedDatum,
      };
    }

    const time = nonBlank(row.peakTime);
    const event = nonBlank(row.event);
    const source = nonBlank(row.source);
    entries.push({
      date: row.peakDate.trim(),
      ...(time !== undefined ? { time } : {}),
      value: row.height,
      ...(event !== undefined ? { event } : {}),
      ...(source !== undefined ? { source } : {}),
    });
  }

  return { kind: 'ok', entries };
}
