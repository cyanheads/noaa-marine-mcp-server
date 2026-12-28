/**
 * @fileoverview noaa_marine_get_monthly_means tool — verified monthly tidal datums and extremes.
 * @module mcp-server/tools/definitions/noaa-marine-get-monthly-means.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema, offsetSchema } from '@/mcp-server/tools/limit-clamp.js';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import {
  datumRetryHint,
  getCoopsService,
  isCoopsBodyError,
  noGaugeHint,
  retiredGaugeHint,
} from '@/services/coops/coops-service.js';
import {
  awaitsVerification,
  COOPS_DATE_FORM,
  validateCoopsDateRange,
} from '@/services/coops/date-range.js';
import { pageDisclosure, pageNotice, pageRows } from '@/services/coops/row-page.js';
import { extractDatumEpoch } from '@/services/coops/station-disclaimers.js';
import type { CoopsMonthlyMeanRow } from '@/services/coops/types.js';

/** The span CO-OPS names as its `monthly_mean` ceiling, enforced before the call. */
const MAX_SPAN_DAYS = 73_000;

/**
 * The value columns, output key → CO-OPS key. Every one is optional in the output: CO-OPS sends
 * an empty string for a value the station does not carry, and that is omitted, never read as 0.
 */
const MONTH_VALUES = [
  ['highest', 'highest'],
  ['mhhw', 'MHHW'],
  ['mhw', 'MHW'],
  ['msl', 'MSL'],
  ['mtl', 'MTL'],
  ['mlw', 'MLW'],
  ['mllw', 'MLLW'],
  ['dtl', 'DTL'],
  ['gt', 'GT'],
  ['mn', 'MN'],
  ['dhq', 'DHQ'],
  ['dlq', 'DLQ'],
  ['hwi', 'HWI'],
  ['lwi', 'LWI'],
  ['lowest', 'lowest'],
] as const satisfies readonly (readonly [string, keyof CoopsMonthlyMeanRow])[];

type MonthValueKey = (typeof MONTH_VALUES)[number][0];

/** The lunitidal intervals, which are hours rather than heights. */
const INTERVAL_KEYS: ReadonlySet<MonthValueKey> = new Set(['hwi', 'lwi']);

/** Months since year 0 — one comparable number per calendar month. */
function monthIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

const height = (what: string) =>
  z
    .number()
    .optional()
    .describe(
      `${what}, in the requested units relative to the requested datum. Omitted when CO-OPS publishes no value for the month.`,
    );

const planeDifference = (what: string) =>
  z
    .number()
    .optional()
    .describe(
      `${what}, in the requested units. A difference between two tidal planes, so it is the same under every datum. Omitted when CO-OPS publishes no value for the month.`,
    );

const lunitidal = (what: string) =>
  z
    .number()
    .optional()
    .describe(`${what}, in hours. Omitted when CO-OPS publishes no value for the month.`);

/** One linear segment of NOAA's sea-level trend — the whole record, or one side of a split. */
const trendSegment = z.object({
  trend: z
    .number()
    .describe(
      'Linear rate of relative sea-level change NOAA fitted to the span, in trend_units. Negative where sea level is falling relative to the land.',
    ),
  trend_error: z
    .number()
    .optional()
    .describe(
      'The ± NOAA publishes beside trend, in trend_units. Omitted when NOAA publishes none.',
    ),
  start_date: z
    .string()
    .optional()
    .describe(
      'Start of the span the trend is fitted to, YYYY-MM-DD. Omitted when NOAA gives none.',
    ),
  end_date: z
    .string()
    .optional()
    .describe('End of the span the trend is fitted to, YYYY-MM-DD. Omitted when NOAA gives none.'),
});

/** `0.82 ± 0.03 inches/decade, 1899-01-15 to 2025-12-15`, leaving out what NOAA did not publish. */
function trendSegmentText(segment: z.infer<typeof trendSegment>, units: string): string {
  const error = segment.trend_error === undefined ? '' : ` ± ${segment.trend_error}`;
  let span = '';
  if (segment.start_date && segment.end_date) {
    span = `, ${segment.start_date} to ${segment.end_date}`;
  } else if (segment.start_date) {
    span = `, from ${segment.start_date}`;
  } else if (segment.end_date) {
    span = `, through ${segment.end_date}`;
  }
  return `${segment.trend}${error} ${escapeMarkdownInline(units)}${span}`;
}

const TREND_FAILED_NOTICE =
  "NOAA's sea-level trend list could not be read in full, so noaa_trend is omitted; the months are unaffected. Calling again retries the trend read.";
const TREND_THROTTLED_NOTICE =
  "CO-OPS answered the read of NOAA's sea-level trend list with HTTP 403, which it returns while it throttles a burst of requests from one address, so noaa_trend is omitted; the months are unaffected. Wait a couple of minutes before calling again for the trend.";
const STATION_METADATA_FAILED_NOTICE =
  'The station metadata read failed, so station_disclaimers and datum_epoch are omitted; the months are unaffected. Calling again retries the metadata read.';
const STATION_METADATA_THROTTLED_NOTICE =
  'CO-OPS answered the station metadata read with HTTP 403, which it returns while it throttles a burst of requests from one address, so station_disclaimers and datum_epoch are omitted; the months are unaffected. Wait a couple of minutes before calling again for the station metadata.';

export const noaaMarineGetMonthlyMeans = tool('noaa_marine_get_monthly_means', {
  title: 'Get Monthly Means',
  description: `Verified monthly means for a CO-OPS water-level station, one row per station-month: the month's highest and lowest water, its tidal datums (MHHW, MHW, MSL, MTL, MLW, MLLW, DTL), tidal ranges (GT, MN, DHQ, DLQ), and lunitidal intervals (HWI, LWI) — the record a sea-level or tidal-range trend over years to decades is read from. Each successful call also carries noaa_trend, NOAA's own published linear sea-level trend for the station: trend ± trend_error in trend_units, fitted to the span start_date to end_date of the whole record rather than the requested window, with prior_segment for the part before an event such as an earthquake where NOAA split the record. It is requested in the requested unit system, and trend_units names the units NOAA answered in, which are not always those. It is omitted, with a notice saying why, when NOAA publishes no trend for the station or its trend list cannot be read. A best-effort station metadata read also attaches datum_epoch for tidal datums (MLLW, MLW, MSL, MTL, MHW, MHHW) when published and any station_disclaimers CO-OPS attaches to the gauge; if that read fails, both are omitted with a notice while the months remain intact. Heights are relative to the requested datum in the requested units. A value CO-OPS publishes no figure for is omitted rather than reported as zero; a Great Lakes station carries only highest, msl, and lowest. A range may span up to 73,000 days, checked before the call, and CO-OPS verifies this product monthly, for the prior month, so a window ending on or after the first day of the prior month can fail with verified_data_lag. Each call returns up to limit months from offset; a range of at most limit months returns whole, and a longer one reports rows_matched, rows_returned, and next_offset, the offset that reaches the rest — raise limit to read a decades-long record in one call. For annual high-tide flooding day counts, meteorological-year outlooks, and decadal sea-level-rise flood projections, use noaa_marine_get_flood_days. Use noaa_marine_find_stations with types=["water_level"] first to resolve a station name or location to a station ID.`,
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
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "19750101" or "1975-01-01".')
      .describe(
        'Start date, YYYYMMDD or YYYY-MM-DD, e.g. "19750101" or "1975-01-01". The month it falls in is the first month returned.',
      ),
    end_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20251231" or "2025-12-31".')
      .describe(
        'End date (inclusive), YYYYMMDD or YYYY-MM-DD, e.g. "20251231" or "2025-12-31". The month it falls in is the last month returned.',
      ),
    datum: z
      .enum(['MLLW', 'MHHW', 'MHW', 'MTL', 'MSL', 'MLW', 'NAVD', 'STND', 'IGLD', 'LWD', 'CRD'])
      .default('MLLW')
      .describe(
        "Datum the monthly heights are referenced to. MLLW (default) is the US nautical chart datum; MHHW, MHW, MTL, MSL, and MLW are the other tidal planes. NAVD is NAVD88 and reads only where the station has an NAVD88 tie. STND is the station's own datum and reads any station. IGLD and LWD apply at Great Lakes stations only, which carry no tidal datum, and CRD at Columbia River stations only. A datum this station does not carry comes back as datum_unavailable, whose hint names a datum to retry with, and a station with no water-level gauge at all as no_gauge.",
      ),
    units: z
      .enum(['english', 'metric'])
      .default('english')
      .describe(
        'Unit system for the heights: english = feet; metric = meters. The lunitidal intervals are hours either way.',
      ),
    offset: offsetSchema(
      'Month offset into the matched series, for reading a range longer than one page. 0 (default) starts at the first month; pass the next_offset from a previous call to continue. An offset past the last month returns an empty page rather than an error.',
    ),
    limit: limitSchema('noaa_marine_get_monthly_means', 'Months to return on this page.'),
  }),
  inputAliases: { start_date: 'begin_date', startDate: 'begin_date' },

  output: z.object({
    station_id: z.string().describe('Station ID echoed from the request — for chaining.'),
    station_name: z.string().describe('Station name as returned by CO-OPS.'),
    datum: z
      .string()
      .describe('Datum the heights are referenced to — echoed for correct interpretation.'),
    datum_epoch: z
      .string()
      .optional()
      .describe(
        'Tidal datum epoch (e.g. "1983-2001" or "2012-2016") from CO-OPS station metadata. Present only for the six tidal datums (MLLW, MLW, MSL, MTL, MHW, MHHW) when published and non-empty; omitted for non-tidal datums (NAVD, STND, IGLD, LWD, CRD), when absent, or when the station metadata read fails.',
      ),
    units: z.string().describe('Height units: "english" (feet) or "metric" (meters).'),
    begin_date: z.string().describe('Start of the requested range as sent to CO-OPS, YYYYMMDD.'),
    end_date: z.string().describe('End of the requested range as sent to CO-OPS, YYYYMMDD.'),
    months: z
      .array(
        z
          .object({
            year: z.number().int().describe('Calendar year of the month.'),
            month: z.number().int().describe('Month number, 1–12.'),
            highest: height("The month's highest observed water level"),
            mhhw: height("The month's mean higher high water (MHHW)"),
            mhw: height("The month's mean high water (MHW)"),
            msl: height("The month's mean sea level (MSL)"),
            mtl: height("The month's mean tide level (MTL)"),
            mlw: height("The month's mean low water (MLW)"),
            mllw: height("The month's mean lower low water (MLLW)"),
            dtl: height("The month's mean diurnal tide level (DTL)"),
            gt: planeDifference('Great diurnal range, MHHW − MLLW (GT)'),
            mn: planeDifference('Mean range of tide, MHW − MLW (MN)'),
            dhq: planeDifference('Mean diurnal high water inequality, MHHW − MHW (DHQ)'),
            dlq: planeDifference('Mean diurnal low water inequality, MLW − MLLW (DLQ)'),
            hwi: lunitidal('Greenwich high water interval (HWI)'),
            lwi: lunitidal('Greenwich low water interval (LWI)'),
            lowest: height("The month's lowest observed water level"),
            inferred: z
              .string()
              .describe(
                'CO-OPS inferred-data code for the month, exactly as CO-OPS sends it. Observed values include "0", "1", and "11" — a code, not a boolean.',
              ),
          })
          .describe('One station-month of tidal datums and extremes.'),
      )
      .describe(
        'One row per station-month in the requested range, oldest first — the whole matched series when it holds at most limit months, otherwise the page of up to limit months starting at offset. rows_matched and next_offset report what a page left behind.',
      ),
    noaa_trend: trendSegment
      .extend({
        trend_units: z
          .string()
          .describe(
            'Units of trend and trend_error exactly as NOAA labels them, e.g. "inches/decade" or "mm/yr". These can differ from the requested units when NOAA does not honor the request, so read the figures in these units. NOAA rounds each unit system on its own, so its figures are never converted from the other.',
          ),
        prior_segment: trendSegment
          .optional()
          .describe(
            'The part of the record before an event, such as an earthquake, at which NOAA split it and fitted each side on its own; trend, start_date, and end_date above then describe the part after it. In trend_units. Omitted when NOAA fits the record whole.',
          ),
        annotation: z
          .string()
          .optional()
          .describe(
            "NOAA's note on the record, verbatim — for example that the span includes a predecessor station's record. Omitted when NOAA has none.",
          ),
      })
      .optional()
      .describe(
        "NOAA's published relative sea-level trend for the station, fitted by NOAA to the station's whole record and the same whatever window was requested, requested in the requested unit system and labeled by trend_units. Omitted when NOAA publishes no trend for the station or its trend list could not be read — the notice says which. For annual high-tide flooding counts, outlooks, and decadal sea-level-rise flood projections, use noaa_marine_get_flood_days.",
      ),
    station_disclaimers: z
      .array(z.string())
      .optional()
      .describe(
        'Operational cautions and notes CO-OPS attaches to this station, normalized to plain text with links rendered as "label (URL)". Omitted when the station has no disclaimers or when the station metadata read fails.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'That limit was clamped to its cap, where a recent monthly series ends short of the requested range, what this page covers, why noaa_trend is absent when it is, and why station_disclaimers and datum_epoch are absent when the station metadata read fails — whichever apply, composed into one string.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when this page stops short of the last matched month, so further months remain at next_offset. False on the final page and on a page past the end. Absent when the whole matched series was returned.',
      ),
    rows_matched: z
      .number()
      .int()
      .optional()
      .describe(
        'Months the requested range matched, before the page was cut. Absent when the whole matched series was returned.',
      ),
    rows_returned: z
      .number()
      .int()
      .optional()
      .describe(
        'Months this page carries — the length of months. Absent when the whole matched series was returned.',
      ),
    page_offset: z
      .number()
      .int()
      .optional()
      .describe(
        'Month offset this page starts at, echoed from the request. Absent when the whole matched series was returned.',
      ),
    next_offset: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe(
        'Offset to pass as offset on the next call, or null when this page reaches the last matched month. Absent when the whole matched series was returned.',
      ),
  },

  errors: [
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
      when: 'The requested range spans more than 73,000 days, the CO-OPS limit for monthly means.',
      recovery: 'Split the request into calls each spanning at most 73,000 days, about 200 years.',
    },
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
      when: 'CO-OPS rejected the station ID as not a valid station.',
      recovery:
        'Use noaa_marine_find_stations with types=["water_level"] to obtain a valid station ID.',
    },
    {
      reason: 'datum_unavailable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'The station does not carry the requested datum — a Great Lakes station has no tidal datum, and IGLD and LWD apply at Great Lakes stations only.',
      recovery:
        'Retry with a datum this station carries — STND reads any water-level gauge, and the runtime hint names a datum to retry with, never the one just rejected.',
    },
    {
      reason: 'no_gauge',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS rejected the datum at a station that is in neither its active nor its historic water-level station list, so the station has never had a water-level gauge and publishes no monthly means at any datum.',
      recovery:
        'Find a water-level station near it with noaa_marine_find_stations and types=["water_level"], or call noaa_marine_get_tide_predictions with this station_id when it is a tide-prediction station.',
    },
    {
      reason: 'verified_data_lag',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS returned no months for a window ending on or after the first day of the prior month, which it may not have verified yet. A window starting in a month after gauge removal returns no_data.',
      recovery:
        'CO-OPS verifies monthly means monthly, for the prior month, so request a window ending before the first day of the prior month.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS returned no monthly means for the range, including a range starting in a month after gauge removal.',
      recovery:
        "The station's record may begin after the window, or the station may publish no monthly means. Request a later window, or another station from noaa_marine_find_stations.",
    },
    {
      reason: 'upstream_throttled',
      code: JsonRpcErrorCode.RateLimited,
      when: 'CO-OPS answered the monthly-mean request with HTTP 403, which it returns for about two minutes while it throttles a burst of requests from one address.',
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

    // Validated locally — an impossible date or reversed range would otherwise come back as an
    // HTTP 400 that reads as an unknown station.
    const range = validateCoopsDateRange(input.begin_date, input.end_date);
    if (!range.ok) {
      throw ctx.fail('invalid_date_range', range.error);
    }
    if (range.spanDays > MAX_SPAN_DAYS) {
      throw ctx.fail(
        'date_range_exceeded',
        `Date range of ${Math.ceil(range.spanDays)} days exceeds the 73,000-day CO-OPS limit for monthly means.`,
      );
    }

    /*
     * CO-OPS answers a window with no monthly means with one sentence whatever the cause. A
     * window ending on or after the first day of the prior month may still be waiting on the
     * monthly verification; an earlier one never will be, so the recovery must not say to wait.
     */
    const noMonths = (note: string): McpError =>
      awaitsVerification(range.end)
        ? ctx.fail(
            'verified_data_lag',
            `CO-OPS has published no monthly means for station ${input.station_id} in a window ending ${input.end_date}.${note}`,
          )
        : ctx.fail(
            'no_data',
            `CO-OPS has no monthly means for station ${input.station_id} in a window ending ${input.end_date}. The window ends before the prior month, so it is not waiting on CO-OPS's monthly verification.${note}`,
          );

    const svc = getCoopsService();
    const retirementNote = async (purpose: 'datum' | 'retirement') => {
      const gauge = await svc.lookupGauge(input.station_id, ctx, purpose);
      if (gauge.kind !== 'retired') return { gauge, note: '' };
      const note = ` The gauge was removed on ${gauge.removedDate}.`;
      if (range.beginDate.slice(0, 6) > gauge.removedDate.replaceAll('-', '').slice(0, 6)) {
        throw ctx.fail(
          'no_data',
          `Station ${input.station_id} has no monthly means for the requested range.${note}`,
          { recovery: { hint: retiredGaugeHint(gauge.station) } },
        );
      }
      return { gauge, note };
    };
    const fetched = await svc
      .fetchMonthlyMeans(
        {
          station: input.station_id,
          begin_date: range.beginDate,
          end_date: range.endDate,
          datum: input.datum,
          units: input.units,
        },
        ctx,
      )
      .catch(async (err: unknown): Promise<never> => {
        if (isCoopsBodyError(err)) {
          /*
           * CO-OPS rejects the datum at a station that has never had a gauge, too. The catalogs
           * tell the two apart, read on this failure path only; a catalog that cannot be read
           * leaves the datum retry standing.
           */
          if (err.coopsReason === 'datum_unavailable') {
            const { gauge, note } = await retirementNote('datum');
            if (gauge.kind === 'no_gauge') {
              throw ctx.fail(
                'no_gauge',
                `Station ${input.station_id} has no water-level gauge, so CO-OPS publishes no monthly means for it at any datum.`,
                { recovery: { hint: noGaugeHint(input.station_id, gauge.tideStation) } },
              );
            }
            const greatLakes =
              (gauge.kind === 'gauge' || gauge.kind === 'retired') &&
              gauge.station?.greatlakes === true;
            throw ctx.fail(
              'datum_unavailable',
              `Station ${input.station_id} does not carry datum ${input.datum}.${note}`,
              { recovery: { hint: datumRetryHint(input.station_id, input.datum, greatLakes) } },
            );
          }
          if (err.coopsReason === 'station_error') {
            throw ctx.fail(
              'station_not_found',
              `CO-OPS does not recognize station ${input.station_id}.`,
            );
          }
          const { note } = await retirementNote('retirement');
          if (err.coopsReason === 'product_not_offered') throw noMonths(note);
          throw ctx.fail(
            'no_data',
            `No monthly means for station ${input.station_id} in the requested range.${note}`,
          );
        }
        // An HTTP 400 whose body names no condition the classifier reads — CO-OPS's
        // `The station is not a valid station` rejection among them.
        if (err instanceof McpError && err.data?.status === 400) {
          throw ctx.fail(
            'station_not_found',
            `CO-OPS rejected station ${input.station_id} as not a valid station.`,
          );
        }
        throw err;
      });

    /*
     * With time_zone=lst CO-OPS answers one month past end_date, and the rows carry no date but
     * their year and month — so the range is applied here, month by month, and the overrun month
     * is dropped. A value sent as an empty string is omitted rather than parsed to NaN or 0.
     */
    const first = monthIndex(range.begin.getUTCFullYear(), range.begin.getUTCMonth() + 1);
    const last = monthIndex(range.end.getUTCFullYear(), range.end.getUTCMonth() + 1);
    type Month = { inferred: string; month: number; year: number } & Partial<
      Record<MonthValueKey, number>
    >;
    const months: Month[] = [];
    let lastMonth: Month | undefined;
    let lastMonthIndex = first - 1;
    for (const row of fetched.data) {
      const year = Number.parseInt(row.year, 10);
      const month = Number.parseInt(row.month, 10);
      const index = monthIndex(year, month);
      if (!(index >= first && index <= last)) continue;
      const entry: Month = { year, month, inferred: row.inferred };
      for (const [key, raw] of MONTH_VALUES) {
        const value = Number.parseFloat(row[raw] ?? '');
        if (Number.isFinite(value)) entry[key] = value;
      }
      months.push(entry);
      if (index > lastMonthIndex) {
        lastMonth = entry;
        lastMonthIndex = index;
      }
    }

    if (!lastMonth) throw noMonths((await retirementNote('retirement')).note);

    // Read only once the months stand, in parallel so cold-cache side reads do not stack serially.
    // Best-effort: neither read can fail the months, and failed monthly_mean calls spend zero
    // metadata or trend requests.
    const [trend, stationRead] = await Promise.all([
      svc.getSeaLevelTrend(input.station_id, input.units, ctx),
      svc.readStationRecord(input.station_id, ctx),
    ]);
    const datumEpoch =
      stationRead.kind === 'read'
        ? extractDatumEpoch(stationRead.data.datumEpoch, input.datum)
        : undefined;
    const stationDisclaimers =
      stationRead.kind === 'read' && stationRead.data.disclaimers.length > 0
        ? [...stationRead.data.disclaimers]
        : undefined;

    // notice is last-wins, so the clamp, page, trend, and metadata sentences are composed once,
    // clamp first — a clamped request whose months all fit under the cap returns whole and still
    // says so.
    const limit = clampLimit('noaa_marine_get_monthly_means', input.limit, ctx);
    const page = pageRows(months, { offset: input.offset, limit: limit.applied });
    const notices: string[] = [];
    if (limit.notice) notices.push(limit.notice);
    if (lastMonthIndex < last && awaitsVerification(range.end)) {
      const month = String(lastMonth.month).padStart(2, '0');
      notices.push(
        `Last available month: ${lastMonth.year}-${month}. Later data may still await verification.`,
      );
    }
    if (!page.whole) {
      ctx.enrich(pageDisclosure(page));
      notices.push(pageNotice(page, 'months'));
    }
    if (trend.kind === 'unpublished') {
      notices.push(
        `NOAA publishes no sea-level trend for station ${input.station_id}, so noaa_trend is omitted.`,
      );
    } else if (trend.kind === 'failed') {
      notices.push(trend.throttled ? TREND_THROTTLED_NOTICE : TREND_FAILED_NOTICE);
    }
    if (stationRead.kind === 'failed') {
      notices.push(
        stationRead.throttled ? STATION_METADATA_THROTTLED_NOTICE : STATION_METADATA_FAILED_NOTICE,
      );
    }
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Monthly means fetched', {
      station_id: input.station_id,
      months_matched: page.matched,
      months_returned: page.rows.length,
    });

    return {
      station_id: input.station_id,
      station_name: fetched.stationName,
      datum: input.datum,
      ...(datumEpoch ? { datum_epoch: datumEpoch } : {}),
      units: input.units,
      begin_date: range.beginDate,
      end_date: range.endDate,
      months: page.rows,
      ...(trend.kind === 'trend' ? { noaa_trend: trend.trend } : {}),
      ...(stationDisclaimers ? { station_disclaimers: stationDisclaimers } : {}),
    };
  },

  format: (result) => {
    const unit = result.units === 'metric' ? 'm' : 'ft';
    const lines: string[] = [
      `## Monthly Means — ${escapeMarkdownInline(result.station_name)} (${escapeMarkdownInline(result.station_id)})`,
      `**Datum:** ${result.datum} · **Units:** ${result.units} · **Range:** ${result.begin_date}–${result.end_date}`,
    ];
    if (result.datum_epoch) {
      lines.push(`**Datum epoch:** ${escapeMarkdownInline(result.datum_epoch)}`);
    }
    const trend = result.noaa_trend;
    if (trend) {
      lines.push(`**NOAA sea-level trend:** ${trendSegmentText(trend, trend.trend_units)}`);
      if (trend.prior_segment) {
        lines.push(
          `**Prior segment:** ${trendSegmentText(trend.prior_segment, trend.trend_units)}`,
        );
      }
      if (trend.annotation) {
        lines.push(`**Trend annotation:** ${escapeMarkdownInline(trend.annotation)}`);
      }
    }
    if (result.station_disclaimers && result.station_disclaimers.length > 0) {
      lines.push('**Station disclaimers:**');
      for (const disclaimer of result.station_disclaimers) {
        lines.push(`- ${escapeMarkdownInline(disclaimer)}`);
      }
    }
    lines.push('', `**Months** (${result.months.length} records):`);

    // Every month of the page, never a head slice — the page is already bounded.
    for (const m of result.months) {
      const values: string[] = [];
      for (const [key] of MONTH_VALUES) {
        const value = m[key];
        if (value === undefined) continue;
        const label = key === 'highest' || key === 'lowest' ? key : key.toUpperCase();
        values.push(`${label} ${value} ${INTERVAL_KEYS.has(key) ? 'h' : unit}`);
      }
      const month = String(m.month).padStart(2, '0');
      const body = values.length > 0 ? values.join(' · ') : 'no values published';
      lines.push(`${m.year}-${month}: ${body} · inferred ${escapeMarkdownInline(m.inferred)}`);
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
