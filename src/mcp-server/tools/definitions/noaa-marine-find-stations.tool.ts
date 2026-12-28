/**
 * @fileoverview noaa_marine_find_stations tool — multi-source station discovery for CO-OPS and NDBC.
 * @module mcp-server/tools/definitions/noaa-marine-find-stations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampLimit, limitSchema, offsetSchema } from '@/mcp-server/tools/limit-clamp.js';
import { getCoopsService, isCoopsThrottled } from '@/services/coops/coops-service.js';
import { currentPredictionClass, tidePredictionClass } from '@/services/coops/prediction-class.js';
import { STATE_CODES } from '@/services/coops/station-state.js';
import type { CoopsStation } from '@/services/coops/types.js';
import { haversineKm } from '@/services/geo.js';
import { getNdbcService } from '@/services/ndbc/ndbc-service.js';

const COMBINING_MARKS = /\p{M}+/gu;
const APOSTROPHES = /['\u2018\u2019]/g;
const NON_ALNUM_RUN = /[^\p{L}\p{N}]+/gu;
const TWO_LETTER_STATE = /^[a-z]{2}$/;

/**
 * Folds diacritics, apostrophes, and punctuation in linear time into lowercase space-separated
 * words for flexible station matching.
 */
export function foldSearchText(text: string): string {
  return text
    .replace(COMBINING_MARKS, '')
    .normalize('NFD')
    .replace(COMBINING_MARKS, '')
    .toLowerCase()
    .replace(APOSTROPHES, '')
    .replace(NON_ALNUM_RUN, ' ')
    .trim();
}

/** Splits folded search text into unique words (empty array when text folds to empty). */
function foldSearchWords(text: string): string[] {
  const folded = foldSearchText(text);
  return folded ? [...new Set(folded.split(' '))] : [];
}

/** Filter values only a CO-OPS row can carry. */
const COOPS_FILTER_VALUES: readonly string[] = ['tide', 'current', 'water_level'];

/** Filter values only an NDBC row can carry — three data capabilities plus the buoy platform token. */
const NDBC_FILTER_VALUES: readonly string[] = ['met', 'current_profile', 'water_quality', 'buoy'];

/**
 * One depth bin a CO-OPS current station publishes predictions for. The catalog lists one
 * row per bin; they collapse onto a single station row as this array so a multi-bin station
 * does not consume several of the caller's result slots.
 */
const CurrentBinSchema = z
  .object({
    bin: z
      .number()
      .describe(
        'CO-OPS prediction bin number — pass it as the bin input of noaa_marine_get_currents with series="predicted". CO-OPS chooses the default bin when omitted. Observed current meters (series="observed") can use different bin numbers and defaults than predictions.',
      ),
    depth: z
      .number()
      .nullable()
      .describe(
        "Bin depth in FEET. The catalog publishes one figure with no unit switch, unlike the depth noaa_marine_get_currents echoes, which follows that call's units. Null when CO-OPS publishes no depth for the bin, which is usual where depth_type is U.",
      ),
    depth_type: z
      .string()
      .optional()
      .describe(
        'CO-OPS depth-reference code as published: B, S, or U. A U bin usually carries no depth. Omitted when the catalog row has none.',
      ),
    prediction_class: z
      .string()
      .optional()
      .describe(
        "CO-OPS prediction class for this bin: Harmonic bins (predicted from the bin's own harmonic analysis) and subordinate bins (derived by offsets from a reference station) serve flood/ebb/slack events. Harmonic bins can also serve a continuous 6-minute curve. For a subordinate bin, a 6min request may return events with a notice. A weak_and_variable bin may answer noaa_marine_get_currents with a coverage statement and no events, or report that no predictions are published at all. The class is per bin because one station can mix classes across its bins. An unrecognized catalog code is passed through verbatim.",
      ),
  })
  .describe(
    'One depth bin CO-OPS publishes current predictions for at this station, with its depth and prediction class.',
  );
type CurrentBin = z.infer<typeof CurrentBinSchema>;

/**
 * The narrowing dimensions the handler applied, echoed on a zero-match search so the
 * caller can tell an unsatisfiable filter combination from a genuine miss.
 */
const AppliedSearchSchema = z.object({
  catalogs_read: z
    .array(z.string().describe('Catalog name: coops or ndbc.'))
    .describe(
      'Catalogs this search actually fetched. Empty when source and state cancelled each other out and no catalog was read.',
    ),
  center: z
    .object({
      latitude: z.number().describe('Center latitude the proximity filter used.'),
      longitude: z.number().describe('Center longitude the proximity filter used.'),
    })
    .optional()
    .describe('Proximity-search center, present only when latitude and longitude were supplied.'),
  query: z
    .string()
    .optional()
    .describe(
      'The query as the server used it — trimmed and lowercased. Omitted when no query was supplied or it was blank.',
    ),
  radius_km: z
    .number()
    .optional()
    .describe(
      'Radius bound in km, present only when a center was given. Applies whenever a center is present and defaults to 100 km.',
    ),
  source: z.string().describe('The source filter applied: coops, ndbc, or all.'),
  state: z
    .string()
    .optional()
    .describe(
      "The state filter applied, matched against each station's resolved state: its own catalog code, or for a station publishing none the state of the nearest state-bearing CO-OPS tide or water-level station within 25 km. Restricts results to CO-OPS and excludes NDBC.",
    ),
  types: z
    .array(z.string().describe('A requested capability or platform filter value.'))
    .optional()
    .describe('The resolved types filter. Omitted when no types filter narrowed the search.'),
  types_by_source: z
    .object({
      coops: z
        .array(z.string().describe('CO-OPS-only filter value.'))
        .describe('Requested values only a CO-OPS row can carry.'),
      ndbc: z
        .array(z.string().describe('NDBC-only filter value.'))
        .describe('Requested values only an NDBC row can carry.'),
    })
    .optional()
    .describe(
      'The requested types split by the source that can carry them — every value belongs to exactly one source, so a single-source types filter reduces the search to that source.',
    ),
});
type AppliedSearch = z.infer<typeof AppliedSearchSchema>;

/** Which station catalogs this search tried to read, and how each one answered. */
const SourceReportSchema = z.object({
  answered: z
    .array(z.string().describe('Catalog name: coops or ndbc.'))
    .describe('Catalogs that returned a station list — the results cover these only.'),
  attempted: z
    .array(z.string().describe('Catalog name: coops or ndbc.'))
    .describe('Catalogs this search needed, after source and state decided which to read.'),
  failed: z
    .array(z.string().describe('Catalog name: coops or ndbc.'))
    .describe('Catalogs whose fetch rejected. A station served only by one of these is missing.'),
});
type SourceReport = z.infer<typeof SourceReportSchema>;

/**
 * Explains a zero-match search from the dimensions that were actually applied. Every clause
 * names a filter the handler used, so an unsatisfiable combination reads differently from a
 * genuine miss and the recovery points at the filter worth changing.
 */
function describeEmptySearch(applied: AppliedSearch, queryMatchCount: number): string {
  if (applied.catalogs_read.length === 0) {
    return [
      'No catalog was searched: state is a CO-OPS-only filter that excludes NDBC buoys, and',
      `source="${applied.source}" excludes CO-OPS, so the two leave nothing to read.`,
      `Drop state to reach NDBC buoys by query or coordinates, or keep state="${applied.state}" and set source="coops".`,
    ].join(' ');
  }

  const applied_clauses: string[] = [];
  const widen: string[] = [];

  if (applied.state) {
    applied_clauses.push(
      `state="${applied.state}" restricted the search to CO-OPS and excluded NDBC buoys, which carry no state`,
    );
    widen.push('drop state and search by query or coordinates to reach NDBC buoys');
  }

  if (applied.types && applied.types_by_source) {
    const list = applied.types.map((t) => `"${t}"`).join(', ');
    const { coops, ndbc } = applied.types_by_source;
    if (ndbc.length === 0) {
      applied_clauses.push(`types ${list} are CO-OPS-only values, so no NDBC row can carry them`);
    } else if (coops.length === 0) {
      applied_clauses.push(`types ${list} are NDBC-only values, so no CO-OPS row can carry them`);
    } else {
      applied_clauses.push(`types ${list} kept only stations carrying one of those values`);
    }
    widen.push('drop types or request another capability');
  }

  if (applied.query) {
    if (queryMatchCount > 0) {
      const filters = [
        ...(applied.state ? ['state'] : []),
        ...(applied.types ? ['types'] : []),
        ...(applied.center ? ['radius_km'] : []),
      ];
      applied_clauses.push(
        `query "${applied.query}" matched ${queryMatchCount} station${queryMatchCount === 1 ? '' : 's'} in ${applied.catalogs_read.join(' or ')}, none of which passed the remaining filters (${filters.join(', ')})`,
      );
    } else {
      applied_clauses.push(
        `query "${applied.query}" matched no station name or ID in ${applied.catalogs_read.join(' or ')}`,
      );
      widen.push("use fewer words, check the spelling, or try NOAA's abbreviation");
    }
  }

  if (applied.center && applied.radius_km !== undefined) {
    applied_clauses.push(
      `radius_km ${applied.radius_km} bounded the search around ${applied.center.latitude}, ${applied.center.longitude} — this bound applies whenever a center is given and defaults to 100 km`,
    );
    widen.push('increase radius_km (max 1000)');
  }

  const head =
    applied_clauses.length > 0
      ? `No station matched. Applied: ${applied_clauses.join('; ')}.`
      : `No station matched, and no narrowing filter was applied — ${applied.catalogs_read.join(' and ')} returned no stations at all.`;
  return widen.length > 0 ? `${head} To widen: ${widen.join(', or ')}.` : head;
}

export const noaaMarineFindStations = tool('noaa_marine_find_stations', {
  title: 'Find Marine Stations',
  description: `Find CO-OPS tide, water-level, current-prediction, and active observed current-meter stations and NDBC buoys near a location, by name, or by station ID, returning a unified list with source, data capabilities, coordinates, and — for NDBC — the physical platform class. This is the required first step for resolving a coordinate pair, a station name, or a bare station number to the station IDs the data tools take (query matches station names, IDs, and 2-letter CO-OPS state codes, not arbitrary places, so a town or marina no station is named after needs geocoding to coordinates first): CO-OPS tide IDs may include letters (e.g. TWC1165), water-level IDs are numeric (e.g. 9447130 for Seattle), CO-OPS current IDs are alphanumeric (e.g. ACT4176, cb0102), and NDBC station IDs are mostly 5-character alphanumeric codes (e.g. 46041), with some 7-digit numbers. Two axes are reported separately — capabilities and type name the data products a station serves (tide, current, water_level, met, current_profile, water_quality), while platform is the NDBC physical classification (buoy, fixed, oilrig, dart, tao, usv, other) that CO-OPS stations do not carry. Active CO-OPS observed current meters carry observed_currents: true for noaa_marine_get_currents with series="observed"; meter-only stations carry empty capabilities, omit type and bins, and stay discoverable when types is omitted. Supply latitude and longitude together for a proximity search, or query for a name/ID/state search matched against both sources, or state for CO-OPS coverage in one state; the filters combine, and without coordinates results order by exact ID match, literal query match, word match, then name. A search that matches nothing is a success with total_found: 0 carrying an echo of the filters that were applied, and a search whose catalogs did not all answer says which source or catalog is missing. CO-OPS prediction stations carry a third axis as well, prediction_class, which says what a station can actually answer: a tide station is either reference, serving hilo, hourly and 6-minute predictions, or subordinate, serving hilo only, while a current station carries its class per depth bin in bins[] — harmonic and subordinate bins serve flood/ebb/slack events, and harmonic bins can serve a continuous 6-minute curve. A subordinate bin may return events on a 6min request. A weak_and_variable bin may instead answer noaa_marine_get_currents with a coverage statement and no events, or report that CO-OPS publishes no predictions for it at all, so prefer a harmonic bin when one is in range.`,
  annotations: { readOnlyHint: true, openWorldHint: true },

  input: z.object({
    latitude: z
      .number()
      .min(-90)
      .max(90)
      .optional()
      .describe(
        'Center latitude in decimal degrees for proximity search. Required together with longitude — supplying only one is rejected rather than silently ignored. Optionally pair with radius_km.',
      ),
    longitude: z
      .number()
      .min(-180)
      .max(180)
      .optional()
      .describe(
        'Center longitude in decimal degrees for proximity search. Required together with latitude — supplying only one is rejected rather than silently ignored. Optionally pair with radius_km.',
      ),
    radius_km: z
      .number()
      .min(1)
      .max(1000)
      .default(100)
      .describe(
        'Search radius in kilometers when latitude/longitude are provided. Defaults to 100 km.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        'Station name, station ID, or place-and-state query matched case-insensitively on both sources. Matches literal name/ID substrings or word prefixes after folding punctuation, straight/curly apostrophes, and diacritics (e.g. "Seattle, WA", "st petersburg", "Port O’Connor", "Mayagüez", "9447130", "46041"). A 2-letter word also matches a CO-OPS station\'s resolved 2-letter state code exactly (derived codes included). Abbreviations are not expanded ("Pt. Reyes" still misses "Point Reyes"). Without latitude/longitude, exact ID matches rank first, then literal matches, then word-only matches; proximity searches order by distance. Blank or whitespace-only values are treated as omitted.',
      ),
    state: z
      .enum(STATE_CODES)
      .optional()
      .describe(
        'Filter by 2-letter US state or territory code. Applies to CO-OPS stations only — providing it restricts results to CO-OPS and excludes NDBC buoys (which carry no state). A station matches on its own catalog code, or — when its catalog rows carry none, as with every current station — on the state of the nearest state-bearing CO-OPS tide or water-level station within 25 km, which can be wrong on waters shared across a state or national border. E.g. "WA", "CA", "PR".',
      ),
    source: z
      .enum(['coops', 'ndbc', 'all'])
      .default('all')
      .describe(
        'Data source to search: coops (tide/water-level/current stations), ndbc (buoys), or all (default).',
      ),
    types: z
      .array(
        z
          .enum([
            'tide',
            'current',
            'water_level',
            'met',
            'current_profile',
            'water_quality',
            'buoy',
          ])
          .describe(
            'Filter value. Six are data capabilities, matched against a station\'s capabilities list: tide (CO-OPS tide predictions → noaa_marine_get_tide_predictions), current (CO-OPS tidal-current predictions → noaa_marine_get_currents), water_level (CO-OPS observed water levels → noaa_marine_get_water_level, and their verified monthly means → noaa_marine_get_monthly_means), met (NDBC meteorological → noaa_marine_get_conditions; mostly shore or fixed stations without wave sensors), current_profile (NDBC observed ocean-current depth profile → noaa_marine_get_current_profile; note this is a different data product and source than CO-OPS `current`), water_quality (NDBC sub-surface water-column sensors → noaa_marine_get_ocean_observations). NDBC capability flags identify candidate stations, and the corresponding feed can be unavailable. The seventh, buoy, is a physical-platform filter (NDBC platform class equals buoy), not a data capability — use types=["buoy"] when looking for wave height and period and choose a row whose capabilities include met (types=["buoy"] includes non-met buoys, and some buoys report no waves).',
          ),
      )
      .optional()
      .describe(
        'Filter by data capability or NDBC platform class. Values OR together: every returned station matches at least one requested value — a capability value against its capabilities list, or buoy against its platform class. For wave height and period, pass types=["buoy"] alone (not ["buoy", "met"], which re-includes shore met stations without wave sensors) and pick a row whose capabilities include met; some buoys still report no waves. Omit to return all stations.',
      ),
    limit: limitSchema('noaa_marine_find_stations', 'Stations to return on this page.'),
    offset: offsetSchema(
      'Index of the first match to return, for reading a result larger than one page. 0 (default) starts at the first match; pass the next_offset from a previous call to continue. An offset past the last match returns an empty page rather than an error.',
    ),
  }),

  output: z.object({
    stations: z
      .array(
        z
          .object({
            station_id: z.string().describe('Station identifier — use this ID with data tools.'),
            name: z.string().describe('Station name.'),
            source: z
              .enum(['coops', 'ndbc'])
              .describe('Data source: coops (CO-OPS) or ndbc (NDBC buoy).'),
            type: z
              .string()
              .optional()
              .describe(
                'The data capability this row leads with — always one of the values in capabilities. When a types filter of capability values is set this is the first requested capability the station has, so it never contradicts the filter; otherwise it is the first capability. Omitted when the station has no data capability (e.g. a bare buoy/fixed platform matched only by a platform filter) — read platform for its identity. This is a data-product axis, never the physical platform class.',
              ),
            platform: z
              .string()
              .optional()
              .describe(
                'NDBC physical platform class: buoy, fixed, oilrig, dart, tao, usv, or other. A different axis than type/capabilities (which describe data products). Omitted for CO-OPS stations — CO-OPS publishes no platform taxonomy.',
              ),
            latitude: z.number().describe('Station latitude in decimal degrees.'),
            longitude: z.number().describe('Station longitude in decimal degrees.'),
            distance_km: z
              .number()
              .optional()
              .describe(
                'Distance in km from the search center (only present when lat/lon search was used).',
              ),
            state: z
              .string()
              .optional()
              .describe(
                "US state or territory code (CO-OPS stations only): the station's own catalog code, or — when its catalog rows carry none, as with every current station — the state of the nearest state-bearing CO-OPS tide or water-level station within 25 km, marked by state_derived. A derived state can be wrong on waters shared across a state or national border. When neither applies, the station's own non-code catalog value (e.g. FM) is shown as published and unmarked — no state filter returns such a station, since the filter takes codes only. Omitted when the station publishes nothing at all and no state-bearing station is that close.",
              ),
            state_derived: z
              .boolean()
              .optional()
              .describe(
                "True when state was derived from the nearest state-bearing CO-OPS tide or water-level station within 25 km, because the station's own catalog rows carry no state code. Omitted when state is the station's own.",
              ),
            capabilities: z
              .array(z.string().describe('Capability identifier, e.g. "tide", "water_level".'))
              .describe(
                'Data products available at this station: any of tide, current, water_level (CO-OPS) or met, current_profile, water_quality (NDBC). Empty when the station reports no data capability — platform still identifies it.',
              ),
            prediction_class: z
              .string()
              .optional()
              .describe(
                'CO-OPS TIDE-prediction class: reference (predicted from the station\'s own harmonic analysis, serving hilo, hourly and 6-minute predictions) or subordinate (high and low events derived as offsets from a reference station, hilo only — noaa_marine_get_tide_predictions rejects interval="hourly" and interval="6min" for it). A third axis beside type/capabilities (data products) and platform (NDBC physical class). Omitted for a station with no tide-prediction row; a current station carries its class per bin in bins[], where subordinate means something different. An unrecognized catalog code is passed through verbatim.',
              ),
            reference_id: z
              .string()
              .optional()
              .describe(
                'CO-OPS reference ID for a subordinate tide station. If it equals station_id, the catalog names no separate reference. For an hourly or 6-minute curve, choose a station with prediction_class="reference". Omitted for reference stations and stations without a tide-prediction row.',
              ),
            bins: z
              .array(CurrentBinSchema)
              .optional()
              .describe(
                'Depth bins this current station publishes predictions for, in the order CO-OPS publishes them. Each bin has its own depth and prediction class, and its bin number is what noaa_marine_get_currents takes as bin for series="predicted" (observed current meters can use different bins and defaults). Omitted for stations with no current-prediction rows, including meter-only stations.',
              ),
            observed_currents: z
              .boolean()
              .optional()
              .describe(
                'True when CO-OPS lists this station as an active observed current meter (PORTS). Call noaa_marine_get_currents with series="observed" to read measured current speed and direction. Historical Survey meters absent from the active list may still serve observed currents when called with an explicit bin. Omitted otherwise.',
              ),
          })
          .describe('A single station matching the search criteria.'),
      )
      .describe(
        'The page of matching stations starting at offset, sorted by distance (if lat/lon provided) or by exact ID match, literal query match, word match, then name, with ties ordered by source and then station ID so every call orders the matches the same way. Empty when nothing matched or offset is past the last match.',
      ),
    total_found: z
      .number()
      .describe(
        'Total stations matching the filters, across every page. Zero when nothing matched.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe(
        'True when matches remain past this page; next_offset reaches them. Absent on the last page.',
      ),
    next_offset: z
      .number()
      .optional()
      .describe(
        'Offset to pass as offset for the next page. Present only while matches remain past this page.',
      ),
  }),

  enrichment: {
    applied_search: AppliedSearchSchema.optional().describe(
      'The narrowing dimensions this search applied, echoed when nothing matched so the caller can see which filter emptied the result.',
    ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance about the result set: why a search matched nothing, which catalog did not answer, that limit was clamped to its cap, or which matches this page carries and the offset that reaches the rest.',
      ),
    sources: SourceReportSchema.optional().describe(
      'Which station catalogs were attempted, answered, and failed. Present only when a catalog fetch rejected, so a partial result set is never read as a complete one.',
    ),
  },

  enrichmentTrailer: {
    notice: { render: (value: string) => `> ${escapeMarkdownInline(value)}` },
    applied_search: {
      render: (v: AppliedSearch) => {
        const parts = [
          `source=${v.source}`,
          `catalogs read: ${v.catalogs_read.join(', ') || 'none'}`,
        ];
        if (v.state) parts.push(`state=${v.state}`);
        if (v.types) parts.push(`types=[${v.types.join(', ')}]`);
        if (v.query) parts.push(`query="${escapeMarkdownInline(v.query)}"`);
        if (v.center && v.radius_km !== undefined) {
          parts.push(`within ${v.radius_km} km of ${v.center.latitude}, ${v.center.longitude}`);
        }
        return `**Applied search:** ${parts.join(' · ')}`;
      },
    },
    sources: {
      render: (v: SourceReport) =>
        `**Sources:** attempted ${v.attempted.join(', ')} · answered ${v.answered.join(', ') || 'none'} · failed ${v.failed.join(', ') || 'none'}`,
    },
  },

  errors: [
    {
      reason: 'incomplete_coordinates',
      code: JsonRpcErrorCode.InvalidParams,
      when: 'Only one of latitude/longitude was supplied — proximity search needs the pair.',
      recovery:
        'Supply both latitude and longitude to search by proximity, or drop both and search by query or state instead.',
    },
    {
      reason: 'sources_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Every station catalog this search needed failed to load, so no station list could be searched.',
      recovery:
        'Retry the search in a few moments — a catalog is cached for six hours once a fetch succeeds.',
    },
  ],

  async handler(input, ctx) {
    const coopsSvc = getCoopsService();
    const ndbcSvc = getNdbcService();

    interface StationResult {
      bins?: CurrentBin[];
      capabilities: string[];
      distance_km?: number;
      latitude: number;
      longitude: number;
      name: string;
      observed_currents?: boolean;
      platform?: string;
      prediction_class?: string;
      reference_id?: string;
      source: 'coops' | 'ndbc';
      state?: string;
      state_derived?: boolean;
      station_id: string;
      type?: string;
    }

    // A lone latitude or longitude cannot anchor a proximity search. Reject the pair
    // outright rather than silently dropping the distance filter and returning the
    // global list sorted by name, which reads as a successful location search.
    const { latitude: lat, longitude: lon } = input;
    if ((lat === undefined) !== (lon === undefined)) {
      const missing = lat === undefined ? 'latitude' : 'longitude';
      throw ctx.fail(
        'incomplete_coordinates',
        `Proximity search needs both latitude and longitude — ${missing} is missing.`,
      );
    }
    const center = lat !== undefined && lon !== undefined ? { lat, lon } : undefined;

    // Blank/whitespace-only queries carry no search intent — treat them as omitted
    // rather than substring-matching station names that contain runs of spaces.
    const query = input.query?.trim().toLowerCase() || undefined;
    const foldedQueryWords = query ? foldSearchWords(query) : [];

    // An empty types array means the same thing as no types array.
    const typeFilter = input.types?.length ? input.types : undefined;

    /**
     * True when the station carries at least one of the requested filter values among its
     * match tokens. Callers pass a station's data capabilities plus (for NDBC) its platform
     * class, so a `buoy` platform filter matches a bare platform and a `met` filter matches a
     * capability — both flow through one predicate.
     */
    const matchesTypeFilter = (tokens: string[]): boolean =>
      !typeFilter || typeFilter.some((t) => tokens.includes(t));

    /**
     * Two-rule query predicate shared across both sources:
     * 1. Trimmed, lowercased query is a literal substring of raw lowercased name or ID.
     * 2. Folded query has ≥1 word and every word starts a folded name word, starts the
     *    lowercased ID, or equals the row's lowercased 2-letter resolved state code (exact
     *    2-letter equality, never prefix).
     * Punctuation-only queries fold to `[]` and skip rule 2.
     */
    const matchQuery = (
      name: string,
      id: string,
      resolvedState?: string,
    ): 'literal' | 'none' | 'word' => {
      if (!query) return 'literal';
      const lowerId = id.toLowerCase();
      if (name.toLowerCase().includes(query) || lowerId.includes(query)) return 'literal';
      if (foldedQueryWords.length === 0) return 'none';
      const nameWords = foldSearchWords(name);
      const lowerState = resolvedState?.toLowerCase();
      const stateCode = lowerState && TWO_LETTER_STATE.test(lowerState) ? lowerState : undefined;
      const allMatched = foldedQueryWords.every(
        (word) =>
          nameWords.some((nw) => nw.startsWith(word)) ||
          lowerId.startsWith(word) ||
          (stateCode !== undefined && word === stateCode),
      );
      return allMatched ? 'word' : 'none';
    };

    /**
     * The data capability a row leads with — always drawn from `capabilities`, never the
     * platform class. Under a capability filter this is the first requested capability the
     * station has, so `type` never contradicts it; a platform-only filter (`buoy`) matches
     * nothing in capabilities, so `type` falls to the first capability, or undefined when the
     * station has none (its platform then carries its identity).
     */
    const primaryTypeFor = (capabilities: string[]): string | undefined =>
      typeFilter?.find((t) => capabilities.includes(t)) ?? capabilities[0];

    const results: StationResult[] = [];
    /** Query matches in the catalogs that answered, before row-level filters. */
    const queryMatches = new Set<string>();
    /** `source:id` of every row whose station ID equals the query exactly — these lead the list. */
    const exactIdMatches = new Set<string>();
    /** `source:id` of rows matched by literal substring (rule 1) — ranked ahead of word-only matches. */
    const literalMatches = new Set<string>();

    // Fetch CO-OPS and NDBC lists in parallel.
    // `type=currents` settles independently of the core CO-OPS catalogs so an observed-meter
    // catalog failure discloses partial coverage without dropping tide/water-level/prediction discovery.
    // `state` is a CO-OPS-only filter — NDBC buoys carry no state, so a state-scoped
    // search must exclude them (otherwise state-less global buoys flood the results).
    const includeCoops = input.source === 'all' || input.source === 'coops';
    const includeNdbc = (input.source === 'all' || input.source === 'ndbc') && !input.state;

    const [coopsCoreResult, coopsCurrentsResult, ndbcResult] = await Promise.allSettled([
      includeCoops
        ? Promise.all([
            coopsSvc.getStations('tidepredictions', ctx),
            coopsSvc.getStations('currentpredictions', ctx),
            coopsSvc.getStations('waterlevels', ctx),
          ])
        : Promise.resolve(null),
      includeCoops ? coopsSvc.getStations('currents', ctx) : Promise.resolve(null),
      includeNdbc ? ndbcSvc.getActiveStations(ctx) : Promise.resolve(null),
    ]);

    // A rejected leg is a source the caller never got to search. Record it rather than
    // letting the surviving source's rows read as the whole catalog.
    const attempted: string[] = [];
    const failed: string[] = [];
    const coopsCoreValue = coopsCoreResult.status === 'fulfilled' ? coopsCoreResult.value : null;
    const observedCurrentStations =
      coopsCurrentsResult.status === 'fulfilled' && coopsCurrentsResult.value !== null
        ? coopsCurrentsResult.value
        : undefined;
    const coopsCoreOk = coopsCoreValue !== null;
    const coopsCurrentsOk = observedCurrentStations !== undefined;
    const coopsCoreFailed = includeCoops && coopsCoreResult.status === 'rejected';
    const coopsCurrentsFailed = includeCoops && coopsCurrentsResult.status === 'rejected';
    if (includeCoops) {
      attempted.push('coops');
      if (coopsCoreFailed && coopsCurrentsFailed) failed.push('coops');
    }
    if (includeNdbc) {
      attempted.push('ndbc');
      if (ndbcResult.status === 'rejected') failed.push('ndbc');
    }
    const answered = attempted.filter((s) => !failed.includes(s));

    // Every catalog the search needed is down. Zero rows here is an upstream failure, not an
    // empty search, so it must not be reported as one.
    if (attempted.length > 0 && answered.length === 0) {
      // A throttled CO-OPS leg clears on its own after a couple of minutes, and retrying
      // "in a few moments" only re-sends into the block — so the hint names the wait instead.
      const coopsThrottled =
        (coopsCoreResult.status === 'rejected' && isCoopsThrottled(coopsCoreResult.reason)) ||
        (coopsCurrentsResult.status === 'rejected' && isCoopsThrottled(coopsCurrentsResult.reason));
      throw ctx.fail(
        'sources_unavailable',
        `The ${failed.join(' and ')} station ${failed.length > 1 ? 'catalogs' : 'catalog'} could not be read, so no station list was searched.`,
        {
          ...(coopsThrottled
            ? {
                recovery: {
                  hint: 'CO-OPS is temporarily refusing requests from this server after a burst of calls. Wait a couple of minutes before searching again, and space successive calls rather than sending them back to back.',
                },
              }
            : {}),
          failed_sources: failed,
        },
      );
    }

    // Process CO-OPS stations
    if (coopsCoreValue !== null || observedCurrentStations !== undefined) {
      const emptyStations: readonly CoopsStation[] = [];
      const [tideStations, currentStations, waterLevelStations] = coopsCoreValue ?? [
        emptyStations,
        emptyStations,
        emptyStations,
      ];
      const states = coopsSvc.stationStates({
        tide: tideStations,
        current: currentStations,
        waterLevel: waterLevelStations,
        ...(observedCurrentStations !== undefined ? { currents: observedCurrentStations } : {}),
      });

      // Build unique station map — a station can appear in multiple lists, and each list
      // it appears in IS one of its capabilities, so membership needs no separate index.
      const allCoops = new Map<
        string,
        CoopsStation & { capabilities: string[]; observedCurrents?: boolean }
      >();
      const canonicalKeyByUpper = new Map<string, string>();
      const addCapability = (stations: readonly CoopsStation[], capability: string) => {
        for (const s of stations) {
          const upper = s.id.toUpperCase();
          const key = canonicalKeyByUpper.get(upper) ?? s.id;
          const entry = allCoops.get(key) ?? { ...s, capabilities: [] };
          if (!entry.capabilities.includes(capability)) entry.capabilities.push(capability);
          allCoops.set(key, entry);
          canonicalKeyByUpper.set(upper, key);
        }
      };
      addCapability(tideStations, 'tide');
      addCapability(currentStations, 'current');
      addCapability(waterLevelStations, 'water_level');

      // Merge active observed current meters without overwriting currentpredictions names on
      // overlap and without inventing a 'current' prediction capability for meter-only stations.
      if (observedCurrentStations) {
        for (const s of observedCurrentStations) {
          const upper = s.id.toUpperCase();
          const existingKey = canonicalKeyByUpper.get(upper);
          const existing = existingKey !== undefined ? allCoops.get(existingKey) : undefined;
          if (existing) {
            existing.observedCurrents = true;
          } else {
            allCoops.set(s.id, { ...s, capabilities: [], observedCurrents: true });
            canonicalKeyByUpper.set(upper, s.id);
          }
        }
      }

      // The prediction class sits on a different axis in each catalog, so each is read from
      // its own rows rather than from whichever row landed in the merged map first.
      const tideRowById = new Map(tideStations.map((s) => [s.id, s]));

      // `currentpredictions` publishes one row per depth bin, so a multi-bin station appears
      // several times. Collect the bins onto one row, each keeping its own depth and class —
      // stations that mix classes across their bins have no single station-level class.
      const binsById = new Map<string, CurrentBin[]>();
      for (const s of currentStations) {
        if (s.currbin === undefined) continue;
        const bin: CurrentBin = { bin: s.currbin, depth: s.depth ?? null };
        if (s.depthType) bin.depth_type = s.depthType;
        const binClass = currentPredictionClass(s.type);
        if (binClass) bin.prediction_class = binClass;
        const bins = binsById.get(s.id);
        if (bins) bins.push(bin);
        else binsById.set(s.id, [bin]);
      }

      for (const s of allCoops.values()) {
        // Resolve state before query matching so rule 2 sees derived states and queryMatches
        // counts word+state matches excluded by other filters (#59, #73).
        const resolved = states.get(s.id);
        const queryMatch = matchQuery(s.name, s.id, resolved?.state);
        if (queryMatch === 'none') continue;
        if (query) queryMatches.add(`coops:${s.id}`);
        if (!matchesTypeFilter(s.capabilities)) continue;
        if (input.state && resolved?.state !== input.state) continue;

        const entry: StationResult = {
          station_id: s.id,
          name: s.name,
          source: 'coops',
          latitude: s.lat,
          longitude: s.lng,
          capabilities: s.capabilities,
        };
        const coopsType = primaryTypeFor(s.capabilities);
        if (coopsType) entry.type = coopsType;
        if (resolved) {
          entry.state = resolved.state;
          if (resolved.derived) entry.state_derived = true;
        }

        const tideRow = tideRowById.get(s.id);
        const predictionClass = tidePredictionClass(tideRow?.type);
        if (predictionClass) entry.prediction_class = predictionClass;
        // A reference station's row carries `reference_id` as an empty string.
        if (tideRow?.reference_id) entry.reference_id = tideRow.reference_id;
        const bins = binsById.get(s.id);
        if (bins && bins.length > 0) entry.bins = bins;
        if (s.observedCurrents) entry.observed_currents = true;

        if (center) {
          const dist = haversineKm(center.lat, center.lon, s.lat, s.lng);
          if (dist > input.radius_km) continue;
          entry.distance_km = Math.round(dist * 10) / 10;
        }

        if (query && s.id.toLowerCase() === query) exactIdMatches.add(`coops:${s.id}`);
        if (query && queryMatch === 'literal') literalMatches.add(`coops:${s.id}`);
        results.push(entry);
      }
    }

    // Process NDBC stations
    if (ndbcResult.status === 'fulfilled' && ndbcResult.value) {
      for (const s of ndbcResult.value) {
        const queryMatch = matchQuery(s.name, s.id);
        if (queryMatch === 'none') continue;
        if (query) queryMatches.add(`ndbc:${s.id}`);
        // Data capabilities come only from the NDBC catalog flags — never the platform class.
        // `current_profile` is NDBC observed ocean currents (the .adcp profile
        // noaa_marine_get_current_profile reads), named apart from CO-OPS `current` (tidal-current
        // predictions) so both stay filterable without a one-letter collision. `water_quality` is
        // the sub-surface water-column flag noaa_marine_get_ocean_observations reads. When every
        // flag is off the list stays empty — a bare platform is not a fabricated "buoy" capability (#13).
        const capabilities: string[] = [];
        if (s.hasMet) capabilities.push('met');
        if (s.hasCurrents) capabilities.push('current_profile');
        if (s.hasWaterQuality) capabilities.push('water_quality');

        // Platform class (buoy/fixed/oilrig/dart/tao/usv/other) is a separate axis. Fold it into
        // the tokens the filter matches so a `buoy` platform filter reaches bare platforms; only
        // platform values present in the `types` enum (currently just `buoy`) are ever requestable.
        const platform = s.type;
        const matchTokens = platform ? [...capabilities, platform] : capabilities;

        if (!matchesTypeFilter(matchTokens)) continue;

        const entry: StationResult = {
          station_id: s.id,
          name: s.name,
          source: 'ndbc',
          latitude: s.lat,
          longitude: s.lon,
          capabilities,
        };
        const ndbcType = primaryTypeFor(capabilities);
        if (ndbcType) entry.type = ndbcType;
        if (platform) entry.platform = platform;

        if (center) {
          const dist = haversineKm(center.lat, center.lon, s.lat, s.lon);
          if (dist > input.radius_km) continue;
          entry.distance_km = Math.round(dist * 10) / 10;
        }

        if (query && s.id.toLowerCase() === query) exactIdMatches.add(`ndbc:${s.id}`);
        if (query && queryMatch === 'literal') literalMatches.add(`ndbc:${s.id}`);
        results.push(entry);
      }
    }

    // Sort: by distance if lat/lon provided, otherwise exact ID matches first, then literal
    // query matches ahead of word-only matches, then by name.
    // NDBC mirrors CO-OPS gauges under names that start with the CO-OPS number, so a plain
    // name sort puts the mirror ahead of the station that actually carries the queried ID.
    // Source then station ID — unique together — make the order total, so it never depends on
    // catalog row order and offset pages partition the matches even across a catalog refresh.
    // Distance is compared unrounded: nearby stations often share a 0.1 km `distance_km`.
    const idRank = (r: StationResult) =>
      exactIdMatches.has(`${r.source}:${r.station_id}`) ? 0 : 1;
    const literalRank = (r: StationResult) =>
      !query || literalMatches.has(`${r.source}:${r.station_id}`) ? 0 : 1;
    const codeUnitOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const byIdentity = (a: StationResult, b: StationResult) =>
      codeUnitOrder(a.source, b.source) || codeUnitOrder(a.station_id, b.station_id);
    if (center) {
      const km = (r: StationResult) => haversineKm(center.lat, center.lon, r.latitude, r.longitude);
      results.sort((a, b) => km(a) - km(b) || byIdentity(a, b));
    } else {
      results.sort(
        (a, b) =>
          idRank(a) - idRank(b) ||
          literalRank(a) - literalRank(b) ||
          a.name.localeCompare(b.name) ||
          byIdentity(a, b),
      );
    }

    const total_found = results.length;
    const limit = clampLimit('noaa_marine_find_stations', input.limit, ctx);
    const stations = results.slice(input.offset, input.offset + limit.applied);
    const pageEnd = input.offset + stations.length;
    const next_offset = pageEnd < total_found ? pageEnd : undefined;

    // One notice reaches the caller, so every source of guidance composes into it —
    // ctx.enrich.notice() writes `notice` last-wins and would otherwise erase the rest.
    const notices: string[] = [];
    if (limit.notice) notices.push(limit.notice);

    // The page is on output as `next_offset` and `truncated`, beside `stations.length` and
    // `total_found`; the notice carries the guidance for reaching the rest.
    if (next_offset !== undefined) {
      const span =
        stations.length === 1
          ? `match ${input.offset + 1}`
          : `matches ${input.offset + 1}–${pageEnd}`;
      notices.push(
        `Showing ${span} of ${total_found} — call again with offset=${next_offset} for the next page, or narrow the filters.`,
      );
    } else if (total_found > 0 && stations.length === 0) {
      notices.push(
        `Offset ${input.offset} is past the last of ${total_found} matches, so this page is empty. Request a lower offset to read the matches.`,
      );
    }

    if (failed.length > 0) {
      const report: SourceReport = { answered, attempted, failed };
      ctx.enrich({ sources: report });
      notices.push(
        `The ${failed.join(' and ')} ${failed.length > 1 ? 'catalogs' : 'catalog'} could not be read, so these results cover ${answered.join(' and ')} only — a station carried only by ${failed.join(' or ')} is missing from them.`,
      );
    }

    if (coopsCoreOk && coopsCurrentsFailed) {
      const throttled = isCoopsThrottled(coopsCurrentsResult.reason);
      notices.push(
        throttled
          ? 'The CO-OPS observed current-meter catalog could not be read because CO-OPS is temporarily refusing requests from this server after a burst of calls; meter-only stations and observed_currents flags are omitted from these results.'
          : 'The CO-OPS observed current-meter catalog could not be read, so meter-only stations and observed_currents flags are omitted from these results.',
      );
    } else if (coopsCoreFailed && coopsCurrentsOk) {
      const throttled = isCoopsThrottled(coopsCoreResult.reason);
      notices.push(
        throttled
          ? 'The CO-OPS tide, current-prediction, and water-level catalogs could not be read because CO-OPS is temporarily refusing requests from this server after a burst of calls; CO-OPS results cover active observed current meters only, without derived states.'
          : 'The CO-OPS tide, current-prediction, and water-level catalogs could not be read, so CO-OPS results cover active observed current meters only, without derived states.',
      );
    }

    if (total_found === 0) {
      const applied: AppliedSearch = {
        catalogs_read: answered,
        source: input.source,
        ...(center ? { center: { latitude: center.lat, longitude: center.lon } } : {}),
        ...(center ? { radius_km: input.radius_km } : {}),
        ...(query ? { query } : {}),
        ...(input.state ? { state: input.state } : {}),
        ...(typeFilter
          ? {
              types: [...typeFilter],
              types_by_source: {
                coops: typeFilter.filter((t) => COOPS_FILTER_VALUES.includes(t)),
                ndbc: typeFilter.filter((t) => NDBC_FILTER_VALUES.includes(t)),
              },
            }
          : {}),
      };
      ctx.enrich({ applied_search: applied });
      notices.push(describeEmptySearch(applied, queryMatches.size));
    }

    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    ctx.log.info('Station search complete', {
      total_found,
      offset: input.offset,
      returned: stations.length,
      source: input.source,
      failed_sources: failed,
    });

    return {
      stations,
      total_found,
      ...(next_offset !== undefined ? { truncated: true, next_offset } : {}),
    };
  },

  format: (result) => {
    // The page's first index is implied: next_offset sits one past a page that leaves matches
    // behind, and a page reaching the end stops at total_found.
    const shown = result.stations.length;
    const start = (result.next_offset ?? result.total_found) - shown;
    const range = `${start + 1}–${start + shown}`;
    const showing =
      result.next_offset !== undefined
        ? `showing ${range} — truncated, more at offset=${result.next_offset}`
        : shown > 0 && start > 0
          ? `showing ${range}, the last page`
          : `showing ${shown}`;
    const lines: string[] = [`**${result.total_found} station(s) found** (${showing})\n`];
    for (const s of result.stations) {
      const dist = s.distance_km !== undefined ? ` · ${s.distance_km} km` : '';
      const state = s.state
        ? ` · ${s.state}${s.state_derived ? ' (derived from the nearest state-bearing station)' : ''}`
        : '';
      const typeStr = s.type ? ` · **Type:** ${s.type}` : '';
      const platformStr = s.platform ? ` · **Platform:** ${escapeMarkdownInline(s.platform)}` : '';
      const classStr = s.prediction_class
        ? ` · **Prediction class:** ${escapeMarkdownInline(s.prediction_class)}`
        : '';
      lines.push(
        `### ${escapeMarkdownInline(s.name)} (${escapeMarkdownInline(s.station_id)})`,
        `**Source:** ${s.source.toUpperCase()}${typeStr}${platformStr}${classStr}${dist}${state}`,
        `**Coordinates:** ${s.latitude}, ${s.longitude}`,
        `**Capabilities:** ${s.capabilities.length > 0 ? s.capabilities.join(', ') : 'none reported'}`,
      );
      if (s.observed_currents) {
        lines.push('**Observed currents:** yes (active CO-OPS current meter)');
      }
      if (s.bins && s.bins.length > 0) {
        const bins = s.bins.map((b) => {
          const depth = b.depth !== null ? `${b.depth} ft` : 'depth not published';
          const depthType = b.depth_type ? `, ${escapeMarkdownInline(b.depth_type)}` : '';
          const binClass = b.prediction_class
            ? `, ${escapeMarkdownInline(b.prediction_class)}`
            : '';
          return `${b.bin} (${depth}${depthType}${binClass})`;
        });
        lines.push(`**Current bins:** ${bins.join(' · ')}`);
      }
      if (s.reference_id) {
        lines.push(`**Reference station:** ${escapeMarkdownInline(s.reference_id)}`);
      }
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
