/**
 * @fileoverview noaa_marine_get_flood_days tool — CO-OPS annual high-tide flooding counts,
 * latest meteorological-year outlook, and optional decadal sea-level-rise projections.
 * @module mcp-server/tools/definitions/noaa-marine-get-flood-days.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import { getCoopsService } from '@/services/coops/coops-service.js';
import {
  HTF_PROJECTION_SEVERITIES,
  type HtfMonthlyCoverageRead,
  type HtfOutlookRead,
  type HtfProjectionsRead,
  resolveFloodYearRange,
  selectAnnualFloodYears,
  selectPartialCoverageCandidateYears,
} from '@/services/coops/flood-days.js';

function formatNullableNumber(value: number | null): string {
  return value === null ? 'n/a' : String(value);
}

function formatNullablePercent(value: number | null): string {
  return value === null ? 'n/a' : `${value}%`;
}

function formatYearMonth(year: number, month: number): string {
  return `${year}-${String(month).padStart(2, '0')}`;
}

function partialYearsNotice(
  partialRows: readonly { through_month: number; year: number }[],
): string {
  const [first] = partialRows;
  if (partialRows.length === 1 && first) {
    return `Annual counts and percent_complete for ${first.year} reflect NOAA's processed months through ${formatYearMonth(first.year, first.through_month)} rather than the full calendar year or elapsed days to date.`;
  }
  const labels = partialRows.map(
    (row) => `${row.year} (through ${formatYearMonth(row.year, row.through_month)})`,
  );
  const joined =
    labels.length === 2
      ? `${labels[0]} and ${labels[1]}`
      : `${labels.slice(0, -1).join(', ')}, and ${labels.at(-1)}`;
  return `Annual counts and percent_complete for ${joined} reflect NOAA's processed months through those cutoffs rather than full calendar years or elapsed days to date.`;
}

function monthlyCoverageNotice(
  read: Exclude<HtfMonthlyCoverageRead, { kind: 'ok' }>,
  stationId: string,
  year: number,
  isCurrentUtcYear: boolean,
): string {
  if (isCurrentUtcYear) {
    if (read.kind === 'empty') {
      return `CO-OPS returned no monthly high-tide flooding rows for station ${stationId} in ${year}, so through_month is omitted; ${year} counts and percent_complete cover only NOAA's processed months rather than elapsed days to date.`;
    }
    if (read.throttled) {
      return `CO-OPS answered the ${year} monthly high-tide flooding coverage read for station ${stationId} with HTTP 403, which it returns while it throttles a burst of requests from one address, so through_month is omitted; ${year} counts and percent_complete cover only NOAA's processed months rather than elapsed days to date, and annual counts are unaffected. Wait a couple of minutes before calling again for the monthly cutoff, and space successive calls.`;
    }
    return `The ${year} monthly high-tide flooding coverage read for station ${stationId} failed, so through_month is omitted; ${year} counts and percent_complete cover only NOAA's processed months rather than elapsed days to date, and annual counts are unaffected. Retry to obtain the monthly cutoff.`;
  }

  if (read.kind === 'empty') {
    return `CO-OPS returned no monthly high-tide flooding rows for station ${stationId} in ${year}, so monthly coverage for ${year} could not be verified and ${year} may still exclude recent unprocessed months; year_to_date and through_month are omitted.`;
  }
  if (read.throttled) {
    return `CO-OPS answered the ${year} monthly high-tide flooding coverage read for station ${stationId} with HTTP 403, which it returns while it throttles a burst of requests from one address, so monthly coverage for ${year} could not be verified and ${year} may still exclude recent unprocessed months; annual counts are unaffected. Wait a couple of minutes before calling again to verify the monthly cutoff, and space successive calls.`;
  }
  return `The ${year} monthly high-tide flooding coverage read for station ${stationId} failed, so monthly coverage for ${year} could not be verified and ${year} may still exclude recent unprocessed months; annual counts are unaffected. Retry to verify the monthly cutoff.`;
}

function outlookNotice(read: Exclude<HtfOutlookRead, { kind: 'ok' }>, stationId: string): string {
  if (read.kind === 'empty') {
    return `NOAA publishes no annual high-tide flooding outlook for station ${stationId}, so outlook is omitted.`;
  }
  if (read.throttled) {
    return `CO-OPS answered the annual high-tide flooding outlook read for station ${stationId} with HTTP 403, which it returns while it throttles a burst of requests from one address, so outlook is absent; annual counts are unaffected. Wait a couple of minutes before calling again for the outlook, and space successive calls.`;
  }
  return `The annual high-tide flooding outlook read for station ${stationId} failed, so outlook is absent; annual counts are unaffected. Retry to obtain the outlook.`;
}

function projectionsNotice(
  read: Exclude<HtfProjectionsRead, { kind: 'ok' }>,
  stationId: string,
): string {
  if (read.kind === 'empty') {
    return `NOAA publishes no decadal high-tide flooding projections for station ${stationId}, so projections is omitted.`;
  }
  if (read.throttled) {
    return `CO-OPS answered the decadal high-tide flooding projections read for station ${stationId} with HTTP 403, which it returns while it throttles a burst of requests from one address, so projections is absent; annual counts are unaffected. Wait a couple of minutes before calling again for the decadal projections, and space successive calls.`;
  }
  return `The decadal high-tide flooding projections read for station ${stationId} failed, so projections is absent; annual counts are unaffected. Retry to obtain the decadal projections.`;
}

export const noaaMarineGetFloodDays = tool('noaa_marine_get_flood_days', {
  title: 'Get Flood Days',
  description: `Annual high-tide flooding (HTF) day counts, the latest meteorological-year (May–April) flood outlook, and optional decadal sea-level-rise flood projections (2020–2100) for a CO-OPS water-level station. Annual rows report minor_days, moderate_days, and major_days alongside missing_days and percent_complete; severity counts are cumulative and overlapping (a major flood day is also counted in moderate_days and minor_days — never sum across severities), and null counts or completeness values are preserved rather than converted to zero. Partial years (verified against NOAA's monthly HTF coverage, which typically lags by about two months — including the prior calendar year before November–December are processed) carry year_to_date: true and through_month (1–12), with counts and percent_complete covering only NOAA's processed months through that cutoff rather than a full calendar year or elapsed days to date; verified 12-month years omit both fields. Defaults follow UTC calendar years: omitting both begin_year and end_year returns the last 10 years (currentYear - 9 through currentYear), giving only begin_year runs through the current UTC year, and giving only end_year returns end_year - 9 through end_year. A window with no rows in the station's published history returns years: [] with a notice naming the station's published span. Pass include_projections: true to also fetch NOAA's flattened decadal projections across minor, moderate, and major severities and five sea-level-rise scenarios (low, int_low, intermediate, int_high, high). Optional outlook, projection, and recent-year monthly coverage reads run in parallel only after annual coverage is confirmed (historical-only windows spend zero monthly requests), degrade with distinct notices without failing the annual counts, and omit projections with zero extra requests when include_projections is false. For observed water levels, paired tide predictions, and station flood thresholds, use noaa_marine_get_water_level; for monthly mean water levels and relative sea-level trends, use noaa_marine_get_monthly_means. Use noaa_marine_find_stations with types=["water_level"] first to resolve a place name or location to a station ID.`,
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    station_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,20}$/)
      .describe(
        'CO-OPS water-level station ID (numeric, e.g. "9447130" for Seattle or "8665530" for Charleston). Obtain from noaa_marine_find_stations with types=["water_level"].',
      ),
    begin_year: z
      .number()
      .int()
      .min(1000)
      .max(9999)
      .optional()
      .describe(
        'First calendar year to include (inclusive, 4-digit year, e.g. 2017). When both begin_year and end_year are omitted, defaults to currentUtcYear - 9. When only end_year is supplied, defaults to end_year - 9.',
      ),
    end_year: z
      .number()
      .int()
      .min(1000)
      .max(9999)
      .optional()
      .describe(
        "Last calendar year to include (inclusive, 4-digit year, e.g. 2026). When only begin_year is supplied, defaults to the current UTC year. Future years are accepted and return years: [] with a notice naming the station's published span.",
      ),
    include_projections: z
      .boolean()
      .default(false)
      .describe(
        'When true, also fetch NOAA decadal high-tide flooding projections (2020–2100 across five sea-level-rise scenarios for minor, moderate, and major severity). Defaults to false (zero projection requests).',
      ),
  }),
  inputAliases: { start_year: 'begin_year' },

  output: z.object({
    station_id: z.string().describe('Station ID echoed from the request — for chaining.'),
    station_name: z.string().describe('Station name as returned by CO-OPS.'),
    begin_year: z
      .number()
      .int()
      .describe('Applied start calendar year (inclusive) after UTC defaults.'),
    end_year: z
      .number()
      .int()
      .describe('Applied end calendar year (inclusive) after UTC defaults.'),
    years: z
      .array(
        z
          .object({
            year: z.number().int().describe('Calendar year of the annual flood-day counts.'),
            minor_days: z
              .number()
              .int()
              .nullable()
              .describe(
                "Days reaching or exceeding NOAA's minor high-tide flooding threshold (cumulative — includes moderate and major flood days; never sum across severities). Null when NOAA reports no count for the year.",
              ),
            moderate_days: z
              .number()
              .int()
              .nullable()
              .describe(
                "Days reaching or exceeding NOAA's moderate high-tide flooding threshold (cumulative — includes major flood days; never sum across severities). Null when NOAA reports no count for the year.",
              ),
            major_days: z
              .number()
              .int()
              .nullable()
              .describe(
                "Days reaching or exceeding NOAA's major high-tide flooding threshold (also counted in moderate_days and minor_days; never sum across severities). Null when NOAA reports no count for the year.",
              ),
            missing_days: z
              .number()
              .int()
              .nullable()
              .describe(
                'Number of days in the year with missing gauge data (NOAA nanCount). Null when absent.',
              ),
            percent_complete: z
              .number()
              .nullable()
              .describe(
                'Percentage of NOAA-processed days in the year with valid gauge data (NOAA percent_completeness, 0–100). For a partial year (year_to_date: true), reflects only the months NOAA has processed through through_month rather than a full calendar year or elapsed days to date. Null when absent.',
              ),
            year_to_date: z
              .boolean()
              .optional()
              .describe(
                "True when the year has partial NOAA-processed coverage rather than a complete 12-month calendar year (verified against NOAA's monthly HTF coverage with through_month < 12, or kept as a fallback on the current UTC year when monthly coverage is unavailable). Omitted on verified 12-month years, historical years, and unverified prior years.",
              ),
            through_month: z
              .number()
              .int()
              .min(1)
              .max(12)
              .optional()
              .describe(
                "Last calendar month (1–11) included in NOAA-processed counts for a partial year (present alongside year_to_date: true when verified against NOAA's monthly HTF coverage and less than 12). Omitted on verified 12-month years, historical years, or when monthly coverage could not be verified.",
              ),
          })
          .describe('One calendar year of CO-OPS high-tide flooding counts.'),
      )
      .describe(
        'Annual high-tide flooding counts sorted ascending by year within [begin_year, end_year]. Empty when no published rows fall inside the requested window (see notice for the published span).',
      ),
    outlook: z
      .object({
        met_year: z
          .number()
          .int()
          .describe(
            'Meteorological year of the outlook (runs May of met_year through April of met_year + 1; latest published outlook selected by maximum metYear, tie-broken by issued_date).',
          ),
        low_days: z
          .number()
          .describe(
            'Lower bound of the projected high-tide flood-day range for the meteorological year (NOAA lowConf — flood days, not a confidence percentage).',
          ),
        high_days: z
          .number()
          .describe(
            'Upper bound of the projected high-tide flood-day range for the meteorological year (NOAA highConf — flood days, not a confidence percentage).',
          ),
        issued_date: z
          .string()
          .describe('Date NOAA issued the outlook, YYYY-MM-DD (NOAA projectDate).'),
        method: z
          .string()
          .optional()
          .describe(
            'Statistical projection method NOAA used (e.g. "Linear with ENSO Sensitivity"). Omitted when null or blank.',
          ),
      })
      .optional()
      .describe(
        'Latest published NOAA meteorological-year (May–April) high-tide flooding outlook for the station. Omitted when NOAA publishes no outlook or the outlook read fails (see notice).',
      ),
    projections: z
      .array(
        z
          .object({
            severity: z
              .enum(HTF_PROJECTION_SEVERITIES)
              .describe(
                'High-tide flooding severity level: "minor", "moderate", or "major". Counts are cumulative/overlapping across severities; never sum.',
              ),
            decade: z.number().int().describe('Projection decade (e.g. 2020 through 2100).'),
            low: z
              .number()
              .nullable()
              .describe(
                'Projected annual flood days under the NOAA Low sea-level-rise scenario. Null when absent.',
              ),
            int_low: z
              .number()
              .nullable()
              .describe(
                'Projected annual flood days under the NOAA Intermediate-Low sea-level-rise scenario. Null when absent.',
              ),
            intermediate: z
              .number()
              .nullable()
              .describe(
                'Projected annual flood days under the NOAA Intermediate sea-level-rise scenario. Null when absent.',
              ),
            int_high: z
              .number()
              .nullable()
              .describe(
                'Projected annual flood days under the NOAA Intermediate-High sea-level-rise scenario. Null when absent.',
              ),
            high: z
              .number()
              .nullable()
              .describe(
                'Projected annual flood days under the NOAA High sea-level-rise scenario. Null when absent.',
              ),
            source: z
              .string()
              .optional()
              .describe(
                'Source publication URL for the decadal projection (absolute URL). Omitted when null or blank.',
              ),
          })
          .describe('One decadal high-tide flooding projection row for a severity and decade.'),
      )
      .optional()
      .describe(
        'Flattened decadal high-tide flooding projections (minor, moderate, major × decades such as 2020–2100 across five NOAA sea-level-rise scenarios), returned only when include_projections is true. Omitted when include_projections is false, when NOAA publishes none, or when the projection read fails (see notice).',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Station published span when no annual rows fall in the requested window, partial-year processed-month cutoffs (YYYY-MM) or unverified monthly-coverage fallbacks, and why outlook or projections is absent when empty or failed (including temporary CO-OPS throttling wait guidance) — whichever apply, composed into one string.',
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
      reason: 'invalid_year_range',
      code: JsonRpcErrorCode.ValidationError,
      when: 'begin_year is greater than end_year after applying UTC defaults. Rejected locally before any CO-OPS request.',
      recovery:
        'Provide begin_year less than or equal to end_year, or omit begin_year when querying historical years by end_year alone.',
    },
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'CO-OPS returned no annual high-tide flooding data for the station ID and the ID is absent from the CO-OPS waterlevels, historicwl, and tidepredictions catalogs (or CO-OPS rejected the ID with HTTP 400).',
      recovery:
        'Use noaa_marine_find_stations with types=["water_level"] to obtain a valid CO-OPS station ID.',
    },
    {
      reason: 'no_flood_days',
      code: JsonRpcErrorCode.NotFound,
      when: 'The station is listed in CO-OPS catalogs (or catalogs were unavailable to confirm absence), but NOAA publishes no high-tide flooding annual count series for this station (e.g. Great Lakes or gauges without NOS flood thresholds).',
      recovery:
        'Choose a coastal gauge with high-tide flooding coverage via noaa_marine_find_stations with types=["water_level"], or use noaa_marine_get_water_level for observed heights at this station.',
    },
    {
      reason: 'upstream_throttled',
      code: JsonRpcErrorCode.RateLimited,
      when: 'CO-OPS answered the annual high-tide flooding request with HTTP 403, which it returns for about two minutes while it throttles a burst of requests from one address.',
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

    const now = new Date();
    const currentUtcYear = now.getUTCFullYear();
    const currentUtcMonth = now.getUTCMonth() + 1;
    const range = resolveFloodYearRange(input.begin_year, input.end_year, currentUtcYear);
    if (!range.ok) {
      throw ctx.fail('invalid_year_range', range.error);
    }

    const svc = getCoopsService();
    const annual = await svc.fetchAnnualFloodCounts(input.station_id, ctx).catch((err: unknown) => {
      if (err instanceof McpError && err.data?.status === 400) {
        throw ctx.fail(
          'station_not_found',
          `CO-OPS rejected station ${input.station_id} as not a valid station.`,
        );
      }
      throw err;
    });

    // Skip optional outlook/projection reads completely on empty annual coverage (avoids HTTP 500
    // HTML on uncovered stations such as Great Lakes gauges) and consult catalogs to separate
    // unknown IDs from known stations without HTF series.
    if (annual.rows.length === 0) {
      const catalogCheck = await svc.checkFloodStationCatalogs(input.station_id, ctx);
      if (catalogCheck === 'not_found') {
        throw ctx.fail(
          'station_not_found',
          `CO-OPS returned no high-tide flooding data for station ${input.station_id}, which is absent from its water-level, historic water-level, and tide-prediction catalogs.`,
        );
      }
      const suffix =
        catalogCheck === 'unknown'
          ? ' CO-OPS station catalogs were unavailable to verify whether the station ID exists.'
          : '';
      throw ctx.fail(
        'no_flood_days',
        `NOAA publishes no high-tide flooding annual counts for station ${input.station_id}.${suffix}`,
      );
    }

    const windowRows = annual.rows.filter(
      (row) => row.year >= range.beginYear && row.year <= range.endYear,
    );
    const candidateYears = selectPartialCoverageCandidateYears(
      windowRows,
      annual.publishedEndYear,
      range.currentUtcYear,
      currentUtcMonth,
    );

    // Annual coverage confirmed — run optional reads in parallel without failing annual rows.
    const [outlookRead, projectionsRead, monthlyReads] = await Promise.all([
      svc.readHtfAnnualOutlook(input.station_id, ctx),
      input.include_projections
        ? svc.readHtfDecadalProjections(input.station_id, ctx)
        : Promise.resolve(undefined),
      Promise.all(
        candidateYears.map(
          async (year) =>
            [year, await svc.readHtfMonthlyCoverage(input.station_id, year, ctx)] as const,
        ),
      ),
    ]);

    const monthlyCoverage = new Map<number, HtfMonthlyCoverageRead>(monthlyReads);
    const years = selectAnnualFloodYears(
      annual,
      range.beginYear,
      range.endYear,
      range.currentUtcYear,
      monthlyCoverage,
    );

    const notices: string[] = [];
    if (
      years.length === 0 &&
      annual.publishedStartYear !== null &&
      annual.publishedEndYear !== null
    ) {
      notices.push(
        `CO-OPS publishes annual high-tide flooding counts for station ${input.station_id} for ${annual.publishedStartYear}–${annual.publishedEndYear}; no annual rows fall in ${range.beginYear}–${range.endYear}.`,
      );
    }
    const partialRows = years.filter(
      (row): row is typeof row & { through_month: number } => row.through_month !== undefined,
    );
    if (partialRows.length > 0) {
      notices.push(partialYearsNotice(partialRows));
    }
    for (const [year, read] of monthlyReads) {
      if (read.kind !== 'ok') {
        notices.push(
          monthlyCoverageNotice(read, input.station_id, year, year === range.currentUtcYear),
        );
      }
    }
    if (outlookRead.kind !== 'ok') {
      notices.push(outlookNotice(outlookRead, input.station_id));
    }
    if (projectionsRead && projectionsRead.kind !== 'ok') {
      notices.push(projectionsNotice(projectionsRead, input.station_id));
    }
    if (notices.length > 0) {
      ctx.enrich.notice(notices.join(' '));
    }

    ctx.log.info('High-tide flooding days fetched', {
      station_id: input.station_id,
      begin_year: range.beginYear,
      end_year: range.endYear,
      years_returned: years.length,
      partial_years_checked: candidateYears.length,
      has_outlook: outlookRead.kind === 'ok',
      projections_returned: projectionsRead?.kind === 'ok' ? projectionsRead.projections.length : 0,
    });

    return {
      station_id: input.station_id,
      station_name: annual.stationName ?? input.station_id,
      begin_year: range.beginYear,
      end_year: range.endYear,
      years,
      ...(outlookRead.kind === 'ok' ? { outlook: outlookRead.outlook } : {}),
      ...(projectionsRead?.kind === 'ok' ? { projections: [...projectionsRead.projections] } : {}),
    };
  },

  format: (result) => {
    const lines: string[] = [
      `## High Tide Flooding — ${escapeMarkdownInline(result.station_name)} (${escapeMarkdownInline(result.station_id)})`,
      `**Years requested:** ${result.begin_year}–${result.end_year}`,
      'Severity counts are cumulative and overlapping (a major flood day is also counted in moderate and minor — never sum across severities).',
    ];

    if (result.outlook) {
      const o = result.outlook;
      const methodPart = o.method ? `; method: ${escapeMarkdownInline(o.method)}` : '';
      lines.push(
        `**Annual Outlook** (met year ${o.met_year}, May–Apr): ${o.low_days}–${o.high_days} flood days (issued ${escapeMarkdownInline(o.issued_date)}${methodPart})`,
      );
    }

    lines.push('', `**Annual Flood Days** (${result.years.length} years):`);
    if (result.years.length === 0) {
      lines.push('No annual flood-day records in the requested year range.');
    } else {
      for (const y of result.years) {
        const flags: string[] = [];
        if (y.year_to_date) flags.push('year_to_date');
        if (y.through_month !== undefined) {
          flags.push(`through ${formatYearMonth(y.year, y.through_month)}`);
        }
        const ytd = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
        lines.push(
          `${y.year}: minor ${formatNullableNumber(y.minor_days)} · moderate ${formatNullableNumber(y.moderate_days)} · major ${formatNullableNumber(y.major_days)} · missing ${formatNullableNumber(y.missing_days)} d · completeness ${formatNullablePercent(y.percent_complete)}${ytd}`,
        );
      }
    }

    if (result.projections && result.projections.length > 0) {
      lines.push(
        '',
        `**Decadal Projections** (${result.projections.length} rows, annual flood days by SLR scenario):`,
      );
      for (const p of result.projections) {
        const sourcePart = p.source ? ` · ${markdownLink('source', p.source)}` : '';
        lines.push(
          `- ${p.severity} ${p.decade}: low ${formatNullableNumber(p.low)} · int_low ${formatNullableNumber(p.int_low)} · intermediate ${formatNullableNumber(p.intermediate)} · int_high ${formatNullableNumber(p.int_high)} · high ${formatNullableNumber(p.high)}${sourcePart}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
