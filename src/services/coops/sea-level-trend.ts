/**
 * @fileoverview NOAA's published relative sea-level trends (`sealvltrends.json`, CO-OPS dpapi):
 * the endpoint, its response schema, and the reading of a response into per-station trends.
 * @module services/coops/sea-level-trend
 */

import { z } from '@cyanheads/mcp-ts-core';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

/**
 * Every station's trend in one response; a `station` parameter is ignored. `units=metric`
 * requests the metric list, and the english list is requested with no `units` at all:
 * `units=english` was observed answering in mm/yr, so it is never sent. NOAA does not always
 * honor `units=metric` either, so a trend's units are read from the row, never assumed from
 * the request.
 */
export const SEA_LEVEL_TRENDS_URL =
  'https://api.tidesandcurrents.noaa.gov/dpapi/prod/webapi/product/sealvltrends.json';

/**
 * One deadline for the trend read, headers and body together, with no retry. The list is about
 * 1.1 MB and was measured arriving whole in 0.9–1.4 s; the read only adds a field to months that
 * have already succeeded, so it gives up after a few seconds rather than holding the call.
 */
export const SEA_LEVEL_TRENDS_BUDGET_MS = 5_000;

/** The unit systems the trend list is read in, one read and one cache entry each. */
export type TrendUnitSystem = 'english' | 'metric';

/** One linear segment of a station's trend, in the units of the trend it belongs to. */
export interface TrendSegment {
  end_date?: string;
  start_date?: string;
  trend: number;
  trend_error?: number;
}

/** A station's published trend, every field NOAA leaves null omitted. */
export interface SeaLevelTrend extends TrendSegment {
  annotation?: string;
  prior_segment?: TrendSegment;
  trend_units: string;
}

/**
 * What one read of the list holds, row by row. `trends` are the rows with a readable trend;
 * `untrended` the rows NOAA lists with no trend figure. `complete` marks an answer that speaks for
 * every station: more than one row, each read cleanly. Only a complete answer is cached, and only
 * it rules a station it does not list unpublished — the endpoint has answered every request with
 * one station's row while faulty, and a row that cannot be read (a malformed field, a figure with
 * no units, no station ID) leaves its station, or any station, undecided.
 */
export interface SeaLevelTrendRead {
  complete: boolean;
  trends: ReadonlyMap<string, SeaLevelTrend>;
  untrended: ReadonlySet<string>;
}

/**
 * A station's trend, as a lookup found it. `unpublished`: NOAA lists no trend for the station.
 * `failed`: no answer settles it — a non-2xx, a timeout, a body that is not the list, or an
 * incomplete answer without a readable row for the station — with `throttled` set for the HTTP
 * 403 CO-OPS sends while it throttles this address.
 */
export type SeaLevelTrendLookup =
  | { kind: 'trend'; trend: SeaLevelTrend }
  | { kind: 'unpublished' }
  | { kind: 'failed'; throttled: boolean };

/** The station's trend in a read. Matched on the station ID exactly. */
export function stationTrend(read: SeaLevelTrendRead, stationId: string): SeaLevelTrendLookup {
  const trend = read.trends.get(stationId);
  if (trend) return { kind: 'trend', trend };
  if (read.complete || read.untrended.has(stationId)) return { kind: 'unpublished' };
  return { kind: 'failed', throttled: false };
}

const row = z.object({
  stationId: z.string(),
  trend: z.number().nullish(),
  trendError: z.number().nullish(),
  trendUnits: z.string().nullish(),
  startDate: z.string().nullish(),
  endDate: z.string().nullish(),
  trend0: z.number().nullish(),
  trendError0: z.number().nullish(),
  startDate0: z.string().nullish(),
  endDate0: z.string().nullish(),
  annotation: z.string().nullish(),
});
/** Rows are read one by one, so one malformed row costs its own station, not the list. */
const envelope = z.object({ SeaLvlTrends: z.array(z.unknown()) });

type TrendRow = z.infer<typeof row>;

const US_DATE = /^(\d{2})\/(\d{2})\/(\d{4})$/;

/** `MM/DD/YYYY` → `YYYY-MM-DD`; any other form is omitted rather than guessed at. */
function isoDate(value: string | null | undefined): string | undefined {
  const match = US_DATE.exec(value ?? '');
  return match ? `${match[3]}-${match[1]}-${match[2]}` : undefined;
}

function segment(
  trend: number,
  error: number | null | undefined,
  start: string | null | undefined,
  end: string | null | undefined,
): TrendSegment {
  const startDate = isoDate(start);
  const endDate = isoDate(end);
  return {
    trend,
    ...(typeof error === 'number' ? { trend_error: error } : {}),
    ...(startDate ? { start_date: startDate } : {}),
    ...(endDate ? { end_date: endDate } : {}),
  };
}

/** A row's trend, for a row carrying a trend figure and the units it is in. */
function readTrend(r: TrendRow & { trend: number; trendUnits: string }): SeaLevelTrend {
  return {
    ...segment(r.trend, r.trendError, r.startDate, r.endDate),
    trend_units: r.trendUnits,
    ...(typeof r.trend0 === 'number'
      ? { prior_segment: segment(r.trend0, r.trendError0, r.startDate0, r.endDate0) }
      : {}),
    ...(r.annotation ? { annotation: r.annotation } : {}),
  };
}

/**
 * Reads a `sealvltrends.json` body. Throws `ServiceUnavailable` for a body that is not the trend
 * list — not JSON, the wrong shape, or a list with no row — so every unusable answer reaches the
 * caller as the same operational failure as an HTTP error.
 */
export function readSeaLevelTrends(text: string): SeaLevelTrendRead {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch (err) {
    throw serviceUnavailable('The sea-level trend list was not JSON.', undefined, { cause: err });
  }
  const parsed = envelope.safeParse(body);
  if (!parsed.success) {
    throw serviceUnavailable('The sea-level trend response did not hold the trend list.');
  }
  const rows = parsed.data.SeaLvlTrends;
  if (rows.length === 0) throw serviceUnavailable('The sea-level trend list held no station.');
  // Filled entry by entry: under Bun, a Map built from `rows.map(...)` was measured holding most
  // of the parsed body alive, where this loop holds only the fields kept.
  const trends = new Map<string, SeaLevelTrend>();
  const untrended = new Set<string>();
  let clean = true;
  for (const item of rows) {
    const r = row.safeParse(item);
    if (!r.success) {
      clean = false;
      continue;
    }
    const { trend, trendUnits } = r.data;
    if (typeof trend !== 'number') {
      untrended.add(r.data.stationId);
    } else if (trendUnits) {
      trends.set(r.data.stationId, readTrend({ ...r.data, trend, trendUnits }));
    } else {
      clean = false;
    }
  }
  return { complete: clean && rows.length > 1, trends, untrended };
}
