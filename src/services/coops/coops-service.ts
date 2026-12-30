/**
 * @fileoverview CO-OPS Tides & Currents API service — station list cache and data fetching.
 * @module services/coops/coops-service
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import {
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import { BoundedCache, fetchWithTimeout, withRetry } from '@cyanheads/mcp-ts-core/utils';
import type { ServerConfig } from '@/config/server-config.js';
import {
  CURRENT_METER_BUDGET_MS,
  type CurrentMeterMetadata,
  type CurrentMeterRead,
  cleanStationName,
  parseCurrentMeterMetadata,
} from './current-meter.js';
import { validateCoopsDateRange } from './date-range.js';
import {
  HTF_ANNUAL_URL,
  HTF_MONTHLY_URL,
  HTF_OPTIONAL_BUDGET_MS,
  HTF_OUTLOOK_URL,
  HTF_PRIMARY_TIMEOUT_MS,
  HTF_PROJECTION_DECADAL_URL,
  type HtfMonthlyCachedOutcome,
  type HtfMonthlyCoverageRead,
  type HtfOutlookCachedOutcome,
  type HtfOutlookRead,
  type HtfProjectionsCachedOutcome,
  type HtfProjectionsRead,
  type ParsedAnnualFloodData,
  parseAnnualFloodCounts,
  parseHtfAnnualOutlook,
  parseHtfDecadalProjections,
  parseHtfMonthlyCoverage,
} from './flood-days.js';
import {
  readSeaLevelTrends,
  SEA_LEVEL_TRENDS_BUDGET_MS,
  SEA_LEVEL_TRENDS_URL,
  type SeaLevelTrendLookup,
  type SeaLevelTrendRead,
  stationTrend,
  type TrendUnitSystem,
} from './sea-level-trend.js';
import { normalizeStationDisclaimers } from './station-disclaimers.js';
import { type CoopsCatalogs, resolveStationStates, type StationState } from './station-state.js';
import {
  parseTopTenWaterLevels,
  TOP_TEN_WATER_LEVELS_BUDGET_MS,
  TOP_TEN_WATER_LEVELS_URL,
  type TopTenCachedOutcome,
  type TopTenUnitSystem,
  type TopTenWaterLevelsRead,
} from './top-ten-water-levels.js';
import type {
  CoopsCurrent6MinRow,
  CoopsCurrentRow,
  CoopsDataRow,
  CoopsErrorResponse,
  CoopsMonthlyMeanRow,
  CoopsObservedCurrentRow,
  CoopsPredictionRow,
  CoopsStation,
  CoopsStationListResponse,
  CoopsStationType,
} from './types.js';

const TIDE_INTERVALS = { hilo: 'hilo', '6min': '6', hourly: 'h' } as const;

/**
 * The failure CO-OPS described, decoded from its message text.
 *
 *   'bin_required'               — a currents survey requires an explicit bin number
 *   'bin_unavailable'            — the station does not publish the requested depth bin
 *   'date_range_exceeded'        — the range exceeds the product's retrieval limit
 *   'datum_unavailable'          — the station or product does not carry the requested datum
 *   'great_lakes_no_predictions' — a Great Lakes station, which has no prediction series at all
 *   'great_lakes_only'           — the product is served at Great Lakes stations only
 *   'no_data'                    — no observations for the date range / station type
 *   'no_predictions'             — no prediction data available for the request
 *   'predictions_unavailable'    — the station is known, but CO-OPS publishes no predictions for it
 *   'product_not_offered'        — the product is not published at this station for this window
 *   'station_error'              — the station ID was rejected as unknown or invalid
 */
export type CoopsReason =
  | 'bin_required'
  | 'bin_unavailable'
  | 'date_range_exceeded'
  | 'datum_unavailable'
  | 'great_lakes_no_predictions'
  | 'great_lakes_only'
  | 'no_data'
  | 'no_predictions'
  | 'predictions_unavailable'
  | 'product_not_offered'
  | 'station_error';

/**
 * Thrown when CO-OPS describes a failure in the response body.
 * Carries a `coopsReason` discriminator so tool handlers can map it to a
 * typed contract reason without string-parsing the raw CO-OPS message.
 */
export class CoopsBodyError extends McpError {
  /** Bin numbers CO-OPS named in an `Available bin number of …` rejection, in its order. */
  readonly availableBins?: number[];
  readonly coopsReason: CoopsReason;
  /** CO-OPS used the same wording for an unsupported curve and a missing datum. */
  readonly ambiguousPrediction: boolean;
  /** Maximum date span in days, when CO-OPS states it in a range rejection. */
  readonly maxDays?: number;

  constructor(
    coopsReason: CoopsReason,
    message: string,
    options?: {
      ambiguousPrediction?: boolean;
      availableBins?: number[];
      cause?: unknown;
      maxDays?: number;
    },
  ) {
    // retryable: false — deterministic domain errors should not be retried.
    super(
      JsonRpcErrorCode.ServiceUnavailable,
      message,
      {
        coopsReason,
        retryable: false,
        ...(options?.availableBins ? { availableBins: options.availableBins } : {}),
        ...(options?.maxDays !== undefined ? { maxDays: options.maxDays } : {}),
      },
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.coopsReason = coopsReason;
    this.ambiguousPrediction = options?.ambiguousPrediction === true;
    if (options?.availableBins) this.availableBins = options.availableBins;
    if (options?.maxDays !== undefined) this.maxDays = options.maxDays;
  }
}

/** Type guard for CoopsBodyError — avoids instanceof brittleness across module boundaries. */
export function isCoopsBodyError(
  err: unknown,
): err is CoopsBodyError & { coopsReason: CoopsReason } {
  return (
    err instanceof Error &&
    'coopsReason' in err &&
    typeof (err as CoopsBodyError).coopsReason === 'string'
  );
}

/** Pulls the bin list out of `Available bin number of PUG1515: 15, 10, 1, `. */
const BIN_LIST_PATTERN = /available bin number of\s+\S+?\s*:\s*([\d,\s]*)/i;

/** CO-OPS's reported day limit follows this fixed phrase in a range rejection. */
const RANGE_LIMIT_DAYS_PATTERN =
  /the size limit for data retrieval for this product is (\d+) days?\b/i;

/**
 * Matches `There is no MLLW for the station: 9087044` and its `There is no CRD Offset for the
 * station: 9440083` variant. The captured token is checked for being all-uppercase before the
 * message is read as a datum rejection, so an unrelated sentence of the same shape — `There is
 * no data for the station` — cannot be mistaken for one.
 */
const DATUM_MISSING_PATTERN =
  /there is no\s+([A-Za-z]{2,6}\d{0,2})(?:\s+offset)?\s+for the station/i;

/**
 * Decodes a CO-OPS message into a typed reason. The single classification point for both
 * arms CO-OPS answers a rejected request on: an HTTP 200 carrying an `error` envelope, and
 * an HTTP 400 carrying the same envelope in the response body. Returns undefined for a
 * message this server has no specific reading of, leaving the caller's generic handling.
 *
 * `requestedDatum` is the datum the request carried, and is what separates the two causes
 * CO-OPS answers with one byte-identical sentence — see the ambiguity note below.
 */
function classifyCoopsMessage(
  message: string,
  requestedDatum?: string,
):
  | {
      ambiguousPrediction?: boolean;
      availableBins?: number[];
      maxDays?: number;
      reason: CoopsReason;
    }
  | undefined {
  const lower = message.toLowerCase();

  if (lower.includes('range limit exceeded')) {
    const maxDays = Number(RANGE_LIMIT_DAYS_PATTERN.exec(message)?.[1]);
    return {
      reason: 'date_range_exceeded',
      ...(Number.isSafeInteger(maxDays) && maxDays > 0 ? { maxDays } : {}),
    };
  }

  // Currents survey stations reject omitted bin with a specific "cannot be null or empty"
  // phrasing that also starts with "Wrong Bin Number:" — check it before the generic bin rule.
  if (
    lower.includes('cannot be null or empty for the currents survey') ||
    (lower.includes('bin number') && lower.includes('cannot be null or empty'))
  ) {
    return { reason: 'bin_required' };
  }

  const binMatch = BIN_LIST_PATTERN.exec(message);
  if (binMatch?.[1] !== undefined) {
    const availableBins = binMatch[1]
      .split(',')
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((bin) => Number.isInteger(bin));
    return { reason: 'bin_unavailable', ...(availableBins.length > 0 ? { availableBins } : {}) };
  }
  if (lower.includes('wrong bin number')) {
    return { reason: 'bin_unavailable' };
  }

  // A blanket refusal for the whole class of station, at every datum — not a datum problem and
  // not an unknown ID. Checked before the datum and no-predictions branches, which both match it.
  if (lower.includes('great lakes') && lower.includes('predictions')) {
    return { reason: 'great_lakes_no_predictions' };
  }
  // The mirror refusal: `daily_mean` is published at Great Lakes stations only, so a coastal
  // station is rejected for the product rather than for its ID.
  if (lower.includes('great lakes') && lower.includes('daily mean')) {
    return { reason: 'great_lakes_only' };
  }

  // The datum wordings. CO-OPS names the datum on the water-level transport, and answers a
  // derived or out-of-set one with a fixed sentence instead.
  const datumMatch = DATUM_MISSING_PATTERN.exec(message);
  if (datumMatch?.[1] && datumMatch[1] === datumMatch[1].toUpperCase()) {
    return { reason: 'datum_unavailable' };
  }
  if (lower.includes('supported datum values') || lower.includes('wrong datum')) {
    return { reason: 'datum_unavailable' };
  }
  /*
   * The one ambiguous message. `No Predictions data was found. Please make sure the Datum input
   * is valid.` is byte-identical for a datum the station does not carry and for a subordinate
   * station's hourly or 6-minute request. Only the caller knows whether a successful
   * catalog lookup ruled out the latter.
   */
  if (lower.includes('make sure the datum input is valid')) {
    return {
      ambiguousPrediction: true,
      reason: requestedDatum && requestedDatum !== 'MLLW' ? 'datum_unavailable' : 'no_predictions',
    };
  }

  // A coverage statement about a station CO-OPS recognizes — not an unrecognized ID.
  if (lower.includes('not available from the requested station')) {
    return { reason: 'predictions_unavailable' };
  }
  /*
   * The product-and-window refusal, which reads as a plain absence but is not one. CO-OPS
   * answers HTTP 200 with this sentence when the product is not published at the station at
   * all, and also when it is but the window has not been verified yet — it verifies the
   * coarser products monthly, for the prior month. Separated from the bare `no data was
   * found` below so a caller can name the lag instead of guessing at an outage.
   */
  if (lower.includes('may not be offered at this station at the requested time')) {
    return { reason: 'product_not_offered' };
  }
  if (lower.includes('no predictions') || lower.includes('no data was found')) {
    return { reason: 'no_predictions' };
  }
  if (
    lower.includes('wrong station id') ||
    lower.includes('station not available') ||
    lower.includes('not a valid station') ||
    lower.includes('no data found') ||
    lower.includes('invalid station')
  ) {
    return { reason: 'station_error' };
  }
  if (lower.includes('no data') || lower.includes('no observations')) {
    return { reason: 'no_data' };
  }
  return undefined;
}

/**
 * Reads the CO-OPS message out of a captured HTTP error body. CO-OPS answers a rejected
 * parameter with the same `{"error":{"message":…}}` envelope it uses on a 200, so the body
 * classifies through the same matcher; a body that is not that envelope is matched as-is,
 * since the capture is length-bounded and may be a fragment.
 */
function coopsMessageFromBody(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: string } };
    return parsed.error?.message ?? body;
  } catch {
    return body;
  }
}

/**
 * The contract reason a throttled CO-OPS request carries. CO-OPS answers a burst of requests
 * from one address with HTTP 403 for about two minutes; its API documents per-customer
 * throttling but names neither the status nor the window, so both are what it was observed to do.
 */
const THROTTLED_REASON = 'upstream_throttled';

/**
 * The throttle, when `err` is the HTTP 403 CO-OPS sends while it is throttling this address.
 *
 * Read from the status, before any body classification — a 403 is the block whatever its body
 * says. Applied on the rejection path *after* `withRetry`: `RateLimited` is transient to the
 * retry loop, so mapping it inside the closure would re-send the request into the block. The
 * upstream body stays off the error. The error carries only the reason: the framework fills the
 * calling tool's declared recovery for it at the handler boundary.
 */
function throttledError(err: unknown): McpError | undefined {
  if (!(err instanceof McpError)) return;
  if (err.data?.status !== 403) return;
  return rateLimited(
    'CO-OPS refused the request with HTTP 403, which it returns while it throttles a burst of requests from one address.',
    { reason: THROTTLED_REASON, retryable: true, status: 403 },
    { cause: err },
  );
}

/**
 * The `failed` outcome of a best-effort side read, for an `upstream` failure — one about the
 * answer CO-OPS gave. The caller's cancellation and anything else is rethrown.
 */
function failedRead(
  err: unknown,
  ctx: Context,
  upstream: boolean,
): { kind: 'failed'; throttled: boolean } {
  if (ctx.signal.aborted || !upstream) throw err;
  return { kind: 'failed', throttled: throttledError(err) !== undefined };
}

/** Whether a CO-OPS rejection is the throttle, for callers that fold it into their own failure. */
export function isCoopsThrottled(err: unknown): boolean {
  return err instanceof McpError && err.data?.reason === THROTTLED_REASON;
}

const DATA_URL = 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter';
const MDAPI_STATIONS = 'https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations';
const stationDetails = z.object({ id: z.string(), removed: z.string() });
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * One deadline for a best-effort catalog lookup, across every catalog it reads, their retries,
 * and backoff. A lookup only refines a hint or a pre-check, so it gives up well inside the
 * 60-second client request timeout rather than spending it.
 */
const CATALOG_LOOKUP_BUDGET_MS = 15_000;

/** The request's signal, plus the catalog-lookup budget. */
function lookupDeadline(ctx: Context): AbortSignal {
  return AbortSignal.any([ctx.signal, AbortSignal.timeout(CATALOG_LOOKUP_BUDGET_MS)]);
}

interface CacheEntry {
  fetchedAt: number;
  stations: CoopsStation[];
}

/**
 * A sea-level trend read in flight, shared by every lookup that arrives while it runs. `waiters`
 * counts the lookups still waiting on it; the last to cancel aborts the request through
 * `controller`, so a read nobody waits for does not run on.
 */
interface TrendLoad {
  controller: AbortController;
  promise: Promise<SeaLevelTrendRead>;
  settled: boolean;
  waiters: number;
}

/**
 * What the water-level catalogs and station details say about a failed observation request.
 *
 *   'gauge'    — listed in `waterlevels` or `historicwl`; `station` is that row, whose `greatlakes`
 *                flag decides which datums read it
 *   'retired'  — station details give a removal date, with a catalog row when available
 *   'no_gauge' — in neither, so it has never had one; `tideStation` is its `tidepredictions` row
 *                when that catalog lists it
 *   'unknown'  — a catalog the answer depends on could not be read
 */
export type GaugeLookup =
  | { kind: 'gauge'; station: CoopsStation }
  | { kind: 'retired'; removedDate: string; station?: CoopsStation }
  | { kind: 'no_gauge'; tideStation?: CoopsStation }
  | { kind: 'unknown' };

/**
 * Outcome of checking CO-OPS catalogs (`waterlevels`, `historicwl`, `tidepredictions`) after
 * `htf_annual.json` returns an empty `AnnualFloodCount[]`:
 *
 * - `'known'`     — listed in at least one catalog (case-insensitive)
 * - `'not_found'` — all three catalogs answered and none listed the station ID
 * - `'unknown'`   — not found in the catalogs that answered, and at least one catalog failed
 */
export type FloodStationCatalogCheck = 'known' | 'not_found' | 'unknown';

/** `A`, `A or B`, `A, B, or C`. */
function joinOr(items: readonly string[]): string {
  if (items.length <= 2) return items.join(' or ');
  return `${items.slice(0, -1).join(', ')}, or ${items.at(-1)}`;
}

/**
 * The retry for a datum CO-OPS rejected at a station that has (or may have) a gauge: the planes
 * that read the station, never the one just rejected. A Great Lakes station carries no tidal
 * datum, so it is offered its own three; a coastal one the chart datum and its station datum.
 *
 * Two sources that look authoritative are deliberately not used: the `supported Datum values`
 * list inside a CO-OPS rejection is station-specific and provably incomplete (it omits STND and
 * CRD at stations where both return data), and the per-station `datums.json` endpoint names its
 * datums differently from the data API and lists ones the data API rejects.
 */
export function datumRetryHint(stationId: string, rejected: string, greatLakes: boolean): string {
  const retry = (lead: string, planes: readonly (readonly [string, string])[]) =>
    `${lead} Retry with datum ${joinOr(
      planes.filter(([datum]) => datum !== rejected).map(([datum, gloss]) => `${datum} (${gloss})`),
    )}.`;

  if (greatLakes) {
    return retry(`Station ${stationId} is a Great Lakes station and carries no tidal datum.`, [
      ['STND', "the station's own datum"],
      ['IGLD', 'its elevation on the International Great Lakes Datum'],
      ['LWD', 'height above Low Water Datum'],
    ]);
  }
  const lead =
    rejected === 'NAVD'
      ? `Station ${stationId} has no NAVD88 tie.`
      : `Station ${stationId} does not carry datum ${rejected}.`;
  return retry(lead, [
    ['MLLW', 'the US nautical chart datum'],
    ['STND', "the station's own datum, which reads any gauge"],
  ]);
}

/**
 * The recovery for a station CO-OPS recognizes but that has never had a water-level gauge: a
 * gauge nearby, and the predicted tide at the station itself when it is a tide-prediction
 * station. The tide-prediction row carries the coordinates the nearby search needs.
 */
export function noGaugeHint(stationId: string, tideStation: CoopsStation | undefined): string {
  if (!tideStation) {
    return `Find a water-level station near it with noaa_marine_find_stations and types=["water_level"].`;
  }
  return `Find a water-level station nearby with noaa_marine_find_stations, latitude ${tideStation.lat}, longitude ${tideStation.lng}, and types=["water_level"]. For the predicted tide at station ${stationId}, call noaa_marine_get_tide_predictions with that station_id.`;
}

/** Nearby active-gauge recovery after the requested period starts beyond the removal date. */
export function retiredGaugeHint(station: CoopsStation | undefined): string {
  const coordinates =
    Number.isFinite(station?.lat) && Number.isFinite(station?.lng) && station
      ? `, latitude ${station.lat}, longitude ${station.lng},`
      : '';
  return `Find a nearby active gauge with noaa_marine_find_stations${coordinates} and types=["water_level"].`;
}

// --- Station metadata records ---

/**
 * How long a per-station mdapi metadata read waits on CO-OPS. It runs after the primary series
 * has already succeeded and only adds to that answer, so it gives up after a few seconds rather
 * than holding the call.
 */
const STATION_RECORD_BUDGET_MS = 5_000;

/** A level CO-OPS has not set for the station arrives as null. */
const floodLevel = z.number().nullish();

/** The flood levels a station record carries, under CO-OPS's names. */
const floodLevelsRecord = z.object({
  nos_minor: floodLevel,
  nos_moderate: floodLevel,
  nos_major: floodLevel,
  nws_minor: floodLevel,
  nws_moderate: floodLevel,
  nws_major: floodLevel,
  action: floodLevel,
});

/** One disclaimer object in `stations[0].disclaimers.disclaimers[]`. */
const stationDisclaimerEntry = z.object({
  name: z.string().nullish(),
  text: z.string().nullish(),
});

/** One station's mdapi record, read with `expand=floodlevels,datums,disclaimers&units=metric`. */
const stationRecord = z.object({
  stations: z.tuple([
    z.object({
      id: z.string(),
      greatlakes: z.boolean(),
      observedst: z.boolean().nullish(),
      floodlevels: floodLevelsRecord.nullable(),
      datums: z
        .object({
          epoch: z.string().nullish(),
          units: z.literal('meters'),
          datums: z.array(z.object({ name: z.string(), value: z.number().nullable() })).nullable(),
        })
        .nullable(),
      disclaimers: z
        .object({
          disclaimers: z.array(stationDisclaimerEntry).nullish(),
        })
        .nullish(),
    }),
  ]),
});

/** Bare mdapi station record (`stations/{id}.json`), carrying only ID and `observedst`. */
const stationObservedDstRecord = z.object({
  stations: z.tuple([
    z.object({
      id: z.string(),
      observedst: z.boolean().nullish(),
    }),
  ]),
});

/** A flood level CO-OPS publishes: NOS high-tide-flooding thresholds, NWS flood categories. */
export type FloodLevelKey = keyof z.infer<typeof floodLevelsRecord>;

/** The flood levels in CO-OPS's order — NOS minor to major, NWS minor to major, then action. */
export const FLOOD_LEVEL_KEYS: readonly FloodLevelKey[] = floodLevelsRecord.keyof().options;

/**
 * A station's mdapi metadata: flood levels and datum planes in meters above its station datum
 * (STND), tidal datum epoch, normalized station disclaimers, and daylight-saving flag.
 */
export interface StationRecord {
  /** Trimmed `datums.epoch` (e.g. `"1983-2001"`), or null when absent or blank. */
  datumEpoch: string | null;
  /** Height of each plane in the station's datums list, by its list name; null values left out. */
  datums: ReadonlyMap<string, number>;
  /** Normalized plain-text station disclaimers from `stations[0].disclaimers.disclaimers[]`. */
  disclaimers: readonly string[];
  /** The levels CO-OPS publishes for the station, or null when it publishes none. */
  floodLevels: Readonly<Partial<Record<FloodLevelKey, number>>> | null;
  greatLakes: boolean;
  /** Whether the station keeps daylight time, or null when omitted from the station record. */
  observedst: boolean | null;
}

/**
 * The station metadata read's outcome. `failed` is every way the read produced no usable record —
 * a non-2xx, a timeout, a body that is not the station's record — with `throttled` set for the
 * HTTP 403 CO-OPS sends while it throttles this address.
 */
export type StationRecordRead =
  { kind: 'read'; data: StationRecord } | { kind: 'failed'; throttled: boolean };

/** Where a datum's zero sits in a station record. */
type DatumPlane =
  { kind: 'listed'; name: string } | { kind: 'station' } | { kind: 'great_lakes_station' };

/**
 * Each water-level datum's place in a station record. CO-OPS states flood levels on the station
 * datum (STND), and its datums list gives each plane's height above STND — three of them under
 * names of its own. The list also carries entries that are not heights (HWI and LWI are lunitidal
 * intervals in hours; DHQ, DLQ, GT, and MN are ranges), so a datum is read only through this
 * table, never by matching its name in the list. STND is the levels' own zero, and a Great Lakes
 * station's STND is IGLD.
 */
const FLOOD_DATUM_PLANES = {
  MLLW: { kind: 'listed', name: 'MLLW' },
  MHHW: { kind: 'listed', name: 'MHHW' },
  MHW: { kind: 'listed', name: 'MHW' },
  MTL: { kind: 'listed', name: 'MTL' },
  MSL: { kind: 'listed', name: 'MSL' },
  MLW: { kind: 'listed', name: 'MLW' },
  NAVD: { kind: 'listed', name: 'NAVD88' },
  LWD: { kind: 'listed', name: 'GL_LWD' },
  CRD: { kind: 'listed', name: 'CRD_OFFSET' },
  STND: { kind: 'station' },
  IGLD: { kind: 'great_lakes_station' },
} as const satisfies Record<string, DatumPlane>;

/** A datum the water-level product accepts, as the data API spells it. */
export type WaterLevelDatum = keyof typeof FLOOD_DATUM_PLANES;

/**
 * Height of `datum`'s zero above the station datum, in meters. Undefined when the record does not
 * place it: a plane its datums list lacks or leaves null, or IGLD at a station that is not on the
 * Great Lakes.
 */
export function datumZeroAboveStnd(
  data: StationRecord,
  datum: WaterLevelDatum,
): number | undefined {
  const plane: DatumPlane = FLOOD_DATUM_PLANES[datum];
  switch (plane.kind) {
    case 'listed':
      return data.datums.get(plane.name);
    case 'station':
      return 0;
    case 'great_lakes_station':
      return data.greatLakes ? 0 : undefined;
  }
}

export class CoopsService {
  private readonly applicationId: string;
  private readonly stationCache = new Map<CoopsStationType, CacheEntry>();
  /** The resolved states, and the catalog lists they were resolved from. */
  private resolvedStates?: { catalogs: CoopsCatalogs; states: ReadonlyMap<string, StationState> };

  // AppConfig and StorageService accepted for init-pattern consistency; not used at runtime
  constructor(
    _config: AppConfig,
    _storage: StorageService,
    serverConfig: Pick<ServerConfig, 'applicationId'>,
  ) {
    this.applicationId = serverConfig.applicationId;
  }

  /**
   * Fetch (or return cached) station list for the given type. `signal` defaults to the request's;
   * a best-effort lookup passes one that also carries its own deadline.
   */
  async getStations(
    type: CoopsStationType,
    ctx: Context,
    signal: AbortSignal = ctx.signal,
  ): Promise<CoopsStation[]> {
    const entry = this.stationCache.get(type);
    if (entry && Date.now() - entry.fetchedAt < CACHE_TTL_MS) {
      return entry.stations;
    }

    const stations = await withRetry(
      async () => {
        const url = `${MDAPI_STATIONS}.json?type=${type}&application=${encodeURIComponent(this.applicationId)}`;
        const response = await fetchWithTimeout(url, 15_000, ctx, { signal });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed: CoopsStationListResponse = JSON.parse(text);
        return parsed.stations ?? [];
      },
      {
        operation: `CoopsService.getStations(${type})`,
        context: ctx,
        baseDelayMs: 2000,
        maxRetries: 2,
        signal,
      },
    ).catch((err: unknown) => {
      throw throttledError(err) ?? err;
    });

    this.stationCache.set(type, { stations, fetchedAt: Date.now() });
    ctx.log.debug('CO-OPS station list cached', { type, count: stations.length });
    return stations;
  }

  /**
   * A station's row in one catalog, read best-effort for a hint or a pre-check: the row, `null`
   * when the catalog does not list the station, or `undefined` when the catalog could not be read
   * before `deadline` (by default the request's signal plus a 15-second budget). The caller's
   * cancellation is rethrown, never read as an unreadable catalog.
   */
  async findStation(
    type: CoopsStationType,
    stationId: string,
    ctx: Context,
    deadline: AbortSignal = lookupDeadline(ctx),
  ): Promise<CoopsStation | null | undefined> {
    try {
      const stations = await this.getStations(type, ctx, deadline);
      const target = stationId.toUpperCase();
      return stations.find((s) => s.id.toUpperCase() === target) ?? null;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      return;
    }
  }

  /**
   * Returns the catalog-cased ID for a CO-OPS current station from already-cached `currents` or
   * `currentpredictions` catalogs with zero upstream requests, or `undefined` when neither
   * non-expired cache lists `stationId`.
   */
  cachedCanonicalCurrentId(stationId: string): string | undefined {
    const now = Date.now();
    const target = stationId.toUpperCase();
    for (const type of ['currents', 'currentpredictions'] as const) {
      const entry = this.stationCache.get(type);
      if (!entry || now - entry.fetchedAt >= CACHE_TTL_MS) continue;
      const match = entry.stations.find((s) => s.id.toUpperCase() === target);
      if (match) return match.id;
    }
    return undefined;
  }

  /**
   * Best-effort lookup of a CO-OPS current station's canonical catalog ID across `currents` then
   * `currentpredictions` under one shared deadline (reusing warm caches when populated). Returns
   * `undefined` when neither catalog lists the station or catalogs cannot be read; caller
   * cancellation propagates.
   */
  async resolveCanonicalCurrentId(stationId: string, ctx: Context): Promise<string | undefined> {
    ctx.signal.throwIfAborted();
    const deadline = lookupDeadline(ctx);
    for (const type of ['currents', 'currentpredictions'] as const) {
      const row = await this.findStation(type, stationId, ctx, deadline);
      if (row) return row.id;
    }
    return undefined;
  }

  /**
   * Best-effort lookup of a station name from `currentpredictions` then `currents`, used when
   * `product=currents` returns `"null"` or blank `metadata.name` and mdapi metadata could not
   * supply a name. Caller cancellation propagates.
   */
  async findCurrentStationName(stationId: string, ctx: Context): Promise<string | undefined> {
    const deadline = lookupDeadline(ctx);
    for (const type of ['currentpredictions', 'currents'] as const) {
      const row = await this.findStation(type, stationId, ctx, deadline);
      const name = cleanStationName(row?.name);
      if (name) return name;
    }
    return undefined;
  }

  /**
   * Whether the non-meter CO-OPS catalogs confirm `stationId` is a known CO-OPS station that is
   * not an active current meter. Best-effort under one deadline; returns false when catalogs
   * cannot confirm it, and propagates caller cancellation.
   */
  async isKnownNonMeterStation(stationId: string, ctx: Context): Promise<boolean> {
    const deadline = lookupDeadline(ctx);
    const activeMeter = await this.findStation('currents', stationId, ctx, deadline);
    if (activeMeter) return false;
    for (const type of [
      'waterlevels',
      'tidepredictions',
      'currentpredictions',
      'historicwl',
    ] as const) {
      const row = await this.findStation(type, stationId, ctx, deadline);
      if (row) return true;
    }
    return false;
  }

  /**
   * Checks `waterlevels`, `historicwl`, and `tidepredictions` (case-insensitively) under one
   * shared lookup deadline to distinguish an uncovered real CO-OPS station (`'known'`) from an
   * unknown station ID (`'not_found'`) when `htf_annual.json` returns `[]`. Short-circuits on
   * the first match; returns `'unknown'` if any catalog could not be read so callers never
   * misreport an unreachable catalog as `station_not_found`. Caller cancellation propagates.
   */
  async checkFloodStationCatalogs(
    stationId: string,
    ctx: Context,
  ): Promise<FloodStationCatalogCheck> {
    ctx.signal.throwIfAborted();
    const deadline = lookupDeadline(ctx);
    let anyUnavailable = false;
    for (const type of ['waterlevels', 'historicwl', 'tidepredictions'] as const) {
      const row = await this.findStation(type, stationId, ctx, deadline);
      if (row) return 'known';
      if (row === undefined) anyUnavailable = true;
    }
    return anyUnavailable ? 'unknown' : 'not_found';
  }

  /**
   * Best-effort recovery lookup under one deadline. An active gauge needs only the active
   * catalog. An inactive station may have a removal date in its details. A datum failure also
   * distinguishes stations that never had a gauge.
   */
  async lookupGauge(
    stationId: string,
    ctx: Context,
    purpose: 'datum' | 'retirement' = 'datum',
  ): Promise<GaugeLookup> {
    const deadline = lookupDeadline(ctx);
    const active = await this.findStation('waterlevels', stationId, ctx, deadline);
    if (active === undefined) return { kind: 'unknown' };
    if (active) return { kind: 'gauge', station: active };

    const historic = await this.findStation('historicwl', stationId, ctx, deadline);
    // Preserve the existing datum recovery before spending the remaining budget on details.
    const needsTideRecovery = historic === null && purpose === 'datum';
    const tideStation = needsTideRecovery
      ? await this.findStation('tidepredictions', stationId, ctx, deadline)
      : undefined;
    const removedDate = await this.gaugeRemovalDate(stationId, ctx, deadline);
    if (removedDate) {
      const station =
        historic ??
        (needsTideRecovery
          ? tideStation
          : await this.findStation('tidepredictions', stationId, ctx, deadline));
      return { kind: 'retired', removedDate, ...(station ? { station } : {}) };
    }
    if (historic) return { kind: 'gauge', station: historic };
    if (historic === undefined || purpose === 'retirement') return { kind: 'unknown' };
    return tideStation ? { kind: 'no_gauge', tideStation } : { kind: 'no_gauge' };
  }

  /** One best-effort details request, within the same deadline as the catalog reads. */
  private async gaugeRemovalDate(
    stationId: string,
    ctx: Context,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    try {
      signal.throwIfAborted();
      const url = `${MDAPI_STATIONS}/${encodeURIComponent(stationId)}/details.json?application=${encodeURIComponent(this.applicationId)}`;
      const response = await fetchWithTimeout(url, CATALOG_LOOKUP_BUDGET_MS, ctx, { signal });
      const details = stationDetails.safeParse(await response.json());
      signal.throwIfAborted();
      if (!details.success || details.data.id !== stationId) return;
      const removed = details.data.removed;
      if (removed.length !== 19 || removed[10] !== ' ') return;
      const date = removed.slice(0, 10);
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(removed.slice(11))) return;
      if (validateCoopsDateRange(date, date).ok) return date;
    } catch (err) {
      if (ctx.signal.aborted) throw err;
    }
    return undefined;
  }

  /**
   * Station ID (uppercased) → parsed station record (`floodlevels`, `datums`, `disclaimers`,
   * `observedst`), kept for 6 hours. Operational failures throw inside `getOrLoad` and are never
   * cached; concurrent callers for the same station share one in-flight read.
   */
  private readonly stationRecordCache = new BoundedCache<StationRecord>({
    name: 'coops-station-record',
    maxBytes: 4 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * One station's mdapi metadata (`expand=floodlevels,datums,disclaimers&units=metric`): flood
   * levels, datum planes, tidal datum epoch, normalized station disclaimers (from
   * `stations[0].disclaimers.disclaimers[]` only — real-time `notices` stay out of the 6-hour
   * cache), and `observedst`. Best-effort: one request within {@link STATION_RECORD_BUDGET_MS},
   * never retried, failures uncached and returned as `failed`; caller cancellation propagates.
   */
  async readStationRecord(stationId: string, ctx: Context): Promise<StationRecordRead> {
    const key = stationId.toUpperCase();
    try {
      const data = await this.stationRecordCache.getOrLoad(
        key,
        async (signal) => {
          // Yield one microtask so BoundedCache attaches the caller's abort listener before
          // fetch runs (prevents a synchronous abort inside fetch from missing the listener).
          await Promise.resolve();
          signal.throwIfAborted();
          const url = `${MDAPI_STATIONS}/${encodeURIComponent(stationId)}.json?expand=floodlevels,datums,disclaimers&units=metric&application=${encodeURIComponent(this.applicationId)}`;
          const response = await fetchWithTimeout(url, STATION_RECORD_BUDGET_MS, ctx, { signal });
          const text = await response.text();
          this.detectHtmlError(text);
          const parsed = stationRecord.safeParse(JSON.parse(text));
          const station = parsed.success ? parsed.data.stations[0] : undefined;
          if (!station || station.id.toUpperCase() !== key) {
            ctx.log.warning('CO-OPS station record did not parse as the requested station', {
              stationId,
            });
            throw serviceUnavailable(
              'CO-OPS station record did not parse as the requested station',
            );
          }

          const floodLevels: Partial<Record<FloodLevelKey, number>> = {};
          for (const floodKey of FLOOD_LEVEL_KEYS) {
            const level = station.floodlevels?.[floodKey];
            if (typeof level === 'number') floodLevels[floodKey] = level;
          }
          return {
            datumEpoch: station.datums?.epoch?.trim() || null,
            datums: new Map(
              (station.datums?.datums ?? []).flatMap(({ name, value }) =>
                value === null ? [] : [[name, value] as const],
              ),
            ),
            disclaimers: normalizeStationDisclaimers(station.disclaimers?.disclaimers),
            floodLevels: Object.keys(floodLevels).length > 0 ? floodLevels : null,
            greatLakes: station.greatlakes,
            observedst: station.observedst ?? null,
          };
        },
        { signal: ctx.signal },
      );
      return { kind: 'read', data };
    } catch (err) {
      return failedRead(err, ctx, err instanceof McpError || err instanceof SyntaxError);
    }
  }

  /**
   * `(station_id, datum, units)` → parsed DPAPI `toptenwaterlevels` outcome, cached for 6 hours.
   * Transport, HTTP, timeout, HTML, and schema/JSON failures throw inside `getOrLoad` and are
   * never cached.
   */
  private readonly topTenCache = new BoundedCache<TopTenCachedOutcome>({
    name: 'coops-top-ten',
    maxBytes: 4 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Reads up to ten historical highest water levels for a station, datum, and unit system from
   * CO-OPS DPAPI (`toptenwaterlevels`). Best-effort: one request within
   * {@link TOP_TEN_WATER_LEVELS_BUDGET_MS}, never retried, cached 6 hours per
   * `(station_id, datum, units)` on deterministic parsed outcomes (`ok`, `empty`,
   * `unsupported_datum`, `mismatch`); operational failures are uncached and returned as `failed`.
   * Caller cancellation propagates untouched.
   */
  async readTopTenWaterLevels(
    stationId: string,
    datum: WaterLevelDatum,
    units: TopTenUnitSystem,
    ctx: Context,
  ): Promise<TopTenWaterLevelsRead> {
    const key = `${stationId.trim().toUpperCase()}:${datum}:${units}`;
    try {
      return await this.topTenCache.getOrLoad(
        key,
        async (signal) => {
          await Promise.resolve();
          signal.throwIfAborted();
          const params = new URLSearchParams({
            name: 'toptenwaterlevels',
            station: stationId,
            units,
            datum,
            application: this.applicationId,
          });
          const url = `${TOP_TEN_WATER_LEVELS_URL}?${params}`;
          const response = await fetchWithTimeout(url, TOP_TEN_WATER_LEVELS_BUDGET_MS, ctx, {
            signal,
          });
          const text = await response.text();
          this.detectHtmlError(text);
          return parseTopTenWaterLevels(text, { stationId, datum, units });
        },
        { signal: ctx.signal },
      );
    } catch (err) {
      return failedRead(err, ctx, err instanceof McpError || err instanceof SyntaxError);
    }
  }

  /**
   * Station ID (uppercased) → parsed `htf_annual.json` annual flood-day counts, cached for 6
   * hours. Operational failures (HTTP errors, 403 throttling, timeouts, HTML, malformed payloads)
   * throw inside `getOrLoad` and are never cached; concurrent callers share one in-flight read.
   */
  private readonly htfAnnualCache = new BoundedCache<ParsedAnnualFloodData>({
    name: 'coops-htf-annual',
    maxBytes: 4 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Station ID (uppercased) + calendar year (`${stationId}:${year}`) → parsed `htf_monthly.json`
   * coverage outcome (`ok` with `maxMonth`, or `empty`), cached for 6 hours. Operational failures
   * throw inside `getOrLoad` and stay uncached.
   */
  private readonly htfMonthlyCache = new BoundedCache<HtfMonthlyCachedOutcome>({
    name: 'coops-htf-monthly',
    maxBytes: 2 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Station ID (uppercased) → parsed `htf_met_year_annual_outlook.json` outcome (`ok` or `empty`),
   * cached for 6 hours. Operational failures throw inside `getOrLoad` and stay uncached.
   */
  private readonly htfOutlookCache = new BoundedCache<HtfOutlookCachedOutcome>({
    name: 'coops-htf-outlook',
    maxBytes: 2 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Station ID (uppercased) → parsed `htf_projection_decadal.json` outcome (`ok` or `empty`),
   * cached for 6 hours. Operational failures throw inside `getOrLoad` and stay uncached.
   */
  private readonly htfProjectionsCache = new BoundedCache<HtfProjectionsCachedOutcome>({
    name: 'coops-htf-projections',
    maxBytes: 4 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Primary High Tide Flooding read (`htf_annual.json?station={id}`): retried on transient
   * failures via `withRetry`, cached 6 hours per station ID (case-insensitive) on valid parsed
   * JSON (including empty `AnnualFloodCount: []`), with HTTP 403 mapped to `upstream_throttled`
   * after `withRetry` (never retried). Caller cancellation propagates untouched.
   */
  async fetchAnnualFloodCounts(stationId: string, ctx: Context): Promise<ParsedAnnualFloodData> {
    ctx.signal.throwIfAborted();
    const key = stationId.trim().toUpperCase();
    return await this.htfAnnualCache.getOrLoad(
      key,
      async (signal) => {
        await Promise.resolve();
        signal.throwIfAborted();
        return await withRetry(
          async () => {
            const params = new URLSearchParams({
              station: stationId,
              application: this.applicationId,
            });
            const url = `${HTF_ANNUAL_URL}?${params}`;
            const response = await fetchWithTimeout(url, HTF_PRIMARY_TIMEOUT_MS, ctx, { signal });
            const text = await response.text();
            this.detectHtmlError(text);
            return parseAnnualFloodCounts(text, stationId);
          },
          {
            operation: 'CoopsService.fetchAnnualFloodCounts',
            context: ctx,
            baseDelayMs: 1000,
            maxRetries: 3,
            signal,
          },
        ).catch((err: unknown) => {
          throw throttledError(err) ?? err;
        });
      },
      { signal: ctx.signal },
    );
  }

  /**
   * Shared best-effort cached loader for optional HTF side reads (`monthly`, `outlook`, and
   * `projections`): single 5-second request, never retried, cached 6 hours on valid parsed
   * outcomes, operational failures uncached and returned as `failed`; caller cancellation
   * propagates untouched.
   */
  private async readOptionalHtf<T extends object>(
    opts: {
      cache: BoundedCache<T>;
      endpoint: string;
      key: string;
      parse: (text: string) => T;
      query: Record<string, string>;
    },
    ctx: Context,
  ): Promise<T | { kind: 'failed'; throttled: boolean }> {
    ctx.signal.throwIfAborted();
    try {
      return await opts.cache.getOrLoad(
        opts.key,
        async (signal) => {
          await Promise.resolve();
          signal.throwIfAborted();
          const params = new URLSearchParams({
            ...opts.query,
            application: this.applicationId,
          });
          const response = await fetchWithTimeout(
            `${opts.endpoint}?${params}`,
            HTF_OPTIONAL_BUDGET_MS,
            ctx,
            { signal },
          );
          const text = await response.text();
          this.detectHtmlError(text);
          return opts.parse(text);
        },
        { signal: ctx.signal },
      );
    } catch (err) {
      return failedRead(err, ctx, err instanceof McpError || err instanceof SyntaxError);
    }
  }

  /**
   * Best-effort read of monthly HTF coverage for one calendar year
   * (`htf_monthly.json?station={id}&year={year}`). Always passes `year` so payloads stay ~3 KB
   * instead of multi-decade history (~366 KB). Single 5-second request, never retried, cached
   * 6 hours per `(station, year)` on valid `ok` / `empty` responses; operational failures are
   * uncached and returned as `failed`. Caller cancellation propagates untouched.
   */
  readHtfMonthlyCoverage(
    stationId: string,
    year: number,
    ctx: Context,
  ): Promise<HtfMonthlyCoverageRead> {
    return this.readOptionalHtf(
      {
        cache: this.htfMonthlyCache,
        endpoint: HTF_MONTHLY_URL,
        key: `${stationId.trim().toUpperCase()}:${year}`,
        query: { station: stationId, year: String(year) },
        parse: (text) => parseHtfMonthlyCoverage(text, stationId, year),
      },
      ctx,
    );
  }

  /**
   * Best-effort read of the latest meteorological-year (May–April) HTF annual outlook
   * (`htf_met_year_annual_outlook.json`). Single 5-second request, never retried, cached 6 hours
   * on valid `ok` / `empty` responses; operational failures are uncached and returned as `failed`.
   * Caller cancellation propagates untouched.
   */
  readHtfAnnualOutlook(stationId: string, ctx: Context): Promise<HtfOutlookRead> {
    return this.readOptionalHtf(
      {
        cache: this.htfOutlookCache,
        endpoint: HTF_OUTLOOK_URL,
        key: stationId.trim().toUpperCase(),
        query: { station: stationId },
        parse: (text) => parseHtfAnnualOutlook(text, stationId),
      },
      ctx,
    );
  }

  /**
   * Best-effort read of decadal HTF projections (`htf_projection_decadal.json`, 2020–2100 across
   * five SLR scenarios). Single 5-second request, never retried, cached 6 hours on valid `ok` /
   * `empty` responses; operational failures (including HTTP 500 HTML) are uncached and returned as
   * `failed`. Caller cancellation propagates untouched.
   */
  readHtfDecadalProjections(stationId: string, ctx: Context): Promise<HtfProjectionsRead> {
    return this.readOptionalHtf(
      {
        cache: this.htfProjectionsCache,
        endpoint: HTF_PROJECTION_DECADAL_URL,
        key: stationId.trim().toUpperCase(),
        query: { station: stationId },
        parse: (text) => parseHtfDecadalProjections(text, stationId),
      },
      ctx,
    );
  }

  /**
   * Station ID (uppercased) → parsed current-meter metadata (`expand=deployments,bins`), cached
   * for 6 hours. Operational failures throw inside `getOrLoad` and are never cached; concurrent
   * callers for the same station share one in-flight read.
   */
  private readonly currentMeterCache = new BoundedCache<CurrentMeterMetadata>({
    name: 'coops-current-meter',
    maxBytes: 4 * 1024 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * One station's current-meter metadata (`mdapi/prod/webapi/stations/{id}.json?expand=deployments,bins`):
   * top-level deployment dates, bin depths (in meters), default `real_time_bin`, `observedst`,
   * and whether the station has current-meter `deployments`/`bins`. Best-effort: 5-second timeout,
   * never retried, cached 6 hours on valid parsed station records; operational failures are
   * uncached and returned as `failed`. Caller cancellation propagates untouched.
   */
  async readCurrentMeterMetadata(stationId: string, ctx: Context): Promise<CurrentMeterRead> {
    const key = stationId.toUpperCase();
    try {
      const data = await this.currentMeterCache.getOrLoad(
        key,
        async (signal) => {
          await Promise.resolve();
          signal.throwIfAborted();
          const url = `${MDAPI_STATIONS}/${encodeURIComponent(stationId)}.json?expand=deployments,bins&application=${encodeURIComponent(this.applicationId)}`;
          const response = await fetchWithTimeout(url, CURRENT_METER_BUDGET_MS, ctx, { signal });
          const text = await response.text();
          this.detectHtmlError(text);
          const parsed = parseCurrentMeterMetadata(text, stationId);
          if (!parsed) {
            ctx.log.warning('CO-OPS current-meter record did not parse as the requested station', {
              stationId,
            });
            throw serviceUnavailable(
              'CO-OPS current-meter record did not parse as the requested station',
            );
          }
          return parsed;
        },
        { signal: ctx.signal },
      );
      return { kind: 'read', data };
    } catch (err) {
      return failedRead(err, ctx, err instanceof McpError || err instanceof SyntaxError);
    }
  }

  /**
   * Station ID (uppercased) → `observedst` flag from bare `stations/{id}.json` reads, cached for
   * the catalog lifetime. Operational failures throw inside `getOrLoad` and are never cached;
   * a valid station record that omits `observedst` caches `null`.
   */
  private readonly stationDstCache = new BoundedCache<boolean | null>({
    name: 'coops-station-dst',
    maxBytes: 256 * 1024,
    ttlMs: CACHE_TTL_MS,
  });

  /**
   * Reads a station's `observedst` flag from already-cached metadata (`stationRecordCache`,
   * `currentMeterCache`, `stationDstCache`, or cached `waterlevels`/`historicwl`/`currents`
   * catalogs) with zero upstream requests. Returns `null` when no non-expired cache entry carries
   * a boolean value.
   */
  cachedStationObservedDst(stationId: string): boolean | null {
    const now = Date.now();
    const key = stationId.toUpperCase();

    const record = this.stationRecordCache.get(key);
    if (record && record.observedst !== null) {
      return record.observedst;
    }

    const meter = this.currentMeterCache.get(key);
    if (meter && meter.observedst !== null) {
      return meter.observedst;
    }

    const cachedDst = this.stationDstCache.get(key);
    if (typeof cachedDst === 'boolean') return cachedDst;

    for (const type of ['waterlevels', 'historicwl', 'currents'] as const) {
      const entry = this.stationCache.get(type);
      if (!entry || now - entry.fetchedAt >= CACHE_TTL_MS) continue;
      const match = entry.stations.find((s) => s.id.toUpperCase() === key);
      if (typeof match?.observedst === 'boolean') return match.observedst;
    }

    return null;
  }

  /**
   * Whether a station observes daylight saving time (`observedst`). Checks already-cached
   * `stationRecordCache`, `currentMeterCache`, `stationDstCache`, and
   * `waterlevels`/`historicwl`/`currents` catalogs first; on a miss fetches bare
   * `stations/{id}.json` (5 s budget, no retry, 6-hour cache, operational failures uncached).
   * Returns `null` when omitted or unreadable; caller cancellation propagates.
   */
  async readStationObservedDst(stationId: string, ctx: Context): Promise<boolean | null> {
    ctx.signal.throwIfAborted();
    const cached = this.cachedStationObservedDst(stationId);
    if (cached !== null) return cached;

    const key = stationId.toUpperCase();
    // A valid station or meter record already cached with omitted observedst settles null without
    // spending a bare stations/{id}.json fetch.
    if (
      this.stationRecordCache.get(key) !== undefined ||
      this.currentMeterCache.get(key) !== undefined
    ) {
      return null;
    }
    try {
      return await this.stationDstCache.getOrLoad(
        key,
        async (signal) => {
          await Promise.resolve();
          signal.throwIfAborted();
          const url = `${MDAPI_STATIONS}/${encodeURIComponent(stationId)}.json?application=${encodeURIComponent(this.applicationId)}`;
          const response = await fetchWithTimeout(url, STATION_RECORD_BUDGET_MS, ctx, { signal });
          const text = await response.text();
          this.detectHtmlError(text);
          const parsed = stationObservedDstRecord.safeParse(JSON.parse(text));
          const station = parsed.success ? parsed.data.stations[0] : undefined;
          if (!station || station.id.toUpperCase() !== key) {
            ctx.log.warning('CO-OPS station record did not parse as the requested station', {
              stationId,
            });
            throw serviceUnavailable(
              'CO-OPS station record did not parse as the requested station',
            );
          }
          return station.observedst ?? null;
        },
        { signal: ctx.signal },
      );
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (err instanceof McpError || err instanceof SyntaxError) return null;
      throw err;
    }
  }

  /**
   * Station ID → resolved state for the catalog lists `getStations` returned. The lists are
   * the cached arrays themselves, so the same lists mean the same catalogs: the resolution is
   * reused until one of them is refetched, and recomputed once when it is.
   */
  stationStates(catalogs: CoopsCatalogs): ReadonlyMap<string, StationState> {
    const cached = this.resolvedStates;
    if (
      cached?.catalogs.tide === catalogs.tide &&
      cached.catalogs.current === catalogs.current &&
      cached.catalogs.waterLevel === catalogs.waterLevel &&
      cached.catalogs.currents === catalogs.currents
    ) {
      return cached.states;
    }
    const states = resolveStationStates(catalogs);
    this.resolvedStates = { catalogs, states };
    return states;
  }

  /**
   * Pre-warm the most-used station lists. Called during server setup.
   * Errors are caught and logged — pre-warm is best-effort.
   */
  async preWarm(ctx: Context): Promise<void> {
    await Promise.allSettled([
      this.getStations('tidepredictions', ctx),
      this.getStations('currentpredictions', ctx),
    ]);
  }

  /** Fetch tide predictions for a station over a date range. */
  async fetchTidePredictions(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      datum: string;
      time_zone: string;
      units: string;
      interval: keyof typeof TIDE_INTERVALS;
    },
    ctx: Context,
  ): Promise<{ predictions: CoopsPredictionRow[]; stationName: string }> {
    return await withRetry(
      async () => {
        const url = this.buildDataUrl({
          station: params.station,
          product: 'predictions',
          begin_date: params.begin_date,
          end_date: params.end_date,
          datum: params.datum,
          time_zone: params.time_zone,
          units: params.units,
          interval: TIDE_INTERVALS[params.interval],
          format: 'json',
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        this.checkCoopsError(parsed, params.datum);
        const predictions: CoopsPredictionRow[] = parsed.predictions ?? [];
        // Station name isn't in this response; caller handles it
        return { predictions, stationName: parsed.metadata?.name ?? params.station };
      },
      {
        operation: 'CoopsService.fetchTidePredictions',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 3,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err, params.datum));
  }

  /**
   * Fetch observed water levels for a station from one of the four water-level products —
   * `water_level`, `hourly_height`, `high_low`, or `daily_mean`.
   */
  async fetchWaterLevel(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      datum: string;
      /** CO-OPS product name. Decides the row cadence and which keys the rows carry. */
      product: string;
      time_zone: string;
      units: string;
    },
    ctx: Context,
  ): Promise<{ data: CoopsDataRow[]; stationName: string }> {
    return await withRetry(
      async () => {
        /*
         * `daily_mean` is served in local standard time only. CO-OPS does not reject another
         * value — it shifts every row by the daylight offset, so a `lst_ldt` request comes
         * back stamped 18:00 the previous day and carrying the next day's mean. Forced here,
         * at the transport that knows the constraint, rather than trusted to each caller.
         */
        const timeZone = params.product === 'daily_mean' ? 'lst' : params.time_zone;
        const url = this.buildDataUrl({
          station: params.station,
          product: params.product,
          begin_date: params.begin_date,
          end_date: params.end_date,
          datum: params.datum,
          time_zone: timeZone,
          units: params.units,
          format: 'json',
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        this.checkCoopsError(parsed, params.datum);
        return { data: parsed.data ?? [], stationName: parsed.metadata?.name ?? params.station };
      },
      {
        operation: 'CoopsService.fetchWaterLevel',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 3,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err, params.datum));
  }

  /**
   * Fetch the `monthly_mean` product: one row per station-month of tidal datums and extremes.
   *
   * CO-OPS rejects the product without a `time_zone` (HTTP 400), and with `lst` it answers one
   * month past `end_date` — the caller drops that overrun month by its `year`/`month`, which is
   * the only calendar the rows carry. Sent as `lst` here, at the transport that knows the rule.
   */
  async fetchMonthlyMeans(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      datum: string;
      units: string;
    },
    ctx: Context,
  ): Promise<{ data: CoopsMonthlyMeanRow[]; stationName: string }> {
    return await withRetry(
      async () => {
        const url = this.buildDataUrl({
          station: params.station,
          product: 'monthly_mean',
          begin_date: params.begin_date,
          end_date: params.end_date,
          datum: params.datum,
          time_zone: 'lst',
          units: params.units,
          format: 'json',
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        this.checkCoopsError(parsed, params.datum);
        return { data: parsed.data ?? [], stationName: parsed.metadata?.name ?? params.station };
      },
      {
        operation: 'CoopsService.fetchMonthlyMeans',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 3,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err, params.datum));
  }

  // --- Sea-level trends ---

  /** NOAA's trend list per unit system — complete answers only — for the catalog lifetime. */
  private readonly trendCache = new Map<
    TrendUnitSystem,
    { fetchedAt: number; read: SeaLevelTrendRead }
  >();
  private readonly trendLoads = new Map<TrendUnitSystem, TrendLoad>();

  /**
   * NOAA's published sea-level trend for a station, best-effort: one request within
   * {@link SEA_LEVEL_TRENDS_BUDGET_MS}, never retried, shared by concurrent lookups in the same
   * unit system. Every failed read — a non-2xx, a timeout, a body that is not the list, an
   * incomplete answer without a readable row for the station — comes back as `failed`, and only
   * a complete answer is cached. The caller's cancellation, and any error that is not about the
   * upstream answer, propagate.
   */
  async getSeaLevelTrend(
    stationId: string,
    units: TrendUnitSystem,
    ctx: Context,
  ): Promise<SeaLevelTrendLookup> {
    const cached = this.trendCache.get(units);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      return stationTrend(cached.read, stationId);
    }
    let read: SeaLevelTrendRead;
    try {
      read = await this.awaitTrendLoad(units, ctx);
    } catch (err) {
      return failedRead(err, ctx, err instanceof McpError);
    }
    if (!read.complete) {
      ctx.log.debug('NOAA sea-level trend answer was incomplete', {
        units,
        readableTrends: read.trends.size,
      });
    }
    return stationTrend(read, stationId);
  }

  /**
   * Joins the trend read in flight for `units`, or starts one. The caller's cancellation rejects
   * this caller alone, with its own reason; the read is aborted only once no caller waits on it.
   */
  private async awaitTrendLoad(units: TrendUnitSystem, ctx: Context): Promise<SeaLevelTrendRead> {
    const { signal } = ctx;
    signal.throwIfAborted();
    const load = this.trendLoads.get(units) ?? this.startTrendLoad(units, ctx);
    const cancelled = Promise.withResolvers<never>();
    const onAbort = () => cancelled.reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    load.waiters += 1;
    try {
      // The race leaves the shared read running for the others; the last caller out stops it.
      return await Promise.race([load.promise, cancelled.promise]);
    } finally {
      signal.removeEventListener('abort', onAbort);
      load.waiters -= 1;
      if (load.waiters === 0 && !load.settled) {
        load.controller.abort();
        if (this.trendLoads.get(units) === load) this.trendLoads.delete(units);
      }
    }
  }

  /** Starts the trend read for `units`, logging under the context of the lookup that started it. */
  private startTrendLoad(units: TrendUnitSystem, ctx: Context): TrendLoad {
    const controller = new AbortController();
    const load: TrendLoad = {
      controller,
      settled: false,
      waiters: 0,
      promise: this.readTrendList(units, controller.signal, ctx).finally(() => {
        load.settled = true;
        if (this.trendLoads.get(units) === load) this.trendLoads.delete(units);
      }),
    };
    this.trendLoads.set(units, load);
    return load;
  }

  private async readTrendList(
    units: TrendUnitSystem,
    signal: AbortSignal,
    ctx: Context,
  ): Promise<SeaLevelTrendRead> {
    const params = new URLSearchParams(
      units === 'metric'
        ? { units: 'metric', application: this.applicationId }
        : { application: this.applicationId },
    );
    const url = `${SEA_LEVEL_TRENDS_URL}?${params}`;
    const response = await fetchWithTimeout(url, SEA_LEVEL_TRENDS_BUDGET_MS, ctx, { signal });
    const text = await response.text();
    this.detectHtmlError(text);
    const read = readSeaLevelTrends(text);
    if (read.complete) {
      this.trendCache.set(units, { fetchedAt: Date.now(), read });
      ctx.log.debug('NOAA sea-level trend list cached', { units, count: read.trends.size });
    }
    return read;
  }

  /**
   * Fetch the prediction series paired with a water-level request (companion fetch). The
   * interval matches the observed product's cadence — `6` for `water_level`, `h` for
   * `hourly_height`, `hilo` for `high_low` — so the two series describe the same instants.
   */
  async fetchWaterLevelPredictions(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      datum: string;
      /** CO-OPS prediction interval, as the API spells it: `6`, `h`, or `hilo`. */
      interval: string;
      time_zone: string;
      units: string;
    },
    ctx: Context,
  ): Promise<CoopsPredictionRow[]> {
    return await withRetry(
      async () => {
        const url = this.buildDataUrl({
          station: params.station,
          product: 'predictions',
          begin_date: params.begin_date,
          end_date: params.end_date,
          datum: params.datum,
          time_zone: params.time_zone,
          units: params.units,
          interval: params.interval,
          format: 'json',
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        // Predictions can fail for some stations — caller degrades gracefully
        if (parsed.error) return [];
        return (parsed.predictions ?? []) as CoopsPredictionRow[];
      },
      {
        operation: 'CoopsService.fetchWaterLevelPredictions',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 2,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err, params.datum));
  }

  /** Fetch current predictions for a station, optionally for a specific depth bin. */
  async fetchCurrentPredictions(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      time_zone: string;
      units: string;
      interval: string;
      /** Depth bin to predict for. Omitted lets CO-OPS pick its default. */
      bin?: number;
    },
    ctx: Context,
  ): Promise<{
    events?: CoopsCurrentRow[];
    predictions?: CoopsCurrent6MinRow[];
    /**
     * CO-OPS's own sentence, returned where the event array belongs — it says
     * "Currents are weak and variable" for a station whose currents it will not
     * predict as flood/ebb/slack events. A real answer, not an absent one.
     */
    statement?: string;
    stationName: string;
  }> {
    return await withRetry(
      async () => {
        // CO-OPS currents_predictions API accepts "6" not "6min"; translate the user-facing enum.
        const apiInterval = params.interval === '6min' ? '6' : params.interval;
        const url = this.buildDataUrl({
          station: params.station,
          product: 'currents_predictions',
          begin_date: params.begin_date,
          end_date: params.end_date,
          time_zone: params.time_zone,
          units: params.units,
          interval: apiInterval,
          format: 'json',
          ...(params.bin !== undefined ? { bin: String(params.bin) } : {}),
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        this.checkCoopsError(parsed);
        // CO-OPS puts a string where the array belongs when it will not predict discrete
        // events for the station. Carry the sentence through — it is the answer.
        const rawCp = parsed.current_predictions?.cp;
        const cp: (CoopsCurrentRow | CoopsCurrent6MinRow)[] = Array.isArray(rawCp) ? rawCp : [];
        const statement = typeof rawCp === 'string' ? rawCp : undefined;
        const stationName: string = parsed.metadata?.name ?? params.station;
        const shared = { ...(statement !== undefined ? { statement } : {}), stationName };
        // A subordinate bin answers a 6-minute request with the same event series as
        // MAX_SLACK. CO-OPS supplies Type on each event and omits it on continuous rows.
        const first = cp[0];
        if (params.interval === 'MAX_SLACK' || (first && 'Type' in first)) {
          return { events: cp as CoopsCurrentRow[], ...shared };
        }
        return { predictions: cp as CoopsCurrent6MinRow[], ...shared };
      },
      {
        operation: 'CoopsService.fetchCurrentPredictions',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 3,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err));
  }

  /** Fetch observed current-meter readings (`product=currents`), optionally for a specific bin. */
  async fetchObservedCurrents(
    params: {
      station: string;
      begin_date: string;
      end_date: string;
      time_zone: string;
      units: string;
      /** Depth bin to read. Omitted lets CO-OPS pick the active meter's default bin. */
      bin?: number;
    },
    ctx: Context,
  ): Promise<{
    data: CoopsObservedCurrentRow[];
    /** Sanitized station name from `metadata.name`, omitted when blank or literal `"null"`. */
    stationName?: string;
  }> {
    return await withRetry(
      async () => {
        const url = this.buildDataUrl({
          station: params.station,
          product: 'currents',
          begin_date: params.begin_date,
          end_date: params.end_date,
          time_zone: params.time_zone,
          units: params.units,
          format: 'json',
          ...(params.bin !== undefined ? { bin: String(params.bin) } : {}),
        });
        const response = await fetchWithTimeout(url, 20_000, ctx, {
          signal: ctx.signal,
        });
        const text = await response.text();
        this.detectHtmlError(text);
        const parsed = JSON.parse(text);
        this.checkCoopsError(parsed);
        const data: CoopsObservedCurrentRow[] = Array.isArray(parsed.data) ? parsed.data : [];
        const stationName = cleanStationName(parsed.metadata?.name);
        return { data, ...(stationName !== undefined ? { stationName } : {}) };
      },
      {
        operation: 'CoopsService.fetchObservedCurrents',
        context: ctx,
        baseDelayMs: 1000,
        maxRetries: 3,
        signal: ctx.signal,
      },
    ).catch((err: unknown) => this.rethrowClassified(err));
  }

  private buildDataUrl(params: Record<string, string>): string {
    const p = new URLSearchParams({
      ...params,
      application: this.applicationId,
    });
    return `${DATA_URL}?${p.toString()}`;
  }

  private detectHtmlError(text: string): void {
    if (/^\s*<(!DOCTYPE\s+html|html[\s>])/i.test(text)) {
      throw serviceUnavailable(
        'CO-OPS API returned HTML instead of JSON — likely rate-limited or temporarily unavailable.',
      );
    }
  }

  private checkCoopsError(parsed: unknown, requestedDatum?: string): void {
    const p = parsed as CoopsErrorResponse | Record<string, unknown>;
    if (!(p && typeof p === 'object' && 'error' in p && p.error)) return;
    const errObj = p.error as { message?: string };
    const message = errObj.message ?? 'Unknown CO-OPS error';

    // Deterministic domain errors — map to typed reasons; no retry warranted.
    const classified = classifyCoopsMessage(message, requestedDatum);
    if (classified) {
      throw new CoopsBodyError(classified.reason, `CO-OPS error: ${message}`, classified);
    }

    // Unknown CO-OPS error — generic ServiceUnavailable.
    throw serviceUnavailable(`CO-OPS error: ${message}`);
  }

  /**
   * Re-throws an HTTP failure as the throttle when CO-OPS answered 403, and otherwise as a typed
   * `CoopsBodyError` when its captured body carries a message the classifier recognizes — CO-OPS
   * rejects a bad bin with an HTTP 400 whose body names the station's real bins, and a datum the
   * station does not carry with a 400 whose body names the datum, which is the recovery the
   * caller needs in both cases. Anything else bubbles unchanged so the tool's generic status
   * handling still applies.
   */
  private rethrowClassified(err: unknown, requestedDatum?: string): never {
    const throttled = throttledError(err);
    if (throttled) throw throttled;
    const data =
      err instanceof McpError ? (err.data as Record<string, unknown> | undefined) : undefined;
    if (typeof data?.body === 'string') {
      const message = coopsMessageFromBody(data.body);
      const classified = classifyCoopsMessage(message, requestedDatum);
      if (classified) {
        throw new CoopsBodyError(classified.reason, `CO-OPS error: ${message}`, {
          ...classified,
          cause: err,
        });
      }
    }
    throw err;
  }
}

// --- Init/accessor pattern ---

let _service: CoopsService | undefined;

export function initCoopsService(
  config: AppConfig,
  storage: StorageService,
  serverConfig: Pick<ServerConfig, 'applicationId'>,
): void {
  _service = new CoopsService(config, storage, serverConfig);
}

export function getCoopsService(): CoopsService {
  if (!_service) {
    throw new Error('CoopsService not initialized — call initCoopsService() in setup()');
  }
  return _service;
}
