/**
 * @fileoverview CO-OPS observed current-meter helpers: mdapi current-meter metadata parsing,
 * deployment-window bin-depth resolution, station-name sanitization, and observed current row
 * parsing (`datagetter?product=currents`).
 * @module services/coops/current-meter
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validateCoopsDateRange } from './date-range.js';
import type { CoopsObservedCurrentRow } from './types.js';

/**
 * Best-effort timeout for per-station current-meter metadata (`expand=deployments,bins`).
 * Runs after the primary `datagetter` call settles and only enriches depth/bins/classification,
 * so it gives up after 5 seconds without retrying.
 */
export const CURRENT_METER_BUDGET_MS = 5_000;

/** Exact international foot definition used to convert `bins.units === "meters"` to feet. */
export const METERS_PER_FOOT = 0.3048;

/** Unit system accepted by CO-OPS `product=currents`. */
export type CurrentMeterUnitSystem = 'english' | 'metric';

/** One depth bin published in `stations[0].bins.bins[]`. */
export interface CurrentMeterBin {
  /** Bin depth in the units reported by `binsUnits`, or null when omitted/non-finite. */
  depth: number | null;
  /** Integer bin number (e.g. `4` on `cb0102`, `33` on `PUG1701`). */
  num: number;
}

/** One recorded deployment span from `deployments.deployments[]` (or top-level fallback). */
export interface CurrentMeterDeployment {
  /** True when the deployment has no retrieval date (`retrieved` was `""` or `null`). */
  active: boolean;
  /** Deployment start date (`YYYY-MM-DD`). */
  deployedDate: string;
  /** Deployment retrieval date (`YYYY-MM-DD`), or null when active or omitted/unparseable. */
  retrievedDate: string | null;
}

/** Parsed per-station current-meter record from `mdapi/prod/webapi/stations/{id}.json?expand=deployments,bins`. */
export interface CurrentMeterMetadata {
  /** Published bins in CO-OPS order. */
  bins: readonly CurrentMeterBin[];
  /** Units string on `bins.units` (typically `"meters"`), or null when omitted. */
  binsUnits: string | null;
  /** Top-level deployment start date (`YYYY-MM-DD`), or null when absent/unparseable. */
  deployedDate: string | null;
  /** True when the top-level deployment is still active (`retrieved` was blank `""` or `null`). */
  deploymentActive: boolean;
  /**
   * All parseable deployment spans from `deployments.deployments[]` sorted chronologically by
   * `deployedDate`, falling back to a single entry from top-level `deployed`/`retrieved` when
   * `deployments.deployments[]` carries no parseable entries.
   */
  deployments: readonly CurrentMeterDeployment[];
  /**
   * True when the station record includes current-meter `deployments` or `bins`.
   * False when the record parsed cleanly for the requested ID and carries neither
   * (e.g. a prediction-only current station such as `ACT4176` or a water-level gauge).
   */
  hasCurrentMeter: boolean;
  /** Station ID as published by mdapi. */
  id: string;
  /** Sanitized station name, or null when absent, blank, or literal `"null"`. */
  name: string | null;
  /** Whether the station keeps daylight time, or null when omitted. */
  observedst: boolean | null;
  /** Real-time default bin number when published, else null. */
  realTimeBin: number | null;
  /** Top-level deployment retrieval date (`YYYY-MM-DD`), or null when active/absent/unparseable. */
  retrievedDate: string | null;
}

/** Outcome of a best-effort current-meter metadata read. */
export type CurrentMeterRead =
  { kind: 'read'; data: CurrentMeterMetadata } | { kind: 'failed'; throttled: boolean };

/** One validated observed current reading from `datagetter?product=currents`. */
export interface ObservedCurrentReading {
  /** Flow-toward direction in true degrees (0–360). */
  direction: number;
  /** Observed current speed in the requested units (knots under `english`, cm/s under `metric`). */
  speed: number;
  /** Observation datetime in the requested time zone. */
  time: string;
}

/** Parsed observed current readings plus the answered bin echoed on the rows. */
export interface ParsedObservedCurrents {
  /** Answered bin number from row `b`, or null when absent/non-finite. */
  bin: number | null;
  /** Validated readings in CO-OPS chronological (oldest-first) order, non-finite slots dropped. */
  observations: ObservedCurrentReading[];
}

const currentMeterBinEntry = z.object({
  num: z.number().int(),
  depth: z.number().nullish(),
});

const currentMeterRecord = z.object({
  stations: z.tuple([
    z.object({
      id: z.string(),
      name: z.string().nullish(),
      deployed: z.string().nullish(),
      retrieved: z.string().nullish(),
      observedst: z.boolean().nullish(),
      deployments: z
        .object({
          deployments: z.array(z.unknown()).nullish(),
        })
        .nullish(),
      bins: z
        .object({
          units: z.string().nullish(),
          real_time_bin: z.number().int().nullish(),
          bins: z.array(currentMeterBinEntry).nullish(),
        })
        .nullish(),
    }),
  ]),
});

/**
 * Normalizes a CO-OPS station name, treating blank values and the literal `"null"` string
 * (case-insensitive — Survey stations such as `PUG1701` return `"name": "null"`) as absent.
 */
export function cleanStationName(name: string | null | undefined): string | undefined {
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'null') return undefined;
  return trimmed;
}

/** Extracts and calendar-validates the leading `YYYY-MM-DD` date from a CO-OPS timestamp string. */
function parseDeploymentDate(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length < 10) return null;
  const datePart = trimmed.slice(0, 10);
  if (trimmed.length > 10 && trimmed[10] !== ' ' && trimmed[10] !== 'T') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(datePart)) return null;
  return validateCoopsDateRange(datePart, datePart).ok ? datePart : null;
}

/** Parses a single `(deployed, retrieved)` pair into a validated deployment span, or null. */
function parseDeploymentSpan(deployed: unknown, retrieved: unknown): CurrentMeterDeployment | null {
  const deployedDate = parseDeploymentDate(typeof deployed === 'string' ? deployed : null);
  if (deployedDate === null) return null;

  let active = false;
  let retrievedDate: string | null = null;
  if (retrieved === null) {
    active = true;
  } else if (typeof retrieved === 'string') {
    const trimmed = retrieved.trim();
    if (trimmed === '') {
      active = true;
    } else {
      const parsedRetrieved = parseDeploymentDate(trimmed);
      if (parsedRetrieved !== null && parsedRetrieved >= deployedDate) {
        retrievedDate = parsedRetrieved;
      }
    }
  }

  return { deployedDate, retrievedDate, active };
}

/**
 * Parses a raw `mdapi/prod/webapi/stations/{id}.json?expand=deployments,bins` JSON payload for
 * `requestedStationId`. Returns `null` when the payload is not valid JSON for that station ID.
 */
export function parseCurrentMeterMetadata(
  text: string,
  requestedStationId: string,
): CurrentMeterMetadata | null {
  const parsed = currentMeterRecord.safeParse(JSON.parse(text));
  const station = parsed.success ? parsed.data.stations[0] : undefined;
  if (!station || station.id.toUpperCase() !== requestedStationId.toUpperCase()) {
    return null;
  }

  const hasDeployments =
    station.deployments != null &&
    (!Array.isArray(station.deployments.deployments) || station.deployments.deployments.length > 0);
  const rawBins = station.bins?.bins ?? [];
  const hasBins =
    station.bins != null && (!Array.isArray(station.bins.bins) || station.bins.bins.length > 0);
  const hasCurrentMeter = hasDeployments || hasBins;

  const topLevelSpan = parseDeploymentSpan(station.deployed, station.retrieved);
  const deployedDate = topLevelSpan?.deployedDate ?? null;
  const deploymentActive = topLevelSpan?.active ?? false;
  const retrievedDate = topLevelSpan?.retrievedDate ?? null;

  // Parse bounded/active deployments.deployments[] spans (never first_good_data/last_good_data,
  // which can lag valid observations); fall back to the top-level span when the array yields no
  // usable bounded/active entries.
  const isUsableSpan = (span: CurrentMeterDeployment | null): span is CurrentMeterDeployment =>
    span !== null && (span.active || span.retrievedDate !== null);

  const parsedDeployments: CurrentMeterDeployment[] = [];
  for (const rawEntry of station.deployments?.deployments ?? []) {
    if (typeof rawEntry !== 'object' || rawEntry === null) continue;
    const span = parseDeploymentSpan(
      'deployed' in rawEntry ? rawEntry.deployed : undefined,
      'retrieved' in rawEntry ? rawEntry.retrieved : undefined,
    );
    if (isUsableSpan(span)) parsedDeployments.push(span);
  }
  parsedDeployments.sort((a, b) => {
    const startCmp = a.deployedDate.localeCompare(b.deployedDate);
    if (startCmp !== 0) return startCmp;
    if (a.active !== b.active) return a.active ? 1 : -1;
    return (a.retrievedDate ?? '').localeCompare(b.retrievedDate ?? '');
  });
  const deployments: CurrentMeterDeployment[] =
    parsedDeployments.length > 0
      ? parsedDeployments
      : isUsableSpan(topLevelSpan)
        ? [topLevelSpan]
        : [];

  const bins: CurrentMeterBin[] = rawBins.map((entry) => ({
    num: entry.num,
    depth: entry.depth ?? null,
  }));

  const binsUnits = station.bins?.units?.trim() || null;

  return {
    bins,
    binsUnits,
    deployedDate,
    deploymentActive,
    deployments,
    hasCurrentMeter,
    id: station.id,
    name: cleanStationName(station.name) ?? null,
    observedst: station.observedst ?? null,
    realTimeBin: station.bins?.real_time_bin ?? null,
    retrievedDate,
  };
}

/** Formats compact `YYYYMMDD` or ISO `YYYY-MM-DD` into `YYYY-MM-DD` for date comparison. */
function toIsoDate(compactOrIso: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(compactOrIso)) return compactOrIso;
  if (/^\d{8}$/.test(compactOrIso)) {
    return `${compactOrIso.slice(0, 4)}-${compactOrIso.slice(4, 6)}-${compactOrIso.slice(6, 8)}`;
  }
  return null;
}

/**
 * Resolves the depth of `bin` in `units` (`english` → feet, `metric` → meters) from top-level
 * current-meter metadata. Returns `null` unless:
 * - the station carries current-meter metadata with `bins.units === "meters"`,
 * - `bin` is present with a finite numeric depth, and
 * - the entire requested window `[beginDate, endDate]` falls within the top-level deployment
 *   (`[deployedDate, retrievedDate]`, or `[deployedDate, ∞)` while active).
 */
export function resolveCurrentMeterDepth(
  metadata: CurrentMeterMetadata,
  bin: number | null,
  beginDate: string,
  endDate: string,
  units: CurrentMeterUnitSystem,
): number | null {
  if (!metadata.hasCurrentMeter || bin === null) return null;
  if (metadata.binsUnits?.toLowerCase() !== 'meters') return null;
  if (metadata.deployedDate === null) return null;

  const beginIso = toIsoDate(beginDate);
  const endIso = toIsoDate(endDate);
  if (!beginIso || !endIso) return null;
  if (beginIso < metadata.deployedDate) return null;
  if (!metadata.deploymentActive) {
    if (metadata.retrievedDate === null || endIso > metadata.retrievedDate) return null;
  }

  const entry = metadata.bins.find((candidate) => candidate.num === bin);
  if (!entry || entry.depth === null || !Number.isFinite(entry.depth)) return null;

  if (units === 'metric') return entry.depth;
  return Math.round((entry.depth / METERS_PER_FOOT) * 100) / 100;
}

type BoundedDeployment =
  | { active: true; deployedDate: string }
  | { active: false; deployedDate: string; retrievedDate: string };

/**
 * Builds a concrete `no_data` recovery hint naming a meter's recorded deployment period(s) from
 * `metadata.deployments` (never `first_good_data`/`last_good_data`), distinguishing requested
 * windows outside, overlapping, or falling in an inter-deployment gap. Returns `undefined` when
 * metadata is absent or carries no deployment span with a known end or active status, letting the
 * tool contract's generic recovery apply.
 */
export function observedNoDataRecovery(
  stationId: string,
  metadata: CurrentMeterMetadata | undefined,
  beginDate: string,
  endDate: string,
): string | undefined {
  if (!metadata) return undefined;
  const spans: BoundedDeployment[] = [];
  for (const span of metadata.deployments) {
    if (span.active) {
      spans.push({ active: true, deployedDate: span.deployedDate });
    } else if (span.retrievedDate !== null) {
      spans.push({
        active: false,
        deployedDate: span.deployedDate,
        retrievedDate: span.retrievedDate,
      });
    }
  }
  const firstSpan = spans[0];
  const lastSpan = spans.at(-1);
  if (!firstSpan || !lastSpan) return undefined;

  const beginIso = toIsoDate(beginDate);
  const endIso = toIsoDate(endDate);
  if (!beginIso || !endIso) return undefined;

  const overlapsAny = spans.some(
    (span) => endIso >= span.deployedDate && (span.active || beginIso <= span.retrievedDate),
  );

  if (spans.length === 1) {
    if (!firstSpan.active) {
      const spanText = `${firstSpan.deployedDate} through ${firstSpan.retrievedDate}`;
      return overlapsAny
        ? `Meter ${stationId} was deployed ${spanText}; the requested dates overlap that deployment, so the meter may have an outage or no data at that bin. Try other dates in ${spanText}, another bin, or series="predicted" for tidal-current predictions.`
        : `Meter ${stationId} was deployed ${spanText}, outside the requested dates — retry with dates in ${spanText}, or use series="predicted" for tidal-current predictions.`;
    }
    return endIso < firstSpan.deployedDate
      ? `Meter ${stationId} has been deployed since ${firstSpan.deployedDate}, after the requested dates — retry with dates on or after ${firstSpan.deployedDate}, or use series="predicted" for tidal-current predictions.`
      : `Meter ${stationId} has been deployed since ${firstSpan.deployedDate}; the requested dates fall on or after its start, so the meter may have an outage or no data at that bin. Try another date range on or after ${firstSpan.deployedDate}, another bin, or series="predicted" for tidal-current predictions.`;
  }

  const earliestDeployed = firstSpan.deployedDate;
  const latestActive = spans.findLast((span) => span.active);

  let overallSpan: string;
  let latestNote: string;
  let recentSuggestion: string;
  let beforeEarliestRetry: string;
  let latestRetrieved: string | undefined;

  if (latestActive) {
    overallSpan = `${earliestDeployed} to present`;
    const isLater = latestActive.deployedDate !== earliestDeployed;
    latestNote = isLater ? ` (latest deployment since ${latestActive.deployedDate})` : '';
    recentSuggestion = isLater ? ` (such as on or after ${latestActive.deployedDate})` : '';
    beforeEarliestRetry = `on or after ${earliestDeployed}`;
  } else {
    let maxRetrieved = '';
    for (const span of spans) {
      if (!span.active && span.retrievedDate > maxRetrieved) {
        maxRetrieved = span.retrievedDate;
      }
    }
    latestRetrieved = maxRetrieved;
    const latestSpanRetrieved = lastSpan.active ? maxRetrieved : lastSpan.retrievedDate;
    const isLater = lastSpan.deployedDate !== earliestDeployed;
    overallSpan = `${earliestDeployed} through ${latestRetrieved}`;
    latestNote = isLater
      ? ` (latest deployment ${lastSpan.deployedDate} through ${latestSpanRetrieved})`
      : '';
    recentSuggestion = isLater
      ? ` (such as ${lastSpan.deployedDate} through ${latestSpanRetrieved})`
      : '';
    beforeEarliestRetry = `within ${overallSpan}`;
  }

  const lead = `Meter ${stationId} has recorded deployments spanning ${overallSpan}${latestNote}`;
  if (endIso < earliestDeployed) {
    return `${lead}, after the requested dates. Retry with dates ${beforeEarliestRetry}, or use series="predicted" for tidal-current predictions.`;
  }
  if (latestRetrieved !== undefined && beginIso > latestRetrieved) {
    return `${lead}, before the requested dates. Retry with dates within ${overallSpan}, or use series="predicted" for tidal-current predictions.`;
  }
  if (!overlapsAny) {
    return `${lead}; the requested dates fall in an inter-deployment gap with no recorded deployment. Try another date range within ${overallSpan}${recentSuggestion}, or use series="predicted" for tidal-current predictions.`;
  }
  return `${lead}; the requested dates overlap a recorded deployment, so the meter may have an outage or no data at that bin. Try another date range, another bin, or series="predicted" for tidal-current predictions.`;
}

/** Parses a strict finite numeric string (rejecting empty/whitespace strings). */
function parseFiniteNumber(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const value = Number(trimmed);
  return Number.isFinite(value) ? value : null;
}

/** Parses an integer bin string (e.g. `"4"`). */
function parseBinNumber(raw: string | undefined): number | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const value = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * Parses raw `datagetter?product=currents` rows into validated oldest-first observations and
 * extracts the answered `bin` number. Rows with missing or non-finite speed/direction/time
 * slots are dropped.
 */
export function parseObservedCurrentRows(
  rows: readonly CoopsObservedCurrentRow[],
): ParsedObservedCurrents {
  const observations: ObservedCurrentReading[] = [];
  let bin: number | null = null;

  for (const row of rows) {
    if (bin === null) {
      const parsedBin = parseBinNumber(row.b);
      if (parsedBin !== null) bin = parsedBin;
    }
    const time = typeof row.t === 'string' ? row.t.trim() : '';
    const speed = parseFiniteNumber(row.s);
    const direction = parseFiniteNumber(row.d);
    if (!time || speed === null || direction === null) continue;
    observations.push({ time, speed, direction });
  }

  return { bin, observations };
}
