/**
 * @fileoverview NOAA's `sealvltrends.json` responses for tests, trimmed from live captures to a
 * few stations with every key kept as NOAA sends it:
 *
 * - `english` — the bare request: US stations in inches/decade.
 * - `metric` — `units=metric`: the same US stations in mm/yr, plus the Global row `010-001`.
 * - `single` — the one-row answer the endpoint gave to every request while it was stuck,
 *   station `8516945` only.
 *
 * Stations: `9447130` (Seattle, one segment), `1630000` (split at its 1993 earthquake),
 * `8516945` and `9414290` (annotated), `1611400`.
 * @module tests/support/sea-level-trends
 */

import { readFileSync } from 'node:fs';

type TrendResponse = { count: number; SeaLvlTrends: Record<string, unknown>[] };

function load(name: string): TrendResponse {
  const path = new URL(`../fixtures/sealvltrends/${name}.json`, import.meta.url);
  return JSON.parse(readFileSync(path, 'utf8')) as TrendResponse;
}

export const TRENDS_ENGLISH = load('english');
export const TRENDS_METRIC = load('metric');
export const TRENDS_SINGLE = load('single-8516945');

/** A fresh copy of one station's row from a fixture, for building variant-shape responses. */
export function trendRow(response: TrendResponse, stationId: string): Record<string, unknown> {
  const row = response.SeaLvlTrends.find((r) => r.stationId === stationId);
  if (!row) throw new Error(`No fixture row for station ${stationId}.`);
  return structuredClone(row);
}

/** A response envelope holding these rows. */
export function trendList(rows: Record<string, unknown>[]): TrendResponse {
  return { count: rows.length, SeaLvlTrends: rows };
}

/** The healthy answer for a trend request: the metric list for `units=metric`, else english. */
export function healthyTrends(url: URL): Response {
  return Response.json(url.searchParams.get('units') === 'metric' ? TRENDS_METRIC : TRENDS_ENGLISH);
}
