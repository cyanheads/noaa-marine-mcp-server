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

  const deployedDate = parseDeploymentDate(station.deployed);
  let deploymentActive = false;
  let retrievedDate: string | null = null;
  if (deployedDate !== null) {
    const trimmedRetrieved =
      typeof station.retrieved === 'string' ? station.retrieved.trim() : undefined;
    if (station.retrieved === null || trimmedRetrieved === '') {
      deploymentActive = true;
    } else if (trimmedRetrieved !== undefined) {
      retrievedDate = parseDeploymentDate(trimmedRetrieved);
    }
  }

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
