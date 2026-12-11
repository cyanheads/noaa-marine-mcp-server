/**
 * @fileoverview noaa_marine_get_currents tool — tidal current predictions from CO-OPS.
 * @module mcp-server/tools/definitions/noaa-marine-get-currents.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema, offsetSchema } from '@/mcp-server/tools/limit-clamp.js';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import { getCoopsService, isCoopsBodyError } from '@/services/coops/coops-service.js';
import { COOPS_DATE_FORM, validateCoopsDateRange } from '@/services/coops/date-range.js';
import { pageDisclosure, pageNotice, pageRows } from '@/services/coops/row-page.js';
import type { CoopsCurrent6MinRow, CoopsCurrentRow } from '@/services/coops/types.js';

/** Flow sense of a predicted current, shared by the event and 6-minute surfaces. */
type FlowSense = 'flood' | 'ebb' | 'slack';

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
  description: `Tidal current predictions for a CO-OPS current station: max flood and ebb speeds, slack times, and mean flood and ebb bearings. For observed NDBC ocean-current measurements by depth, use noaa_marine_get_current_profile. MAX_SLACK (default, up to 365 days) returns peak and slack events for passage planning. 6min (up to 31 days) returns a continuous curve for a harmonic bin. A subordinate bin returns max/slack events with a notice and empty predictions. Select a depth bin from bins[] on a noaa_marine_find_stations current row, or let CO-OPS choose its default. The response echoes the answered bin and depth. When CO-OPS returns a statement about weak and variable currents, the notice carries its wording and the requested series is empty. Both intervals page the returned series by row count from offset, up to limit. A partial page reports rows_matched, rows_returned, and next_offset. Use noaa_marine_find_stations with types=["current"] for alphanumeric current station IDs such as ACT4176.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    station_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,20}$/)
      .describe(
        'CO-OPS current station ID (alphanumeric, e.g. "ACT4176"). Obtain from noaa_marine_find_stations with types=["current"].',
      ),
    begin_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".')
      .describe('Start date, YYYYMMDD or YYYY-MM-DD, e.g. "20240601" or "2024-06-01".'),
    end_date: z
      .string()
      .regex(COOPS_DATE_FORM, 'Must be YYYYMMDD or YYYY-MM-DD, e.g. "20240607" or "2024-06-07".')
      .describe('End date (inclusive), YYYYMMDD or YYYY-MM-DD, e.g. "20240607" or "2024-06-07".'),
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
        'MAX_SLACK (default, up to 365 days) returns max flood, max ebb, and slack events. 6min (up to 31 days) returns a continuous curve for harmonic bins and max/slack events for subordinate bins.',
      ),
    bin: z
      .number()
      .int()
      .optional()
      .describe(
        'Depth bin to predict for, taken from the bins[] array on a noaa_marine_find_stations current row (e.g. 15, 10 or 1 at PUG1515). Omit to let CO-OPS choose its default. A bin the station does not publish comes back as bin_unavailable naming the bins it does.',
      ),
    offset: offsetSchema(
      'Row offset into the returned series, whether max/slack events or a 6-minute curve. 0 (default) starts at the first row; pass next_offset from a previous call to continue. An offset past the last row returns an empty page.',
    ),
    limit: limitSchema(
      'noaa_marine_get_currents',
      'Rows to return on this page from the series CO-OPS returned, either max/slack events or 6-minute rows.',
    ),
  }),
  inputAliases: { start_date: 'begin_date', startDate: 'begin_date' },

  output: z.object({
    station_id: z.string().describe('Station ID echoed from the request — for chaining.'),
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
        'Depth bin CO-OPS answered with — the requested bin or the default it selected. Null when CO-OPS returned no prediction rows.',
      ),
    depth: z
      .number()
      .nullable()
      .describe(
        'Depth of the returned bin, in the requested units: feet under english, meters under metric. Distinct from the bins[].depth on a noaa_marine_find_stations row, which the catalog always publishes in feet. Null when CO-OPS publishes no depth for the bin, or when the response carried no prediction rows.',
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
        '6-minute continuous current predictions from offset up to limit. Present for 6min, and empty when CO-OPS answered with events or a statement — read notice for details.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        "CO-OPS's statement about the station, an explanation when 6min returns events, or page coverage and how to reach the next page. Opens with the requested and applied values when limit was clamped to its cap.",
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
        'Prediction rows the requested date range matched, before the page was cut. Absent when the whole matched series was returned.',
      ),
    rows_returned: z
      .number()
      .int()
      .optional()
      .describe(
        'Rows this page carries in the returned events or predictions series. Absent when the whole matched series was returned.',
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
        'Resolve the place to a current station ID with noaa_marine_find_stations, query set to the name and types=["current"], or by latitude and longitude when no station carries the name, then call again with an ID whose bins[] report a harmonic prediction_class.',
    },
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS rejected the station ID as unknown or invalid — current stations require alphanumeric IDs — or reported no current predictions for an ID the current-predictions catalog does not list.',
      recovery:
        'Use noaa_marine_find_stations with types=["current"] to obtain a valid current station ID like ACT4176.',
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
      when: 'The request exceeds the CO-OPS date span limit for the selected interval.',
      recovery:
        'Split the date range into calls within the reported limit (31 days for 6min or 365 days for MAX_SLACK by default).',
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
      when: 'CO-OPS rejected the requested bin because the station publishes no predictions at that bin.',
      recovery:
        'Read bins[] on the station row from noaa_marine_find_stations and retry with one of those bin numbers, or omit bin to let CO-OPS choose its default.',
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
    const placeName = stationNameGuard(input.station_id, 'current');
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
    const maxDays = input.interval === '6min' ? 31 : 365;
    if (range.spanDays > maxDays) {
      throw ctx.fail(
        'date_range_exceeded',
        `Date range of ${range.spanDays} days exceeds the CO-OPS limit of ${maxDays} days for ${input.interval}.`,
        { max_days: maxDays },
      );
    }

    const svc = getCoopsService();

    // Fetch station list (for name resolution) and predictions in parallel.
    // CO-OPS currents_predictions API does not return station metadata — station list is best-effort.
    const [currentStations, predResult] = await Promise.allSettled([
      svc.getStations('currentpredictions', ctx),
      svc.fetchCurrentPredictions(
        {
          station: input.station_id,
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

    const stationMeta =
      currentStations.status === 'fulfilled'
        ? currentStations.value.find((s) => s.id === input.station_id)
        : undefined;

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
            `Station ${input.station_id} publishes no current predictions at bin ${input.bin}.`,
            bins && bins.length > 0
              ? {
                  available_bins: bins,
                  recovery: {
                    hint: `Station ${input.station_id} publishes bins ${bins.join(', ')} — retry with one of those, or omit bin to let CO-OPS choose its default.`,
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
           * unread catalog cannot rule the ID out, so it keeps the coverage answer too. Membership
           * ignores letter case, as CO-OPS does when it reads a current ID (`act4176` answers as
           * ACT4176), so a cataloged station sent in another case is not reported unknown.
           */
          const requested = input.station_id.toUpperCase();
          const cataloged =
            currentStations.status === 'fulfilled' &&
            currentStations.value.some((s) => s.id.toUpperCase() === requested);
          if (currentStations.status === 'fulfilled' && !cataloged) {
            throw ctx.fail(
              'station_not_found',
              `CO-OPS publishes no current predictions for station ${input.station_id}, which is not in its current-predictions catalog.`,
            );
          }
          throw ctx.fail(
            'predictions_unavailable',
            cataloged
              ? `CO-OPS publishes no current predictions for station ${input.station_id}, though it is in the current-predictions catalog.`
              : `CO-OPS publishes no current predictions for station ${input.station_id}.`,
          );
        }
        if (err.coopsReason === 'no_predictions') {
          throw ctx.fail(
            'no_predictions',
            `No current prediction data for station ${input.station_id} in the requested date range.`,
          );
        }
        // station_error or no_data → station_not_found
        throw ctx.fail(
          'station_not_found',
          `CO-OPS does not have current data for station ${input.station_id} — use noaa_marine_find_stations with types=["current"] to find a valid station.`,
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
          );
        }
      }
      throw err;
    }

    const result = predResult.value;
    const identity = {
      station_id: input.station_id,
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
        `CO-OPS returned a statement instead of current predictions for station ${input.station_id}: "${result.statement}".`,
      );
      ctx.log.info('Current predictions returned a CO-OPS statement', {
        station_id: input.station_id,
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
          `No current predictions for station ${input.station_id} in the date range.`,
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
        station_id: input.station_id,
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
        `No 6-min current predictions for station ${input.station_id} in the date range.`,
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

    const page = pageRows(predictions, { limit: limit.applied, offset: input.offset });
    if (!page.whole) ctx.enrich(pageDisclosure(page));
    notify(page.whole ? undefined : pageNotice(page, 'predictions'));

    ctx.log.info('Current predictions (6min) fetched', {
      station_id: input.station_id,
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

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
