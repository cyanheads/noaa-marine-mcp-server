/**
 * @fileoverview noaa_marine_get_water_level tool — observed water levels with paired predictions.
 * @module mcp-server/tools/definitions/noaa-marine-get-water-level.tool
 */

import { type Context, tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema, offsetSchema } from '@/mcp-server/tools/limit-clamp.js';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import {
  datumRetryHint,
  datumZeroAboveStnd,
  FLOOD_LEVEL_KEYS,
  type FloodLevelKey,
  type GaugeLookup,
  getCoopsService,
  isCoopsBodyError,
  isCoopsThrottled,
  noGaugeHint,
  retiredGaugeHint,
  type StationRecordRead,
  type WaterLevelDatum,
} from '@/services/coops/coops-service.js';
import {
  autumnDstNotice,
  awaitsVerification,
  beginsAfterStationDate,
  COOPS_DATE_FORM,
  dstClockChangeDates,
  isSpringDstSkippedHour,
  type StationClock,
  validateCoopsDateRange,
} from '@/services/coops/date-range.js';
import { pageDisclosure, pageNotice, pagePairedRows } from '@/services/coops/row-page.js';
import { extractDatumEpoch } from '@/services/coops/station-disclaimers.js';
import type { TopTenWaterLevelsRead } from '@/services/coops/top-ten-water-levels.js';
import type { CoopsPredictionRow, CoopsStation } from '@/services/coops/types.js';

/** The observed water-level cadences this tool serves, one CO-OPS product each. */
type WaterLevelInterval = '6min' | 'hourly' | 'high_low' | 'daily_mean';

/**
 * How CO-OPS classifies an observed extreme on the `high_low` product. It pads the
 * single-letter values to two characters, so the raw `ty` is matched against these after a
 * trim and an unrecognized code is dropped rather than widening the output's enum.
 */
const HIGH_LOW_CLASSES = ['H', 'HH', 'L', 'LL'] as const;

function highLowClass(ty: string | undefined): (typeof HIGH_LOW_CLASSES)[number] | undefined {
  const trimmed = ty?.trim();
  return HIGH_LOW_CLASSES.find((value) => value === trimmed);
}

const heightAtTime = z.object({
  time: z.string().describe('Timestamp as returned in the observation series.'),
  value: z.number().describe('Observed height in the requested units and datum.'),
  inferred: z
    .boolean()
    .optional()
    .describe(
      'True when CO-OPS flagged this extreme height as inferred rather than directly measured. Absent for directly measured rows and preliminary 6min rows.',
    ),
});
type HeightAtTime = z.infer<typeof heightAtTime>;

interface WaterLevelIntervalSpec {
  /** Largest span CO-OPS accepts for the product, in days, enforced before the call. */
  maxDays: number;
  /** Interval for the paired prediction series, as the API spells it. Null where none exists. */
  predictionInterval: string | null;
  product: string;
  /** Whether an exact-time observed/predicted join is meaningful for this cadence. */
  residual: boolean;
  /** Why no residual is reported, for the cadences that report none. */
  residualNotice?: string;
}

/**
 * What each `interval` value resolves to upstream.
 *
 * The products are not interchangeable views of one series: only `water_level` carries a
 * quality flag, only `high_low` carries a classification, `daily_mean` has no paired
 * prediction series at all, and each has its own CO-OPS range ceiling. Coarser is not
 * automatically smaller either — a year of hourly rows outweighs a month of 6-minute ones —
 * so the range ceiling bounds the request and `limit` bounds the page.
 */
const WATER_LEVEL_INTERVALS: Record<WaterLevelInterval, WaterLevelIntervalSpec> = {
  '6min': { maxDays: 31, predictionInterval: '6', product: 'water_level', residual: true },
  hourly: { maxDays: 365, predictionInterval: 'h', product: 'hourly_height', residual: true },
  high_low: {
    maxDays: 365,
    predictionInterval: 'hilo',
    product: 'high_low',
    residual: false,
    residualNotice:
      'Observed high and low waters do not occur at the predicted extreme times, so an exact-time join matches only a small fraction of the events and no residual is reported for the high_low interval. Compare the two series by time to judge a surge.',
  },
  daily_mean: {
    maxDays: 3655,
    predictionInterval: null,
    product: 'daily_mean',
    residual: false,
    residualNotice:
      'CO-OPS publishes no prediction series paired with the daily_mean product, so this interval carries no comparison series and no residual.',
  },
};

/**
 * Whether the `waterlevels` catalog marks the station Great Lakes. Undefined when the
 * catalog could not be read or does not carry the station — a request is then spent
 * upstream rather than refused on a catalog that could not confirm it.
 */
async function isGreatLakesStation(stationId: string, ctx: Context): Promise<boolean | undefined> {
  const station = await getCoopsService().findStation('waterlevels', stationId, ctx);
  return station ? Boolean(station.greatlakes) : undefined;
}

/** Datums CO-OPS accepts at Great Lakes water-level stations. */
const GREAT_LAKES_DATUMS: ReadonlySet<WaterLevelDatum> = new Set(['STND', 'IGLD', 'LWD']);

/** Whether a catalog lookup positively identified a Great Lakes gauge (active or retired). */
function isGreatLakesGauge(gauge: GaugeLookup): boolean {
  return (gauge.kind === 'gauge' || gauge.kind === 'retired') && gauge.station?.greatlakes === true;
}

type GreatLakesHighLowRetirement =
  | { kind: 'pre_removal'; note: string }
  | { kind: 'post_removal'; note: string; station: CoopsStation | undefined };

/**
 * Message and recovery hint when a confirmed Great Lakes station is queried with
 * `interval="high_low"`, which CO-OPS does not publish at Great Lakes gauges. When the
 * window starts wholly after a confirmed removal date, keeps the nearby-gauge search while
 * warning against `high_low` at Great Lakes gauges.
 */
function greatLakesHighLowFailure(
  stationId: string,
  datum: WaterLevelDatum,
  retirement?: GreatLakesHighLowRetirement,
): { hint: string; message: string } {
  const note = retirement?.note ?? '';
  const datumClause = GREAT_LAKES_DATUMS.has(datum)
    ? ''
    : `, with datum STND, IGLD, or LWD (Great Lakes stations do not carry ${datum})`;
  const message = `Station ${stationId} is a Great Lakes station, and CO-OPS publishes no high_low water-level data at Great Lakes stations.${note}`;
  const hint =
    retirement?.kind === 'post_removal'
      ? `${retiredGaugeHint(retirement.station)} CO-OPS publishes no high_low water-level data at Great Lakes gauges, so request interval "hourly" or "6min" for extremes or "daily_mean" for daily levels${datumClause}.`
      : `Use interval "hourly" or "6min" to read extremes for station ${stationId}, or "daily_mean" for daily water levels${datumClause}.`;
  return { hint, message };
}

/**
 * The station's clock from the `waterlevels` catalog, for placing its local date. Undefined when
 * the catalog could not be read or does not carry the station — the future-window check then
 * falls back to a bound that leaves the window to CO-OPS.
 */
async function waterLevelStationClock(
  stationId: string,
  ctx: Context,
): Promise<StationClock | undefined> {
  const station = await getCoopsService().findStation('waterlevels', stationId, ctx);
  if (typeof station?.timezonecorr !== 'number') return;
  return { utcOffsetHours: station.timezonecorr, observesDst: station.observedst === true };
}

/** Meters in a foot — the factor between CO-OPS's metric and english heights. */
const METERS_PER_FOOT = 0.3048;

/** How each flood level reads in `content[]`. */
const FLOOD_LEVEL_LABELS: Record<FloodLevelKey, string> = {
  nos_minor: 'NOS minor',
  nos_moderate: 'NOS moderate',
  nos_major: 'NOS major',
  nws_minor: 'NWS minor',
  nws_moderate: 'NWS moderate',
  nws_major: 'NWS major',
  action: 'NWS action',
};

/**
 * The next step after a failed side read: wait when CO-OPS is throttling this server, since an
 * immediate retry only re-sends into the block, and otherwise retry.
 */
function retryStep(throttled: boolean, what: string): string {
  return throttled
    ? `CO-OPS is temporarily refusing requests from this server after a burst of calls, so wait a couple of minutes before retrying for ${what}, and space successive calls.`
    : `Retry to obtain ${what}.`;
}

/** Safe short token (datum, unit, or station ID) that can be echoed directly in a notice. */
const SAFE_NOTICE_TOKEN = /^[A-Za-z0-9_-]{1,20}$/;

/**
 * The station's flood thresholds on the requested datum and units, or the notice saying why there
 * are none. Computed in meters from the record and converted after — mdapi's own feet values are
 * 0.01-ft roundings — so a threshold agrees with the observed heights it is read against.
 *
 * On station metadata failure, emits one consolidated notice covering flood_thresholds,
 * station_disclaimers, and datum_epoch rather than duplicating notices across the three fields.
 */
function floodThresholds(
  read: StationRecordRead,
  stationId: string,
  datum: WaterLevelDatum,
  units: 'english' | 'metric',
): { thresholds: Partial<Record<FloodLevelKey, number>> } | { notice: string } {
  if (read.kind === 'failed') {
    return {
      notice: `The station metadata read for station ${stationId} failed, so flood_thresholds, station_disclaimers, and datum_epoch are absent. The observations are still returned. ${retryStep(read.throttled, 'the station metadata')}`,
    };
  }
  const { floodLevels } = read.data;
  if (!floodLevels) {
    return {
      notice: `CO-OPS publishes no flood thresholds for station ${stationId}, so flood_thresholds is absent. The observed series is unaffected.`,
    };
  }
  const zero = datumZeroAboveStnd(read.data, datum);
  if (zero === undefined) {
    return {
      notice: `CO-OPS publishes flood thresholds for station ${stationId}, but the station's datums list does not place datum ${datum}, so flood_thresholds is absent. Request datum STND to read them on the station's own datum.`,
    };
  }
  const metersPerUnit = units === 'english' ? METERS_PER_FOOT : 1;
  const thresholds: Partial<Record<FloodLevelKey, number>> = {};
  for (const key of FLOOD_LEVEL_KEYS) {
    const level = floodLevels[key];
    if (level !== undefined) {
      thresholds[key] = Math.round(((level - zero) / metersPerUnit) * 1000) / 1000;
    }
  }
  return { thresholds };
}

/** Formats the distinct notice for any non-`ok` top-ten highest water levels outcome. */
function topTenNotice(
  read: Exclude<TopTenWaterLevelsRead, { kind: 'ok' }>,
  stationId: string,
  datum: WaterLevelDatum,
  units: 'english' | 'metric',
): string {
  switch (read.kind) {
    case 'unsupported_datum':
      return `CO-OPS does not support datum ${datum} for historical top-ten highest water levels at station ${stationId}, so highest_water_levels is omitted. Retry with a supported datum such as MLLW, NAVD, or STND (or IGLD/LWD on the Great Lakes) to read historical records.`;
    case 'mismatch': {
      const received = SAFE_NOTICE_TOKEN.test(read.received) ? read.received : undefined;
      if (read.field === 'datum' && received) {
        return `CO-OPS returned top-ten highest water levels on datum ${received} instead of requested ${datum} for station ${stationId}, so highest_water_levels is omitted.`;
      }
      if (read.field === 'units' && received) {
        return `CO-OPS returned top-ten highest water levels in units ${received} instead of requested ${read.expected} for station ${stationId}, so highest_water_levels is omitted.`;
      }
      if (read.field === 'station' && received) {
        return `CO-OPS returned top-ten highest water levels for station ${received} instead of requested ${stationId}, so highest_water_levels is omitted.`;
      }
      return `CO-OPS returned top-ten highest water levels with a ${read.field} mismatch for station ${stationId} (${datum}, ${units}), so highest_water_levels is omitted.`;
    }
    case 'empty':
      return `CO-OPS publishes no top-ten highest water levels for station ${stationId}, so highest_water_levels is omitted.`;
    case 'failed':
      return `The historical highest-water-levels read for station ${stationId} failed, so highest_water_levels is absent. The observations are still returned. ${retryStep(read.throttled, 'the highest water levels')}`;
  }
}

export const noaaMarineGetWaterLevel = tool('noaa_marine_get_water_level', {
  title: 'Get Water Level',
  description: `Observed water level, real-time or historical, for a CO-OPS water-level station, paired with tide predictions for the same period so the residual (observed − predicted) shows storm surge when positive and anomalous drawdown when negative. The interval selects the cadence: 6min (default) is the full curve, hourly and high_low cover months to a year of the same series at far fewer rows (CO-OPS publishes no high_low data at Great Lakes stations), and daily_mean serves Great Lakes stations only. Each interval carries its own CO-OPS range ceiling — 31 days for 6min, 365 for hourly and high_low, 3655 for daily_mean — rejected locally before the call, and only 6min and hourly report a residual. Observations and predictions are fetched independently, so when the prediction series is empty, predictions_status says whether CO-OPS has none for this station and range or the prediction fetch failed — the observed series returns either way, and residual_summary is present only when both series are and the cadence supports the join. The station metadata read also returns flood_thresholds on the requested datum and units, datum_epoch for tidal datums (MLLW, MLW, MSL, MTL, MHW, MHHW) when published, and any station_disclaimers CO-OPS attaches to the gauge; on failure, one notice explains their absence. Pass include_records: true to also fetch up to ten historical highest water levels (highest_water_levels) for the station on the requested datum and units (peak times are always GMT regardless of time_zone, and "00:00" may indicate an unknown peak time). A sensor outage leaves slots with no reading; those slots are dropped and counted in gaps_dropped (spring daylight-saving 02:00 blanks at DST-observing stations are not counted), and under time_zone "lst_ldt" CO-OPS omits the first (daylight-time) 01:00 hour on autumn clock-back dates with a notice pointing to time_zone "gmt" — so the observed series is continuous across the range only when both gaps_dropped and any clock-back notice are absent. Rows CO-OPS flagged as inferred carry inferred: true and are counted in inferred_count. Each call returns up to limit observations from offset, with the predictions in their time span; a range of at most limit observations returns whole, and a longer one reports rows_matched, rows_returned, and next_offset, the offset that reaches the rest. For annual high-tide flooding day counts, meteorological-year flood outlooks, and decadal sea-level-rise flood projections, use noaa_marine_get_flood_days. Use noaa_marine_find_stations first to resolve a station name or location to a valid station ID.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    station_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,20}$/)
      .describe(
        'CO-OPS water-level station ID (numeric, e.g. "9447130" for Seattle). Obtain from noaa_marine_find_stations with types=["water_level"].',
      ),
    begin_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".')
      .describe('Start date, YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".'),
    end_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".')
      .describe('End date (inclusive), YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".'),
    datum: z
      .enum(['MLLW', 'MHHW', 'MHW', 'MTL', 'MSL', 'MLW', 'NAVD', 'STND', 'IGLD', 'LWD', 'CRD'])
      .default('MLLW')
      .describe(
        "Datum the observed heights are referenced to. MLLW (default) is the US nautical chart datum, and MHHW (mean higher high water) is the flooding reference; MHW, MTL, MSL, and MLW are the other tidal planes. NAVD is NAVD88 and reads only where the station has an NAVD88 tie. STND is the station's own datum and is the plane that works where no tidal datum exists. IGLD and LWD apply at Great Lakes stations only, and CRD at Columbia River stations only. LWI and HWI are lunitidal intervals available in monthly means. A datum this station does not carry comes back as datum_unavailable, whose hint names a datum to retry with, and a station with no water-level gauge at all as no_gauge.",
      ),
    time_zone: z
      .enum(['lst_ldt', 'gmt', 'lst'])
      .default('lst_ldt')
      .describe(
        'Time zone for returned timestamps. lst_ldt = local standard/daylight time (default); gmt = UTC; lst = local standard time year-round. Overridden to lst on interval="daily_mean", which CO-OPS serves in local standard time only and otherwise stamps every row a day off.',
      ),
    units: z
      .enum(['english', 'metric'])
      .default('english')
      .describe('Unit system: english = feet; metric = meters.'),
    interval: z
      .enum(['6min', 'hourly', 'high_low', 'daily_mean'])
      .default('6min')
      .describe(
        'Observed cadence. 6min (default) is the full curve, 31 days per request, the only one carrying a quality flag. hourly is hourly heights, 365 days per request, and reports a residual against the hourly prediction series. high_low is the observed high and low waters with their H/HH/L/LL classification, 365 days per request, and reports no residual because observed extremes do not fall on predicted extreme times; CO-OPS publishes no high_low data at Great Lakes stations (fails with no_data — use hourly or 6min for extremes, or daily_mean for daily levels). daily_mean is the daily mean water level, 3655 days per request, published at Great Lakes stations only and with no paired prediction series; a coastal station comes back as great_lakes_only.',
      ),
    offset: offsetSchema(
      'Row offset into the matched observation series, for reading a range longer than one page. 0 (default) starts at the first row; pass the next_offset from a previous call to continue. An offset past the last row returns an empty page rather than an error.',
    ),
    limit: limitSchema(
      'noaa_marine_get_water_level',
      'Observation rows to return on this page; predictions cover the same time span.',
    ),
    include_records: z
      .boolean()
      .default(false)
      .describe(
        'When true, also fetch up to ten historical highest water levels (highest_water_levels) for the station on the requested datum and units. Peak times are always GMT regardless of time_zone, and "00:00" may indicate an unknown peak time. Defaults to false (zero extra requests).',
      ),
  }),
  inputAliases: { start_date: 'begin_date', startDate: 'begin_date' },

  output: z.object({
    station_id: z.string().describe('Station ID echoed from the request — for chaining.'),
    station_name: z.string().describe('Station name as returned by CO-OPS.'),
    datum: z
      .string()
      .describe('Tidal datum used — echoed for correct interpretation of water heights.'),
    datum_epoch: z
      .string()
      .optional()
      .describe(
        'Tidal datum epoch (e.g. "1983-2001" or "2012-2016") from CO-OPS station metadata. Present only for the six tidal datums (MLLW, MLW, MSL, MTL, MHW, MHHW) when published and non-empty; omitted for non-tidal datums (NAVD, STND, IGLD, LWD, CRD), when absent, or when the station metadata read fails.',
      ),
    units: z.string().describe('Height units: "english" (feet) or "metric" (meters).'),
    interval: z
      .enum(['6min', 'hourly', 'high_low', 'daily_mean'])
      .describe(
        'Observed cadence echoed from the request — the CO-OPS product these rows came from, and what decides whether quality, type, and residual_summary are populated.',
      ),
    observations: z
      .array(
        z
          .object({
            time: z.string().describe('Observation datetime in the requested time zone.'),
            value: z
              .number()
              .describe('Observed water height in the requested units relative to the datum.'),
            sigma: z
              .number()
              .optional()
              .describe(
                'Standard deviation of the water level sensor reading. Present on the 6min and hourly intervals; CO-OPS sends none for high_low or daily_mean.',
              ),
            quality: z
              .string()
              .optional()
              .describe(
                'Quality flag: p = preliminary, v = verified. Present on the 6min interval only — CO-OPS sends no flag with the hourly, high_low, or daily_mean products, which are verified data, so the field is absent rather than defaulted to preliminary.',
              ),
            type: z
              .enum(HIGH_LOW_CLASSES)
              .optional()
              .describe(
                'Observed extreme classification on the high_low interval: H = high water, HH = higher high water, L = low water, LL = lower low water. Absent on every other interval.',
              ),
            inferred: z
              .boolean()
              .optional()
              .describe(
                'True when CO-OPS flagged this height as inferred (first flag token "1" in f on hourly, high_low, daily_mean, or verified 6min with quality="v"). Absent for directly measured rows and preliminary 6min rows.',
              ),
          })
          .describe('A single observed water level reading at the requested cadence.'),
      )
      .describe(
        'Observed water level readings at the requested cadence — the whole matched series when it holds at most limit rows, otherwise the page of up to limit rows starting at offset. rows_matched and next_offset report what a page left behind.',
      ),
    predictions: z
      .array(
        z
          .object({
            time: z.string().describe('Prediction datetime in the requested time zone.'),
            value: z
              .number()
              .describe('Predicted water height in the requested units relative to the datum.'),
          })
          .describe('A single tide prediction.'),
      )
      .describe(
        'Paired tide predictions covering the same period as the returned observations, at the interval matching the observed cadence. Every prediction in the page span is included and none repeats across pages, so a page whose span crosses a sensor outage carries more predictions than observations. Always empty on the daily_mean interval, which has no paired series. Otherwise empty when CO-OPS returned no predictions for this station and range, or when the prediction fetch failed — predictions_status says which.',
      ),
    observed_extremes: z
      .object({
        max: heightAtTime.describe('Highest observation, using the earliest timestamp on ties.'),
        min: heightAtTime.describe('Lowest observation, using the earliest timestamp on ties.'),
      })
      .describe(
        'Highest and lowest observations at this cadence across the full matched series before paging. On daily_mean, both values are daily averages.',
      ),
    flood_thresholds: z
      .object({
        nos_minor: z.number().optional().describe("NOAA's minor high-tide-flooding threshold."),
        nos_moderate: z
          .number()
          .optional()
          .describe("NOAA's moderate high-tide-flooding threshold."),
        nos_major: z.number().optional().describe("NOAA's major high-tide-flooding threshold."),
        nws_minor: z.number().optional().describe('National Weather Service minor flood stage.'),
        nws_moderate: z
          .number()
          .optional()
          .describe('National Weather Service moderate flood stage.'),
        nws_major: z.number().optional().describe('National Weather Service major flood stage.'),
        action: z.number().optional().describe('National Weather Service action stage.'),
      })
      .optional()
      .describe(
        "The flood thresholds CO-OPS publishes for the station, as heights in the requested units (feet for english, meters for metric) on the requested datum, to read the observed heights against. Each level is present only when CO-OPS publishes it. The nos_ levels are NOAA's high-tide-flooding thresholds; the nws_ levels and action are National Weather Service flood categories. Absent when CO-OPS publishes none for the station, when the station's datums do not place the requested datum, or when the read failed — the notice says which. For annual counts of days exceeding these NOAA high-tide flooding thresholds, outlooks, and decadal projections, use noaa_marine_get_flood_days.",
      ),
    residual_summary: z
      .object({
        max_surge: z
          .number()
          .describe(
            'Maximum positive residual (observed − predicted) in the requested units (feet for english, meters for metric) — storm surge indicator. 0 when the observed level never rose above prediction in the range.',
          ),
        max_drawdown: z
          .number()
          .describe(
            'Maximum negative residual magnitude in the requested units (feet for english, meters for metric) — anomalous drawdown indicator. 0 when the observed level never fell below prediction in the range.',
          ),
        max_surge_at: z
          .string()
          .optional()
          .describe(
            'Earliest observation timestamp at the largest unrounded positive residual. Absent when no residual is positive.',
          ),
        max_drawdown_at: z
          .string()
          .optional()
          .describe(
            'Earliest observation timestamp at the largest unrounded drawdown. Absent when no residual is negative.',
          ),
      })
      .optional()
      .describe(
        'Summary of observed-minus-predicted residuals in the requested units, computed across the whole matched series rather than the returned page — so a paged response still reports the largest surge in the range. Present only on the 6min and hourly intervals, and only when both series are available; the notice says why it is absent on high_low and daily_mean.',
      ),
    station_disclaimers: z
      .array(z.string())
      .optional()
      .describe(
        'Operational cautions and notes CO-OPS attaches to this station, normalized to plain text with links rendered as "label (URL)". Omitted when the station has no disclaimers or when the station metadata read fails.',
      ),
    highest_water_levels: z
      .array(
        z
          .object({
            date: z.string().describe('Peak date, YYYY-MM-DD, as published by CO-OPS.'),
            time: z
              .string()
              .optional()
              .describe(
                'Peak time in GMT (HH:MM), always GMT regardless of time_zone; "00:00" may indicate an unknown peak time. Omitted when CO-OPS leaves it null or blank.',
              ),
            value: z
              .number()
              .describe(
                'Historical peak water height in the requested units relative to the requested datum.',
              ),
            event: z
              .string()
              .optional()
              .describe(
                'Storm or meteorological event name verbatim from CO-OPS (e.g. "Hurricane Betsy", "To Be Determined"). Omitted when null or blank.',
              ),
            source: z
              .string()
              .optional()
              .describe(
                'Measurement or record source verbatim from CO-OPS (e.g. "Observed Peak Water Level", "Inferred Water Level", "High Water Mark"). Omitted when null or blank.',
              ),
          })
          .describe('One historical highest water level record for the station.'),
      )
      .optional()
      .describe(
        'Up to ten historical highest water levels for the station in CO-OPS rank order, on the requested datum and units, returned only when include_records is true. Times are always GMT regardless of time_zone, and "00:00" may indicate an unknown peak time. Omitted when include_records is false, or when the datum is unsupported, the response mismatches the request, no records are published, or the read fails (see notice).',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'That limit was clamped to its cap, why the paired prediction series is missing or carries no residual, how many sample slots were dropped, where a recent hourly or daily mean series ends short of the requested range, why flood_thresholds, station_disclaimers, datum_epoch, or highest_water_levels are absent, any autumn daylight-saving clock-back date in an lst_ldt range where CO-OPS omits the first 01:00 hour, and what this page covers — whichever apply, composed into one string.',
      ),
    predictions_status: z
      .enum(['empty', 'unavailable'])
      .optional()
      .describe(
        'Present only when predictions is empty on an interval that has a paired series. "empty" means CO-OPS returned no prediction rows for this station and date range; "unavailable" means the prediction fetch failed, so no comparison series could be retrieved and the absence says nothing about the station. Absent when predictions were returned, and on the daily_mean interval, which has no paired series to report on.',
      ),
    gaps_dropped: z
      .number()
      .int()
      .optional()
      .describe(
        'Number of sample slots CO-OPS sent with no reading, dropped from observations (excluding spring daylight-saving 02:00 blanks at DST-observing stations under lst_ldt). Present only when there was at least one. Its absence does not cover the omitted first 01:00 hour on autumn clock-back dates under lst_ldt, which is disclosed in notice. rows_matched counts only the slots that carry a value.',
      ),
    inferred_count: z
      .number()
      .int()
      .optional()
      .describe(
        'Number of retained observations across the full matched series (before paging) that CO-OPS flagged as inferred. Present only when at least one retained observation was inferred; excludes dropped gap slots and preliminary 6min rows.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when this page stops short of the last matched observation, so further rows remain at next_offset. False on the final page and on a page past the end. Absent when the whole matched series was returned.',
      ),
    rows_matched: z
      .number()
      .int()
      .optional()
      .describe(
        'Observation rows the requested date range matched, before the page was cut. Absent when the whole matched series was returned.',
      ),
    rows_returned: z
      .number()
      .int()
      .optional()
      .describe(
        'Observation rows this page carries — the length of observations. Absent when the whole matched series was returned.',
      ),
    page_offset: z
      .number()
      .int()
      .optional()
      .describe(
        'Observation row offset this page starts at, echoed from the request. Absent when the whole matched series was returned.',
      ),
    next_offset: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe(
        'Offset to pass as offset on the next call, or null when this page reaches the last matched observation. Absent when the whole matched series was returned.',
      ),
  },

  errors: [
    {
      reason: 'station_name_given',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'station_id contains no digit, so it is a place name rather than a CO-OPS station ID, every one of which contains a digit. Rejected before any CO-OPS request.',
      recovery:
        'Resolve the place to a water-level station ID with noaa_marine_find_stations, query set to the name and types=["water_level"], or by latitude and longitude when no station carries the name, then call again with that ID.',
    },
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS returned an error for the station ID.',
      recovery:
        'Use noaa_marine_find_stations with types=["water_level"] to obtain a valid station ID.',
    },
    {
      reason: 'invalid_date_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'begin_date or end_date is not a real calendar date, or the range starts after it ends.',
      recovery:
        'Provide begin_date and end_date as real calendar dates, each as YYYYMMDD or YYYY-MM-DD, with begin_date on or before end_date.',
    },
    {
      reason: 'date_range_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: "Requested date range exceeds the selected interval's CO-OPS limit — 31 days for 6min, 365 for hourly and high_low, 3655 for daily_mean.",
      recovery:
        'Split the request into calls each within the limit named in the message, or select a coarser interval, which covers a longer span in one call.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Station exists but has no observed water-level data for the date range, including a window wholly after gauge removal, a verified-product window ending before the prior month, or interval="high_low" at a Great Lakes station (which CO-OPS does not publish).',
      recovery:
        'The station may be offline, or its record may begin after the window. Try a different date range or station.',
    },
    {
      reason: 'future_window',
      code: JsonRpcErrorCode.ValidationError,
      when: "begin_date is after the station's current date in the zone CO-OPS reads the dates in — the UTC date under time_zone gmt, the station's local date under lst and lst_ldt and on interval daily_mean — so no observation in the window exists yet.",
      recovery:
        'Request a window that begins on or before the current date. For the tide expected in this window, call noaa_marine_get_tide_predictions with this station_id, which serves tidal stations but not Great Lakes ones.',
    },
    {
      reason: 'no_gauge',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS rejected the datum at a station that is in neither its active nor its historic water-level station list, so the station has never had a water-level gauge and holds no observed water levels at any datum.',
      recovery:
        'Find a water-level station near it with noaa_marine_find_stations and types=["water_level"], or call noaa_marine_get_tide_predictions with this station_id when it is a tide-prediction station.',
    },
    {
      reason: 'great_lakes_only',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'interval="daily_mean" was requested for a coastal station — CO-OPS publishes water-level daily means at Great Lakes stations only.',
      recovery:
        'Retry with interval "6min", "hourly", or "high_low" at this station, or request daily_mean at a Great Lakes station.',
    },
    {
      reason: 'verified_data_lag',
      code: JsonRpcErrorCode.NotFound,
      when: 'The hourly, high_low, or daily_mean product reported no coverage for a window ending on or after the first day of the prior month, which CO-OPS may not have verified yet. A window confirmed to start after gauge removal, or interval="high_low" at a Great Lakes station, returns no_data.',
      recovery:
        'CO-OPS verifies these products monthly, for the prior month, so request a window ending before the first day of the prior month — or use interval "6min", whose preliminary data reaches the present.',
    },
    {
      reason: 'datum_unavailable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The station does not carry the requested datum — a Great Lakes station has no tidal datum, and NAVD reads only where the station has an NAVD88 tie.',
      recovery:
        'Retry with a datum this station carries — STND reads any water-level gauge, and the runtime hint names a datum to retry with, never the one just rejected.',
    },
    {
      reason: 'upstream_throttled',
      code: JsonRpcErrorCode.RateLimited,
      when: 'CO-OPS answered the observed-series request with HTTP 403, which it returns for about two minutes while it throttles a burst of requests from one address.',
      recovery:
        'The block is temporary. Wait a couple of minutes before calling again, and space successive CO-OPS calls rather than sending them back to back.',
      retryable: true,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const placeName = stationNameGuard(input.station_id, 'water_level');
    if (placeName) {
      throw ctx.fail('station_name_given', placeName.message, {
        recovery: { hint: placeName.hint },
      });
    }

    // Validate dates locally before calling CO-OPS — impossible calendar dates and
    // reversed ranges would otherwise return an HTTP 400 that reads as station_not_found.
    const range = validateCoopsDateRange(input.begin_date, input.end_date);
    if (!range.ok) {
      throw ctx.fail('invalid_date_range', range.error);
    }
    const spec = WATER_LEVEL_INTERVALS[input.interval];
    if (range.spanDays > spec.maxDays) {
      throw ctx.fail(
        'date_range_exceeded',
        `Date range of ${Math.ceil(range.spanDays)} days exceeds the ${spec.maxDays}-day CO-OPS limit for the ${input.interval} interval.`,
      );
    }

    /*
     * A window that starts after the station's current date can hold no observation, and CO-OPS
     * answers it with the same empty sentence it sends an outage or a window before the record —
     * or, on the coarser products, with the verification-lag one. Refused here, before any data
     * request, in the zone CO-OPS reads the dates in: daily_mean is served in LST only.
     */
    const timeZone = spec.product === 'daily_mean' ? 'lst' : input.time_zone;
    if (
      await beginsAfterStationDate(range.begin, timeZone, () =>
        waterLevelStationClock(input.station_id, ctx),
      )
    ) {
      throw ctx.fail(
        'future_window',
        `begin_date ${input.begin_date} is after the current date at station ${input.station_id} in time zone ${timeZone}, so CO-OPS holds no observations for the window yet.`,
      );
    }

    const svc = getCoopsService();
    const failGreatLakesHighLow = (retirement?: GreatLakesHighLowRetirement): never => {
      const failure = greatLakesHighLowFailure(input.station_id, input.datum, retirement);
      throw ctx.fail('no_data', failure.message, { recovery: { hint: failure.hint } });
    };
    const retirementNote = async (purpose: 'datum' | 'retirement') => {
      const gauge = await svc.lookupGauge(input.station_id, ctx, purpose);
      if (gauge.kind !== 'retired') return { gauge, note: '' };
      const note = ` The gauge was removed on ${gauge.removedDate}.`;
      if (range.beginDate > gauge.removedDate.replaceAll('-', '')) {
        if (input.interval === 'high_low' && isGreatLakesGauge(gauge)) {
          failGreatLakesHighLow({ kind: 'post_removal', note, station: gauge.station });
        }
        throw ctx.fail(
          'no_data',
          `Station ${input.station_id} has no observations for the requested range.${note}`,
          { recovery: { hint: retiredGaugeHint(gauge.station) } },
        );
      }
      return { gauge, note };
    };

    /*
     * CO-OPS restricts two coarse water-level products by region — `daily_mean` is Great Lakes
     * only, and `high_low` is never published at Great Lakes stations. The active `waterlevels`
     * catalog already marks both, so refuse confirmed mismatches before spending datagetter
     * calls (without eagerly reading `historicwl`, which the failure path consults for retired
     * gauges). An unreadable or non-matching catalog falls through to CO-OPS unchanged.
     */
    if (spec.product === 'daily_mean' || spec.product === 'high_low') {
      const greatLakes = await isGreatLakesStation(input.station_id, ctx);
      if (spec.product === 'daily_mean' && greatLakes === false) {
        throw ctx.fail(
          'great_lakes_only',
          `Station ${input.station_id} is a coastal station, and CO-OPS publishes the daily_mean water-level product at Great Lakes stations only.`,
          {
            recovery: {
              hint: `Station ${input.station_id} is not a Great Lakes station. Retry with interval "6min", "hourly", or "high_low" for this station, or request daily_mean at a Great Lakes station.`,
            },
          },
        );
      }
      if (spec.product === 'high_low' && greatLakes === true) {
        failGreatLakesHighLow();
      }
    }

    const params = {
      station: input.station_id,
      begin_date: range.beginDate,
      end_date: range.endDate,
      datum: input.datum,
      time_zone: input.time_zone,
      units: input.units,
    };

    // Fetch observed water level and its paired predictions in parallel. daily_mean has no
    // paired series, so nothing is requested for it rather than a request being spent and
    // its emptiness reported as a fact about the station.
    const [obsResult, predResult] = await Promise.allSettled([
      svc.fetchWaterLevel({ ...params, product: spec.product }, ctx),
      spec.predictionInterval === null
        ? Promise.resolve<CoopsPredictionRow[]>([])
        : svc.fetchWaterLevelPredictions({ ...params, interval: spec.predictionInterval }, ctx),
    ]);

    if (obsResult.status === 'rejected') {
      const err = obsResult.reason;
      // CO-OPS body-level errors carry a typed coopsReason — map to contract reasons.
      if (isCoopsBodyError(err)) {
        /*
         * CO-OPS rejects the datum at a station that has never had a gauge, too. The catalogs tell
         * the two apart, read on this failure path only: `waterlevels` lists the active gauges and
         * `historicwl` the stations with a record, so one in neither has no water levels at any
         * datum. A catalog that cannot be read leaves the datum retry standing.
         */
        if (err.coopsReason === 'datum_unavailable') {
          const { gauge, note } = await retirementNote('datum');
          if (gauge.kind === 'no_gauge') {
            throw ctx.fail(
              'no_gauge',
              `Station ${input.station_id} has no water-level gauge, so CO-OPS holds no observed water levels for it at any datum.`,
              { recovery: { hint: noGaugeHint(input.station_id, gauge.tideStation) } },
            );
          }
          const greatLakes = isGreatLakesGauge(gauge);
          if (input.interval === 'high_low' && greatLakes) {
            failGreatLakesHighLow({ kind: 'pre_removal', note });
          }
          throw ctx.fail(
            'datum_unavailable',
            `Station ${input.station_id} does not carry datum ${input.datum}.${note}`,
            { recovery: { hint: datumRetryHint(input.station_id, input.datum, greatLakes) } },
          );
        }
        if (err.coopsReason === 'station_error') {
          throw ctx.fail(
            'station_not_found',
            `CO-OPS does not have data for station ${input.station_id} — use noaa_marine_find_stations with types=["water_level"] to verify the ID.`,
          );
        }
        if (err.coopsReason === 'great_lakes_only') {
          throw ctx.fail(
            'great_lakes_only',
            `CO-OPS publishes the daily_mean water-level product at Great Lakes stations only, and rejected station ${input.station_id} as coastal.`,
          );
        }
        const { gauge, note } = await retirementNote('retirement');
        if (input.interval === 'high_low' && isGreatLakesGauge(gauge)) {
          failGreatLakesHighLow({ kind: 'pre_removal', note });
        }
        /*
         * CO-OPS says a product "may not be offered at this station at the requested time" both
         * for a coarser-product window it has not verified yet — it verifies those monthly, for
         * the prior month — and for a window before the station's record begins. The window
         * separates them: one ending on or after the first day of the prior month may still be
         * waiting on verification, and an earlier one never will be, so waiting cannot help it.
         */
        if (err.coopsReason === 'product_not_offered' && input.interval !== '6min') {
          if (awaitsVerification(range.end)) {
            throw ctx.fail(
              'verified_data_lag',
              `CO-OPS has published no ${input.interval} data for station ${input.station_id} in the requested window.${note}`,
            );
          }
          throw ctx.fail(
            'no_data',
            `CO-OPS has no ${input.interval} data for station ${input.station_id} in a window ending ${input.end_date}. The window ends before the prior month, so it is not waiting on CO-OPS's monthly verification.${note}`,
            {
              recovery: {
                hint: `The station's ${input.interval} record may begin after this window, or an outage may cover it. Request a later window for station ${input.station_id}.`,
              },
            },
          );
        }
        // Every other reason is an absence of observations, not a rejected request.
        throw ctx.fail(
          'no_data',
          `No water level data for station ${input.station_id} in the requested date range.${note}`,
        );
      }
      // CO-OPS HTTP 400 — invalid station ID before response body is parsed.
      if (err instanceof McpError) {
        const status = (err.data as Record<string, unknown> | undefined)?.status;
        if (status === 400) {
          throw ctx.fail(
            'station_not_found',
            `CO-OPS rejected station ${input.station_id} — use noaa_marine_find_stations with types=["water_level"] to verify the ID.`,
          );
        }
      }
      throw err;
    }

    const { data: rawObs, stationName } = obsResult.value;
    const dstDates =
      timeZone === 'lst_ldt' ? dstClockChangeDates(range.beginDate, range.endDate) : undefined;
    const springDstDates =
      dstDates &&
      (input.interval === '6min' || input.interval === 'hourly') &&
      dstDates.spring.length > 0
        ? new Set(dstDates.spring)
        : undefined;

    /*
     * CO-OPS emits a row for every slot in the range, including the ones its sensor did not
     * report: `v` and `s` both arrive as empty strings. Those slots carry no height, so they
     * are dropped rather than parsed into NaN, and the count is disclosed below — a caller
     * must not be able to read the returned rows as continuous coverage of the range.
     *
     * Spring clock-forward blank rows in `02:00`–`02:59` on `6min`/`hourly` under `lst_ldt`
     * are counted separately here and excluded from `gapsDropped` once the station record
     * confirms `observedst === true`.
     *
     * Only the `water_level` product carries `q`, and only `high_low` carries `ty`. An absent
     * `q` stays absent rather than defaulting to preliminary, which would stamp CO-OPS's
     * verified products as unverified. Position 0 of `f` marks inferred heights (`"1"`) on
     * `hourly`, `high_low`, `daily_mean`, and verified `6min` (`q === "v"`), never on
     * preliminary `6min` (`q === "p"`), where position 0 is an outlier count.
     */
    type Observation = HeightAtTime & {
      quality?: string;
      sigma?: number;
      type?: (typeof HIGH_LOW_CLASSES)[number];
    };
    const observations: Observation[] = [];
    let realGapsDropped = 0;
    let springDstBlanks = 0;
    let inferredCount = 0;
    let lastObservedAt = '';
    let maxObserved: HeightAtTime | undefined;
    let minObserved: HeightAtTime | undefined;
    for (const row of rawObs) {
      const value = Number.parseFloat(row.v);
      if (!Number.isFinite(value)) {
        if (springDstDates && isSpringDstSkippedHour(row.t, springDstDates)) {
          springDstBlanks += 1;
        } else {
          realGapsDropped += 1;
        }
        continue;
      }
      const inferred =
        (input.interval !== '6min' || row.q === 'v') && row.f?.split(',')[0]?.trim() === '1';
      const entry: Observation = { time: row.t, value };
      if (inferred) {
        entry.inferred = true;
        inferredCount += 1;
      }
      if (row.t > lastObservedAt) lastObservedAt = row.t;
      if (
        !maxObserved ||
        value > maxObserved.value ||
        (value === maxObserved.value && row.t < maxObserved.time)
      ) {
        maxObserved = inferred ? { time: row.t, value, inferred: true } : { time: row.t, value };
      }
      if (
        !minObserved ||
        value < minObserved.value ||
        (value === minObserved.value && row.t < minObserved.time)
      ) {
        minObserved = inferred ? { time: row.t, value, inferred: true } : { time: row.t, value };
      }
      if (row.q) entry.quality = row.q;
      if (row.s) {
        const sigma = Number.parseFloat(row.s);
        if (Number.isFinite(sigma)) entry.sigma = sigma;
      }
      const classification = highLowClass(row.ty);
      if (classification) entry.type = classification;
      observations.push(entry);
    }

    if (!maxObserved || !minObserved) {
      const totalBlanks = realGapsDropped + springDstBlanks;
      const { gauge, note } = await retirementNote('retirement');
      if (input.interval === 'high_low' && isGreatLakesGauge(gauge) && totalBlanks === 0) {
        failGreatLakesHighLow({ kind: 'pre_removal', note });
      }
      throw ctx.fail(
        'no_data',
        (totalBlanks > 0
          ? `Station ${input.station_id} reported no value in any of the ${totalBlanks} sample slots CO-OPS returned for the requested date range.`
          : `No water level data for station ${input.station_id} in the requested date range.`) +
          note,
      );
    }

    // Side reads run only once the observed series has succeeded: a failed call spends nothing on
    // station metadata or historical records, and an unknown station never reaches either cache.
    const [stationRead, topTenRead] = await Promise.all([
      svc.readStationRecord(input.station_id, ctx),
      input.include_records
        ? svc.readTopTenWaterLevels(input.station_id, input.datum, input.units, ctx)
        : Promise.resolve(undefined),
    ]);
    const flood = floodThresholds(stationRead, input.station_id, input.datum, input.units);
    const datumEpoch =
      stationRead.kind === 'read'
        ? extractDatumEpoch(stationRead.data.datumEpoch, input.datum)
        : undefined;
    const stationDisclaimers =
      stationRead.kind === 'read' && stationRead.data.disclaimers.length > 0
        ? [...stationRead.data.disclaimers]
        : undefined;

    const hasDstDates =
      dstDates !== undefined && (dstDates.spring.length > 0 || dstDates.autumn.length > 0);
    const stationObservedDst = stationRead.kind === 'read' ? stationRead.data.observedst : null;
    const observedst = hasDstDates
      ? (stationObservedDst ?? svc.cachedStationObservedDst(input.station_id))
      : null;
    const gapsDropped = observedst === true ? realGapsDropped : realGapsDropped + springDstBlanks;

    const rawPred = predResult.status === 'fulfilled' ? predResult.value : [];
    const predictions = rawPred.map((p) => ({
      time: p.t,
      value: Number.parseFloat(p.v),
    }));

    // Several disclosures can fire on one response, and notice is last-wins — compose once,
    // with the clamp first: it says what the caller's own request was turned into.
    const limit = clampLimit('noaa_marine_get_water_level', input.limit, ctx);
    const notices: string[] = [];
    if (limit.notice) notices.push(limit.notice);

    // Why this cadence reports no residual, on the two that report none. Said up front, so an
    // absent residual_summary is never read as a quiet failure to compute one.
    if (spec.residualNotice) notices.push(spec.residualNotice);

    // An empty prediction array is three different facts — CO-OPS has none for this station and
    // range, CO-OPS said it publishes none at all, or the fetch rejected and the comparison
    // series was never read. Say which, rather than letting a degraded upstream render as a
    // statement about the data, or a settled "none exist" render as something worth retrying.
    // Skipped where the product has no paired series at all: there is no status to report on a
    // fetch that was never made, and the interval's own notice already says so.
    if (spec.predictionInterval !== null && predictions.length === 0) {
      const predErr = predResult.status === 'rejected' ? predResult.reason : undefined;
      if (predErr && isCoopsBodyError(predErr)) {
        ctx.enrich({ predictions_status: 'empty' });
        notices.push(
          `CO-OPS publishes no tide predictions for station ${input.station_id}, so there is no comparison series and no residual. The observed series is unaffected.`,
        );
      } else if (predErr) {
        ctx.enrich({ predictions_status: 'unavailable' });
        notices.push(
          `The tide-prediction fetch for station ${input.station_id} failed, so no prediction series is available to compare against and no residual could be computed. The available observations are still returned. ${retryStep(isCoopsThrottled(predErr), 'the comparison series')}`,
        );
      } else {
        ctx.enrich({ predictions_status: 'empty' });
      }
    }

    if (gapsDropped > 0) {
      ctx.enrich({ gaps_dropped: gapsDropped });
      notices.push(
        `${gapsDropped} of the ${gapsDropped + observations.length} sample slots CO-OPS returned carried no reading and were dropped, so the ${observations.length} rows that matched the range are not continuous across it. Sensor gaps appear in preliminary data and CO-OPS fills them when the range is promoted to verified.`,
      );
    }

    if (
      (input.interval === 'hourly' || input.interval === 'daily_mean') &&
      awaitsVerification(range.end)
    ) {
      // CO-OPS already stamps rows in the effective zone. Compare local or UTC slots directly,
      // without guessing historical DST from the station's catalog clock.
      const endDay = range.end.toISOString().slice(0, 10);
      const daily = input.interval === 'daily_mean';
      const lastSlot = daily ? lastObservedAt.slice(0, 10) : lastObservedAt;
      const expected = daily ? endDay : `${endDay} 23:00`;
      if (lastSlot < expected) {
        notices.push(
          `Last available observation: ${lastSlot} (${timeZone}). Later data may still await verification. Use interval "6min" for preliminary water levels.`,
        );
      }
    }

    if (inferredCount > 0) {
      ctx.enrich({ inferred_count: inferredCount });
    }

    if ('notice' in flood) notices.push(flood.notice);

    if (topTenRead && topTenRead.kind !== 'ok') {
      notices.push(topTenNotice(topTenRead, input.station_id, input.datum, input.units));
    }

    if (dstDates && dstDates.autumn.length > 0 && observedst !== false) {
      notices.push(autumnDstNotice(dstDates.autumn, observedst));
    }

    /*
     * The residual is computed across the whole matched series, before paging, so the largest
     * surge in the requested range is reported whichever page the caller is on — a summary
     * derived from one page would answer a different question than the one that was asked.
     *
     * The join is by exact time key, which holds on the 6-minute and hourly cadences and not
     * on high_low: observed extremes fall minutes off the predicted ones, so the join would
     * land on a small fraction of the events and report a surge figure drawn from that
     * fraction. Those cadences report no residual and say so in the notice instead.
     *
     * Both sides clamp at zero: a window that sat above prediction throughout had no
     * drawdown, and one that sat below had no surge, so the side that never occurred reads 0
     * rather than the signed residual nearest to it.
     */
    let residualSummary:
      | {
          max_surge: number;
          max_drawdown: number;
          max_surge_at?: string;
          max_drawdown_at?: string;
        }
      | undefined;
    if (spec.residual && predictions.length > 0) {
      const predMap = new Map(predictions.map((p) => [p.time, p.value]));
      let matched = false;
      let surge: HeightAtTime | undefined;
      let drawdown: HeightAtTime | undefined;
      for (const obs of observations) {
        const pred = predMap.get(obs.time);
        if (pred === undefined || !Number.isFinite(pred)) continue;
        const residual = obs.value - pred;
        if (!Number.isFinite(residual)) continue;
        matched = true;
        if (
          residual > 0 &&
          (!surge || residual > surge.value || (residual === surge.value && obs.time < surge.time))
        ) {
          surge = { time: obs.time, value: residual };
        }
        if (
          residual < 0 &&
          (!drawdown ||
            -residual > drawdown.value ||
            (-residual === drawdown.value && obs.time < drawdown.time))
        ) {
          drawdown = { time: obs.time, value: -residual };
        }
      }
      if (matched) {
        residualSummary = {
          max_surge: surge ? Math.round(surge.value * 100) / 100 : 0,
          max_drawdown: drawdown ? Math.round(drawdown.value * 100) / 100 : 0,
          ...(surge ? { max_surge_at: surge.time } : {}),
          ...(drawdown ? { max_drawdown_at: drawdown.time } : {}),
        };
      }
    }

    /*
     * The observed series carries the offset and limit, and the predictions follow it by time
     * window rather than by index: gap-dropped rows leave the two different lengths, so equal
     * index slices would pair rows from different instants.
     */
    const paged = pagePairedRows(observations, predictions, {
      offset: input.offset,
      limit: limit.applied,
    });
    if (!paged.page.whole) {
      ctx.enrich(pageDisclosure(paged.page));
      notices.push(pageNotice(paged.page, 'observations'));
    }

    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Water level data fetched', {
      station_id: input.station_id,
      interval: input.interval,
      obs_count: paged.page.rows.length,
      obs_matched: paged.page.matched,
      pred_count: paged.companion.length,
      gaps_dropped: gapsDropped,
      inferred_count: inferredCount,
    });

    return {
      station_id: input.station_id,
      station_name: stationName,
      datum: input.datum,
      ...(datumEpoch ? { datum_epoch: datumEpoch } : {}),
      units: input.units,
      interval: input.interval,
      observations: paged.page.rows,
      predictions: paged.companion,
      observed_extremes: { max: maxObserved, min: minObserved },
      ...('thresholds' in flood ? { flood_thresholds: flood.thresholds } : {}),
      ...(residualSummary ? { residual_summary: residualSummary } : {}),
      ...(stationDisclaimers ? { station_disclaimers: stationDisclaimers } : {}),
      ...(topTenRead?.kind === 'ok' ? { highest_water_levels: [...topTenRead.entries] } : {}),
    };
  },

  format: (result) => {
    const unit = result.units === 'metric' ? 'm' : 'ft';
    const { max, min } = result.observed_extremes;
    const maxInferred = max.inferred ? ' (inferred)' : '';
    const minInferred = min.inferred ? ' (inferred)' : '';
    const lines: string[] = [
      `## Water Level — ${escapeMarkdownInline(result.station_name)} (${escapeMarkdownInline(result.station_id)})`,
      `**Datum:** ${result.datum} · **Units:** ${result.units} · **Interval:** ${result.interval}`,
    ];
    if (result.datum_epoch) {
      lines.push(`**Datum epoch:** ${escapeMarkdownInline(result.datum_epoch)}`);
    }
    lines.push(
      `**Max observed:** ${max.value} ${unit} at ${escapeMarkdownInline(max.time)}${maxInferred} · **Min observed:** ${min.value} ${unit} at ${escapeMarkdownInline(min.time)}${minInferred}`,
    );

    const thresholds = result.flood_thresholds;
    if (thresholds) {
      const levels = FLOOD_LEVEL_KEYS.flatMap((key) =>
        thresholds[key] === undefined
          ? []
          : [`${FLOOD_LEVEL_LABELS[key]} ${thresholds[key]} ${unit}`],
      );
      lines.push(`**Flood thresholds:** ${levels.join(' · ')}`);
    }

    if (result.residual_summary) {
      const { max_surge, max_drawdown, max_surge_at, max_drawdown_at } = result.residual_summary;
      const surgeAt = max_surge_at ? ` at ${escapeMarkdownInline(max_surge_at)}` : '';
      const drawdownAt = max_drawdown_at ? ` at ${escapeMarkdownInline(max_drawdown_at)}` : '';
      lines.push(
        `**Max surge:** ${max_surge} ${unit}${surgeAt} · **Max drawdown:** ${max_drawdown} ${unit}${drawdownAt}`,
      );
    }

    if (result.station_disclaimers && result.station_disclaimers.length > 0) {
      lines.push('**Station disclaimers:**');
      for (const disclaimer of result.station_disclaimers) {
        lines.push(`- ${escapeMarkdownInline(disclaimer)}`);
      }
    }

    if (result.highest_water_levels && result.highest_water_levels.length > 0) {
      lines.push(
        '',
        `**Highest Water Levels** (${result.highest_water_levels.length} records, times GMT):`,
      );
      for (const [index, entry] of result.highest_water_levels.entries()) {
        const timestamp = entry.time
          ? `${escapeMarkdownInline(entry.date)} ${escapeMarkdownInline(entry.time)} GMT`
          : escapeMarkdownInline(entry.date);
        const eventPart = entry.event ? ` · ${escapeMarkdownInline(entry.event)}` : '';
        const sourcePart = entry.source ? ` (${escapeMarkdownInline(entry.source)})` : '';
        lines.push(`${index + 1}. ${timestamp}: ${entry.value} ${unit}${eventPart}${sourcePart}`);
      }
    }

    // Every row of the page, never a head slice: the page is already bounded, and a slice here
    // would leave a content[]-only client unable to reach the rows it omits.
    lines.push('', `**Observations** (${result.observations.length} records):`);
    for (const o of result.observations) {
      const sig = o.sigma !== undefined ? ` ±${o.sigma}` : '';
      const kind = o.type !== undefined ? ` (${o.type})` : '';
      const flag = o.quality !== undefined ? ` [${escapeMarkdownInline(o.quality)}]` : '';
      const inferred = o.inferred ? ' [inferred]' : '';
      lines.push(
        `${escapeMarkdownInline(o.time)}: ${o.value} ${unit}${sig}${kind}${flag}${inferred}`,
      );
    }

    if (result.predictions.length > 0) {
      lines.push('', `**Predictions** (${result.predictions.length} records):`);
      for (const p of result.predictions) {
        lines.push(`${escapeMarkdownInline(p.time)}: ${p.value} ${unit} (predicted)`);
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
