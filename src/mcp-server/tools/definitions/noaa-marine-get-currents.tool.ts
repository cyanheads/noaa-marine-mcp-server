/**
 * @fileoverview noaa_marine_get_currents tool — CO-OPS tidal current predictions and observed current meters.
 * @module mcp-server/tools/definitions/noaa-marine-get-currents.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema, offsetSchema } from '@/mcp-server/tools/limit-clamp.js';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import { getCoopsService, isCoopsBodyError } from '@/services/coops/coops-service.js';
import {
  type CurrentMeterMetadata,
  observedNoDataRecovery,
  parseObservedCurrentRows,
  resolveCurrentMeterDepth,
} from '@/services/coops/current-meter.js';
import {
  autumnDstNotice,
  COOPS_DATE_FORM,
  dstClockChangeDates,
  validateCoopsDateRange,
} from '@/services/coops/date-range.js';
import { pageDisclosure, pageNotice, pageRows } from '@/services/coops/row-page.js';
import type { CoopsCurrent6MinRow, CoopsCurrentRow } from '@/services/coops/types.js';

/** Flow sense of a predicted current, shared by the event and 6-minute surfaces. */
type FlowSense = 'flood' | 'ebb' | 'slack';

/** Runtime recovery hint for `station_not_found` in `series="predicted"` (kept unchanged). */
const PREDICTED_STATION_NOT_FOUND_HINT =
  'Use noaa_marine_find_stations with types=["current"] to obtain a valid current station ID like ACT4176.';

/** Runtime recovery hint for `station_not_found` in `series="observed"`. */
const OBSERVED_STATION_NOT_FOUND_HINT =
  'Call noaa_marine_find_stations with source="coops" (omitting types so meter-only stations stay visible) and pick a station ID carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.';

/**
 * The bin and depth CO-OPS stamped on the rows it answered with. Every row of one response
 * carries the same pair, so the first row is the whole echo; a response with no rows, or a
 * bin CO-OPS publishes no depth for, echoes null rather than a substituted zero.
 */
function binEcho(rows: readonly { Bin?: string; Depth?: string | null }[]): {
  bin: number | null;
  depth: number | null;
} {
  const first = rows[0];
  const bin = first?.Bin !== undefined ? Number.parseInt(first.Bin, 10) : Number.NaN;
  const depth = first?.Depth != null ? Number.parseFloat(first.Depth) : Number.NaN;
  return {
    bin: Number.isFinite(bin) ? bin : null,
    depth: Number.isFinite(depth) ? depth : null,
  };
}

/**
 * Flow sense from the signed speed CO-OPS predicts along the major axis: positive floods,
 * negative ebbs, exactly zero is slack water.
 */
function flowSense(velocity: number): FlowSense {
  if (velocity > 0) return 'flood';
  if (velocity < 0) return 'ebb';
  return 'slack';
}

/**
 * The station mean bearing the flow sense implies. CO-OPS reports a mean flood and a mean
 * ebb direction on every row and no instantaneous heading, so a flood row reads the former
 * and an ebb row the latter; slack has neither, and a row missing the value keeps none
 * rather than inventing a 0° bearing.
 */
function meanBearing(row: CoopsCurrent6MinRow | CoopsCurrentRow, sense: FlowSense): number | null {
  const bearing = sense === 'flood' ? row.meanFloodDir : sense === 'ebb' ? row.meanEbbDir : null;
  return bearing ?? null;
}

export const noaaMarineGetCurrents = tool('noaa_marine_get_currents', {
  title: 'Get Tidal Currents',
  description: `Tidal current predictions (default, series="predicted") and observed current-meter readings (series="observed") for a CO-OPS current station. For observed NDBC ocean-current profiles by depth, use noaa_marine_get_current_profile. In predicted mode, MAX_SLACK (default, up to 365 days) returns peak flood/ebb and slack events with mean flood/ebb bearings, and 6min (up to 31 days) returns a continuous curve for a harmonic bin (a subordinate bin returns max/slack events with a notice and empty predictions; weak-and-variable statements return an empty series with the statement in notice). In observed mode (up to 31 days; interval is ignored), queries CO-OPS current meters (active PORTS meters such as cb0102 flagged observed_currents: true in noaa_marine_find_stations, or historical Survey meters such as PUG1701 with an explicit bin) and returns observations[] with measured speed and flow-toward direction. Meter bin numbers and defaults can differ from prediction bins[]; depth for observed calls comes from the station's top-level deployment metadata when the requested dates fall within it and is null otherwise. All series page by row count from offset up to limit, reporting rows_matched, rows_returned, and next_offset on partial pages.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    station_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,20}$/)
      .describe(
        'CO-OPS current station ID (alphanumeric, e.g. "ACT4176" for predictions, "cb0102", "mi0101", or "PUG1701" for observed current meters). Obtain from noaa_marine_find_stations: pass types=["current"] for predictions, or source="coops" omitting types and pick a row with observed_currents: true for active meters (historical Survey meters such as PUG1701 also require an explicit bin).',
      ),
    begin_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".')
      .describe('Start date, YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".'),
    end_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240607" or "2024-06-07".')
      .describe('End date (inclusive), YYYYMMDD or YYYY-MM-DD, e.g. "20240607" or "2024-06-07".'),
    series: z
      .enum(['predicted', 'observed'])
      .default('predicted')
      .describe(
        'Current series to fetch: "predicted" (default) returns CO-OPS tidal-current predictions (events[] or predictions[]); "observed" returns measured readings from a CO-OPS current meter (observations[], up to 31 days; interval is ignored).',
      ),
    time_zone: z
      .enum(['lst_ldt', 'gmt', 'lst'])
      .default('lst_ldt')
      .describe(
        'Time zone for returned timestamps. lst_ldt = local standard/daylight time (default); gmt = UTC; lst = local standard time year-round.',
      ),
    units: z
      .enum(['english', 'metric'])
      .default('english')
      .describe(
        'Unit system: english = knots for speed and feet for the echoed depth; metric = cm/s for speed (not m/s) and meters for the echoed depth.',
      ),
    interval: z
      .enum(['MAX_SLACK', '6min'])
      .default('MAX_SLACK')
      .describe(
        'For series="predicted": MAX_SLACK (default, up to 365 days) returns max flood, max ebb, and slack events; 6min (up to 31 days) returns a continuous curve for harmonic bins and max/slack events for subordinate bins. Ignored when series="observed".',
      ),
    bin: z
      .number()
      .int()
      .optional()
      .describe(
        'Depth bin number. For series="predicted", choose from bins[] on a noaa_marine_find_stations current row (e.g. 15, 10, or 1 at PUG1515) or omit for CO-OPS\'s default. For series="observed", meter bins and defaults can differ from prediction bins[]; omit on active PORTS meters (e.g. cb0102) for NOAA\'s default, or pass an explicit bin (required for historical Survey meters such as PUG1701). An invalid bin returns bin_unavailable naming valid bins when available.',
      ),
    offset: offsetSchema(
      'Row offset into the returned series (max/slack events, 6-minute predictions, or observed readings). 0 (default) starts at the first row; pass next_offset from a previous call to continue. An offset past the last row returns an empty page.',
    ),
    limit: limitSchema(
      'noaa_marine_get_currents',
      'Rows to return on this page from the series CO-OPS returned (max/slack events, 6-minute predictions, or observed readings).',
    ),
  }),
  inputAliases: { start_date: 'begin_date', startDate: 'begin_date' },

  output: z.object({
    station_id: z
      .string()
      .describe(
        'Station ID that was read, for chaining: the requested ID, spelled as the CO-OPS currents or current-predictions catalog spells it when the catalog lists it in another letter case.',
      ),
    station_name: z.string().describe('Station name as returned by CO-OPS.'),
    units: z
      .string()
      .describe(
        'Unit system these values are in: "english" (speed in knots, depth in feet) or "metric" (speed in cm/s, depth in meters).',
      ),
    bin: z
      .number()
      .nullable()
      .describe(
        'Depth bin CO-OPS answered with — the requested bin or the default it selected. Null when CO-OPS returned no rows carrying a bin.',
      ),
    depth: z
      .number()
      .nullable()
      .describe(
        'Depth of the returned bin, in the requested units: feet under english, meters under metric. Distinct from bins[].depth on a noaa_marine_find_stations row, which lists prediction bins in feet. For series="observed", depth comes from the meter\'s top-level deployment metadata only when the requested dates fall within that deployment, and is null otherwise (never inferred from prediction bins[]).',
      ),
    events: z
      .array(
        z
          .object({
            time: z.string().describe('Event datetime in the requested time zone.'),
            type: z
              .enum(['flood', 'ebb', 'slack'])
              .describe(
                'Current event type: flood (onshore/inbound flow), ebb (offshore/outbound flow), or slack (near-zero current).',
              ),
            speed: z
              .number()
              .optional()
              .describe(
                'Peak speed as a non-negative magnitude, in the requested units. Absent when CO-OPS reports no speed for the event, which is the usual case at slack water — though a slack event can carry a small residual speed under metric units.',
              ),
            direction: z
              .number()
              .optional()
              .describe(
                "The station's mean flood direction on a flood event and its mean ebb direction on an ebb event, as a true bearing in degrees (0–360). A station constant, not an instantaneous heading. Absent for slack events and wherever CO-OPS reports no mean direction.",
              ),
          })
          .describe('A single max flood, max ebb, or slack current event.'),
      )
      .optional()
      .describe(
        'Max flood, max ebb, and slack events from offset up to limit. Present for MAX_SLACK and when CO-OPS answers 6min with events. For MAX_SLACK, empty when CO-OPS answered with a statement — read notice for its wording.',
      ),
    predictions: z
      .array(
        z
          .object({
            time: z.string().describe('Prediction datetime in the requested time zone.'),
            type: z
              .enum(['flood', 'ebb', 'slack'])
              .describe(
                'Flow sense at this row, from the sign of the speed CO-OPS predicts: flood (inbound), ebb (outbound), or slack (zero). speed is a non-negative magnitude, so this is what carries which way the water is moving.',
              ),
            speed: z
              .number()
              .describe('Current speed as a non-negative magnitude, in the requested units.'),
            direction: z
              .number()
              .nullable()
              .describe(
                "The station's mean flood direction on a flood row and its mean ebb direction on an ebb row, as a true bearing in degrees (0–360). A station constant, not an instantaneous heading. Null on a slack row and wherever CO-OPS reports no mean direction.",
              ),
          })
          .describe('A single 6-minute current prediction.'),
      )
      .optional()
      .describe(
        '6-minute continuous current predictions from offset up to limit. Present for series="predicted" with interval="6min", and empty when CO-OPS answered with events or a statement — read notice for details.',
      ),
    observations: z
      .array(
        z
          .object({
            time: z.string().describe('Observation datetime in the requested time zone.'),
            speed: z
              .number()
              .describe(
                'Observed current speed in the requested units: knots under english, cm/s under metric.',
              ),
            direction: z
              .number()
              .describe('Observed current flow-toward direction in true degrees (0–360).'),
          })
          .describe('A single observed CO-OPS current-meter reading.'),
      )
      .optional()
      .describe(
        'Observed CO-OPS current-meter readings oldest first, paged from offset up to limit. Present when series="observed".',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "CO-OPS's statement about the station, an explanation when 6min returns events, any autumn daylight-saving clock-back date in an lst_ldt 6min curve or observed range where CO-OPS omits the first 01:00 hour, or page coverage and how to reach the next page. Opens with the requested and applied values when limit was clamped to its cap.",
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when this page stops short of the last matched row, so further rows remain at next_offset. False on the final page and on a page past the end. Absent when the whole matched series was returned.',
      ),
    rows_matched: z
      .number()
      .int()
      .optional()
      .describe(
        'Rows the requested date range matched, before the page was cut. Absent when the whole matched series was returned.',
      ),
    rows_returned: z
      .number()
      .int()
      .optional()
      .describe(
        'Rows this page carries in the returned events, predictions, or observations series. Absent when the whole matched series was returned.',
      ),
    page_offset: z
      .number()
      .int()
      .optional()
      .describe(
        'Row offset this page starts at, echoed from the request. Absent when the whole matched series was returned.',
      ),
    next_offset: z
      .number()
      .int()
      .nullable()
      .optional()
      .describe(
        'Offset to pass as offset on the next call, or null when this page reaches the last matched row. Absent when the whole matched series was returned.',
      ),
  },

  enrichmentTrailer: {
    notice: { render: (value: string) => `> ${escapeMarkdownInline(value)}` },
  },

  errors: [
    {
      reason: 'station_name_given',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'station_id contains no digit, so it is a place name rather than a CO-OPS station ID, every one of which contains a digit. Rejected before any CO-OPS request.',
      recovery:
        'Resolve the place with noaa_marine_find_stations (by query or latitude and longitude). For series="predicted", pass types=["current"] and pick an ID whose bins[] report a harmonic prediction_class; for series="observed", pass source="coops" (omitting types) and pick a row with observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.',
    },
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS rejected the station ID as unknown or invalid — current stations require alphanumeric IDs — or reported no current predictions for an ID the current-predictions catalog does not list.',
      recovery:
        'For series="predicted", use noaa_marine_find_stations with types=["current"] to obtain a valid current station ID like ACT4176. For series="observed", call noaa_marine_find_stations with source="coops" (omitting types) and pick a row carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.',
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
      when: 'The request exceeds the CO-OPS date span limit for the selected series and interval.',
      recovery:
        'Split the date range into calls within the reported limit (31 days for observed currents or 6min predictions, 365 days for MAX_SLACK).',
    },
    {
      reason: 'no_predictions',
      code: JsonRpcErrorCode.NotFound,
      when: 'Station exists but CO-OPS returned no current-prediction data for the requested date range.',
      recovery:
        'Request a different date range, or try another station from noaa_marine_find_stations with types=["current"].',
    },
    {
      reason: 'predictions_unavailable',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS publishes no current predictions for the station at any date, and the current-predictions catalog lists it or could not be read.',
      recovery:
        'Try the next nearest current station from noaa_marine_find_stations, preferring one whose bins[] report a harmonic prediction_class.',
    },
    {
      reason: 'bin_unavailable',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'CO-OPS rejected the requested bin because the station publishes no predictions or observed currents at that bin.',
      recovery:
        "Retry with one of the station's valid bin numbers (from available_bins when returned, or bins[] on noaa_marine_find_stations for predictions), or omit bin to let CO-OPS choose its default.",
    },
    {
      reason: 'bin_required',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'CO-OPS rejected an observed-currents request for a historical currents survey because no bin number was supplied.',
      recovery:
        'Pass an explicit bin number (from available_bins when returned or the station\'s survey bins) and retry with series="observed".',
    },
    {
      reason: 'no_current_meter',
      code: JsonRpcErrorCode.NotFound,
      when: 'Observed currents were requested for a known CO-OPS station confirmed not to have a current meter.',
      recovery:
        'Use series="predicted" for tidal-current predictions, or call noaa_marine_find_stations with source="coops" (omitting types) for a station carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.',
    },
    {
      reason: 'no_data',
      code: JsonRpcErrorCode.NotFound,
      when: 'Station has or may have a current meter, but CO-OPS returned no observed current readings for the requested date range.',
      recovery:
        'Try a different date range within the meter deployment period, or use series="predicted" for tidal-current predictions.',
    },
    {
      reason: 'upstream_throttled',
      code: JsonRpcErrorCode.RateLimited,
      when: 'CO-OPS answered HTTP 403, which it returns for about two minutes while it throttles a burst of requests from one address.',
      recovery:
        'The block is temporary. Wait a couple of minutes before calling again, and space successive CO-OPS calls rather than sending them back to back.',
      retryable: true,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const placeName = stationNameGuard(
      input.station_id,
      input.series === 'observed' ? 'observed_current' : 'current',
    );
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

    const svc = getCoopsService();

    if (input.series === 'observed') {
      const observedMaxDays = 31;
      if (range.spanDays > observedMaxDays) {
        throw ctx.fail(
          'date_range_exceeded',
          `Date range of ${range.spanDays} days exceeds the CO-OPS limit of ${observedMaxDays} days for observed currents.`,
          { max_days: observedMaxDays },
        );
      }

      // Reuse any warm in-memory catalog casing (0 upstream requests); on a cold wrong-case
      // station rejection, resolve once from currents/currentpredictions and retry once.
      let stationId = svc.cachedCanonicalCurrentId(input.station_id) ?? input.station_id;

      const fetchObserved = (station: string) =>
        Promise.allSettled([
          svc.fetchObservedCurrents(
            {
              station,
              begin_date: range.beginDate,
              end_date: range.endDate,
              time_zone: input.time_zone,
              units: input.units,
              ...(input.bin !== undefined ? { bin: input.bin } : {}),
            },
            ctx,
          ),
        ]);

      let [obsResult] = await fetchObserved(stationId);

      if (obsResult.status === 'rejected') {
        const err = obsResult.reason;
        const isCaseSensitiveStationReject =
          (isCoopsBodyError(err) && err.coopsReason === 'station_error') ||
          (!isCoopsBodyError(err) && err instanceof McpError && err.data?.status === 400);
        if (isCaseSensitiveStationReject) {
          const resolved = await svc.resolveCanonicalCurrentId(stationId, ctx);
          if (resolved && resolved !== stationId) {
            stationId = resolved;
            [obsResult] = await fetchObserved(stationId);
          }
        }
      }

      const failObservedNoData = (meterMeta?: CurrentMeterMetadata): never => {
        const hint = observedNoDataRecovery(stationId, meterMeta, range.beginDate, range.endDate);
        throw ctx.fail(
          'no_data',
          `No observed current data for station ${stationId} in the requested date range.`,
          hint ? { recovery: { hint } } : undefined,
        );
      };

      if (obsResult.status === 'rejected') {
        const err = obsResult.reason;
        if (isCoopsBodyError(err)) {
          if (err.coopsReason === 'date_range_exceeded') {
            const limit = err.maxDays;
            throw ctx.fail(
              'date_range_exceeded',
              limit === undefined
                ? 'CO-OPS rejected the date span for observed currents as too long.'
                : `CO-OPS rejected the date span for observed currents and reported a limit of ${limit} days.`,
              limit === undefined ? undefined : { max_days: limit },
            );
          }
          if (err.coopsReason === 'bin_unavailable') {
            const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
            const validBins =
              meterRead.kind === 'read' ? meterRead.data.bins.map((b) => b.num) : [];
            const defaultHint =
              meterRead.kind === 'read' && meterRead.data.realTimeBin !== null
                ? `, or omit bin to use the station's default (bin ${meterRead.data.realTimeBin})`
                : '';
            throw ctx.fail(
              'bin_unavailable',
              `Station ${stationId} does not serve observed currents at bin ${input.bin}.`,
              validBins.length > 0
                ? {
                    available_bins: validBins,
                    recovery: {
                      hint: `Station ${stationId} serves observed current bins ${validBins.join(', ')} — retry with one of those${defaultHint}.`,
                    },
                  }
                : undefined,
            );
          }
          if (err.coopsReason === 'bin_required') {
            const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
            const validBins =
              meterRead.kind === 'read' ? meterRead.data.bins.map((b) => b.num) : [];
            throw ctx.fail(
              'bin_required',
              `Station ${stationId} is a currents survey and requires an explicit bin number.`,
              validBins.length > 0
                ? {
                    available_bins: validBins,
                    recovery: {
                      hint: `Pass an explicit bin for station ${stationId} (available meter bins: ${validBins.join(', ')}) and retry with series="observed".`,
                    },
                  }
                : undefined,
            );
          }
          if (err.coopsReason === 'product_not_offered') {
            // Confirm non-meter strictly from mdapi (no deployments/bins) before reporting
            // no_current_meter; otherwise reuse the same mdapi read for deployment-period recovery.
            const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
            if (meterRead.kind === 'read' && !meterRead.data.hasCurrentMeter) {
              throw ctx.fail(
                'no_current_meter',
                `Station ${stationId} does not have a CO-OPS current meter.`,
              );
            }
            failObservedNoData(meterRead.kind === 'read' ? meterRead.data : undefined);
          }
          if (err.coopsReason === 'no_data' || err.coopsReason === 'no_predictions') {
            const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
            failObservedNoData(meterRead.kind === 'read' ? meterRead.data : undefined);
          }
          // station_error (Wrong Station ID / invalid station): distinguish known non-meter stations.
          const knownNonMeter = await svc.isKnownNonMeterStation(stationId, ctx);
          if (knownNonMeter) {
            throw ctx.fail(
              'no_current_meter',
              `Station ${stationId} is a CO-OPS station without a current meter.`,
            );
          }
          throw ctx.fail(
            'station_not_found',
            `CO-OPS does not have current data for station ${stationId} — use noaa_marine_find_stations to find a valid station.`,
            { recovery: { hint: OBSERVED_STATION_NOT_FOUND_HINT } },
          );
        }
        if (err instanceof McpError && err.data?.status === 400) {
          const knownNonMeter = await svc.isKnownNonMeterStation(stationId, ctx);
          if (knownNonMeter) {
            throw ctx.fail(
              'no_current_meter',
              `Station ${stationId} is a CO-OPS station without a current meter.`,
            );
          }
          throw ctx.fail(
            'station_not_found',
            `CO-OPS rejected station ${stationId} — use noaa_marine_find_stations to find a valid station.`,
            { recovery: { hint: OBSERVED_STATION_NOT_FOUND_HINT } },
          );
        }
        throw err;
      }

      const parsed = parseObservedCurrentRows(obsResult.value.data);
      if (parsed.observations.length === 0) {
        const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
        failObservedNoData(meterRead.kind === 'read' ? meterRead.data : undefined);
      }

      // Best-effort current-meter metadata (cached 6 h, 5 s budget, no retry) supplies
      // deployment-window depth, observedst, and fallback station name (when datagetter returns "null").
      const meterRead = await svc.readCurrentMeterMetadata(stationId, ctx);
      const meterMeta = meterRead.kind === 'read' ? meterRead.data : undefined;

      const stationName =
        obsResult.value.stationName ??
        meterMeta?.name ??
        (await svc.findCurrentStationName(stationId, ctx)) ??
        stationId;

      const depth = meterMeta
        ? resolveCurrentMeterDepth(
            meterMeta,
            parsed.bin,
            range.beginDate,
            range.endDate,
            input.units,
          )
        : null;

      const dstDates =
        input.time_zone === 'lst_ldt'
          ? dstClockChangeDates(range.beginDate, range.endDate)
          : undefined;
      let dstNotice: string | undefined;
      if (dstDates && dstDates.autumn.length > 0) {
        const observedst = meterMeta?.observedst ?? svc.cachedStationObservedDst(stationId);
        if (observedst !== false) dstNotice = autumnDstNotice(dstDates.autumn, observedst);
      }

      const limit = clampLimit('noaa_marine_get_currents', input.limit, ctx);
      const page = pageRows(parsed.observations, { limit: limit.applied, offset: input.offset });
      if (!page.whole) ctx.enrich(pageDisclosure(page));
      const notice = [
        limit.notice,
        dstNotice,
        page.whole ? undefined : pageNotice(page, 'observations'),
      ]
        .filter(Boolean)
        .join(' ');
      if (notice) ctx.enrich.notice(notice);

      ctx.log.info('Observed currents fetched', {
        station_id: stationId,
        bin: parsed.bin,
        count: page.rows.length,
        matched: page.matched,
      });

      return {
        station_id: stationId,
        station_name: stationName,
        units: input.units,
        bin: parsed.bin,
        depth,
        observations: page.rows,
      };
    }

    const maxDays = input.interval === '6min' ? 31 : 365;
    if (range.spanDays > maxDays) {
      throw ctx.fail(
        'date_range_exceeded',
        `Date range of ${range.spanDays} days exceeds the CO-OPS limit of ${maxDays} days for ${input.interval}.`,
        { max_days: maxDays },
      );
    }

    // Read the current-predictions catalog first (best-effort, bounded by the lookup deadline) so
    // cataloged IDs sent in another letter case (e.g. `CB0102` → `cb0102`, `act4176` → `ACT4176`)
    // use the catalog spelling CO-OPS requires; fall back to the caller's spelling when the
    // catalog cannot be read.
    const stationMeta = await svc.findStation('currentpredictions', input.station_id, ctx);
    const stationId = stationMeta?.id ?? input.station_id;

    const [predResult] = await Promise.allSettled([
      svc.fetchCurrentPredictions(
        {
          station: stationId,
          begin_date: range.beginDate,
          end_date: range.endDate,
          time_zone: input.time_zone,
          units: input.units,
          interval: input.interval,
          ...(input.bin !== undefined ? { bin: input.bin } : {}),
        },
        ctx,
      ),
    ]);

    if (predResult.status === 'rejected') {
      const err = predResult.reason;
      // CO-OPS body-level errors carry a typed coopsReason — map to contract reasons.
      if (isCoopsBodyError(err)) {
        if (err.coopsReason === 'date_range_exceeded') {
          const limit = err.maxDays;
          throw ctx.fail(
            'date_range_exceeded',
            limit === undefined
              ? `CO-OPS rejected the date span for ${input.interval} as too long.`
              : `CO-OPS rejected the date span for ${input.interval} and reported a limit of ${limit} days.`,
            limit === undefined ? undefined : { max_days: limit },
          );
        }
        if (err.coopsReason === 'bin_unavailable') {
          const bins = err.availableBins;
          throw ctx.fail(
            'bin_unavailable',
            `Station ${stationId} publishes no current predictions at bin ${input.bin}.`,
            bins && bins.length > 0
              ? {
                  available_bins: bins,
                  recovery: {
                    hint: `Station ${stationId} publishes bins ${bins.join(', ')} — retry with one of those, or omit bin to let CO-OPS choose its default.`,
                  },
                }
              : undefined,
          );
        }
        if (err.coopsReason === 'predictions_unavailable') {
          /*
           * A coverage statement about a station CO-OPS knows — except that it sends the same
           * sentence for an ID it does not know at all. The catalog read above separates them:
           * an ID the catalog was read without is unknown. A cataloged ID came from the
           * discovery tool, so its recovery must not send the caller back to re-check it, and an
           * unread catalog cannot rule the ID out, so it keeps the coverage answer too.
           */
          if (stationMeta === null) {
            throw ctx.fail(
              'station_not_found',
              `CO-OPS publishes no current predictions for station ${input.station_id}, which is not in its current-predictions catalog.`,
              { recovery: { hint: PREDICTED_STATION_NOT_FOUND_HINT } },
            );
          }
          throw ctx.fail(
            'predictions_unavailable',
            stationMeta
              ? `CO-OPS publishes no current predictions for station ${stationId}, though it is in the current-predictions catalog.`
              : `CO-OPS publishes no current predictions for station ${stationId}.`,
          );
        }
        if (err.coopsReason === 'no_predictions') {
          throw ctx.fail(
            'no_predictions',
            `No current prediction data for station ${stationId} in the requested date range.`,
          );
        }
        // station_error or no_data → station_not_found
        throw ctx.fail(
          'station_not_found',
          `CO-OPS does not have current data for station ${input.station_id} — use noaa_marine_find_stations with types=["current"] to find a valid station.`,
          { recovery: { hint: PREDICTED_STATION_NOT_FOUND_HINT } },
        );
      }
      // CO-OPS HTTP 400 whose body named no condition this server reads — treat the station
      // ID as the likely cause, which is what CO-OPS rejects a malformed request on.
      if (err instanceof McpError) {
        const status = (err.data as Record<string, unknown> | undefined)?.status;
        if (status === 400) {
          throw ctx.fail(
            'station_not_found',
            `CO-OPS rejected station ${input.station_id} — current stations need alphanumeric IDs. Use noaa_marine_find_stations with types=["current"].`,
            { recovery: { hint: PREDICTED_STATION_NOT_FOUND_HINT } },
          );
        }
      }
      throw err;
    }

    const result = predResult.value;
    const identity = {
      station_id: stationId,
      station_name: stationMeta?.name ?? result.stationName,
      units: input.units,
    };

    // `ctx.enrich.notice` keeps only its last call, so a clamp and whatever this response says
    // after it go out as one notice, the clamp first — even on a page that holds the whole range.
    const limit = clampLimit('noaa_marine_get_currents', input.limit, ctx);
    const notify = (...details: (string | undefined)[]) => {
      const notice = [limit.notice, ...details].filter(Boolean).join(' ');
      if (notice) ctx.enrich.notice(notice);
    };

    // CO-OPS put a sentence where the event array belongs: the station's currents are real,
    // it just will not predict them as discrete events. Report that answer on both surfaces
    // rather than discarding it as an empty result.
    if (result.statement) {
      notify(
        `CO-OPS returned a statement instead of current predictions for station ${stationId}: "${result.statement}".`,
      );
      ctx.log.info('Current predictions returned a CO-OPS statement', {
        station_id: stationId,
        interval: input.interval,
      });
      const empty = { ...identity, bin: null, depth: null };
      return input.interval === 'MAX_SLACK'
        ? { ...empty, events: [] }
        : { ...empty, predictions: [] };
    }

    if (result.events !== undefined) {
      const raw = result.events;
      if (raw.length === 0) {
        throw ctx.fail(
          'no_predictions',
          `No current predictions for station ${stationId} in the date range.`,
        );
      }

      const events = raw.map((e) => {
        const typeRaw = (e.Type ?? '').toLowerCase();
        const type: FlowSense = typeRaw.includes('flood')
          ? 'flood'
          : typeRaw.includes('ebb')
            ? 'ebb'
            : 'slack';

        const entry: {
          time: string;
          type: FlowSense;
          speed?: number;
          direction?: number;
        } = {
          time: e.Time,
          type,
        };
        // Slack water is the one event CO-OPS gives a zero speed, and a zero peak speed
        // carries nothing — so the falsy check is what keeps `speed` absent there.
        if (e.Velocity_Major) entry.speed = Math.abs(e.Velocity_Major);
        const bearing = meanBearing(e, type);
        if (bearing !== null) entry.direction = bearing;
        return entry;
      });

      // A range that fits one page comes back whole and discloses no page; anything longer
      // is a page that says what it left behind.
      const page = pageRows(events, { limit: limit.applied, offset: input.offset });
      if (!page.whole) ctx.enrich(pageDisclosure(page));
      const echo = binEcho(raw);
      const fallback = input.interval === '6min';
      const binLabel = echo.bin === null ? 'the selected bin' : `bin ${echo.bin}`;
      const fallbackNotice = fallback
        ? `CO-OPS returned max/slack events because ${binLabel} has no 6-minute curve.`
        : undefined;
      notify(fallbackNotice, page.whole ? undefined : pageNotice(page, 'events'));

      ctx.log.info('Current predictions (MAX_SLACK) fetched', {
        station_id: stationId,
        event_count: page.rows.length,
        matched: page.matched,
      });

      return { ...identity, ...echo, events: page.rows, ...(fallback ? { predictions: [] } : {}) };
    }

    // 6-min interval
    const raw6 = result.predictions ?? [];
    if (raw6.length === 0) {
      throw ctx.fail(
        'no_predictions',
        `No 6-min current predictions for station ${stationId} in the date range.`,
      );
    }

    const predictions = raw6.map((p) => {
      const velocity = p.Velocity_Major ?? 0;
      const type = flowSense(velocity);
      return {
        time: p.Time,
        type,
        speed: Math.abs(velocity),
        direction: meanBearing(p, type),
      };
    });

    const dstDates =
      input.time_zone === 'lst_ldt'
        ? dstClockChangeDates(range.beginDate, range.endDate)
        : undefined;
    let dstNotice: string | undefined;
    if (dstDates && dstDates.autumn.length > 0) {
      const observedst = await svc.readStationObservedDst(stationId, ctx);
      if (observedst !== false) dstNotice = autumnDstNotice(dstDates.autumn, observedst);
    }

    const page = pageRows(predictions, { limit: limit.applied, offset: input.offset });
    if (!page.whole) ctx.enrich(pageDisclosure(page));
    notify(dstNotice, page.whole ? undefined : pageNotice(page, 'predictions'));

    ctx.log.info('Current predictions (6min) fetched', {
      station_id: stationId,
      count: page.rows.length,
      matched: page.matched,
    });

    return { ...identity, ...binEcho(raw6), predictions: page.rows };
  },

  format: (result) => {
    const speedUnit = result.units === 'metric' ? 'cm/s' : 'kt';
    const depthUnit = result.units === 'metric' ? 'm' : 'ft';

    const meta = [`**Units:** ${result.units} (speed in ${speedUnit})`];
    if (result.bin !== null) meta.push(`**Bin:** ${result.bin}`);
    if (result.depth !== null) meta.push(`**Depth:** ${result.depth} ${depthUnit}`);

    const lines: string[] = [
      `## Tidal Currents — ${escapeMarkdownInline(result.station_name)} (${escapeMarkdownInline(result.station_id)})`,
      meta.join(' · '),
      '',
    ];

    if (result.events?.length) {
      lines.push(`**Events** (${result.events.length} max/slack events):`);
      for (const e of result.events) {
        const speed = e.speed !== undefined ? ` ${e.speed} ${speedUnit}` : '';
        const dir = e.direction !== undefined ? ` @${e.direction}°` : '';
        lines.push(`${escapeMarkdownInline(e.time)}: ${e.type}${speed}${dir}`);
      }
    } else if (result.events) {
      lines.push('**Events:** none returned.');
    }

    if (result.predictions?.length) {
      lines.push(`**6-min predictions** (${result.predictions.length} records):`);
      // Every row of the page, never a head slice: the page is already bounded, and a slice
      // here would leave a content[]-only client unable to reach the rows it omits.
      for (const p of result.predictions) {
        const dirStr = p.direction !== null ? ` @${p.direction}°` : '';
        lines.push(`${escapeMarkdownInline(p.time)}: ${p.type} ${p.speed} ${speedUnit}${dirStr}`);
      }
    } else if (result.predictions) {
      lines.push('**6-min predictions:** none returned.');
    }

    if (result.observations?.length) {
      lines.push(`**Observed currents** (${result.observations.length} readings):`);
      for (const o of result.observations) {
        lines.push(`${escapeMarkdownInline(o.time)}: ${o.speed} ${speedUnit} @${o.direction}°`);
      }
    } else if (result.observations) {
      lines.push('**Observed currents:** none returned.');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
