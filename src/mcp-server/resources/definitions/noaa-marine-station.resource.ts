/**
 * @fileoverview noaa-marine://station/{station_id} resource — metadata for a CO-OPS or NDBC station.
 * @module mcp-server/resources/definitions/noaa-marine-station.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getCoopsService, isCoopsThrottled } from '@/services/coops/coops-service.js';
import { currentPredictionClass, tidePredictionClass } from '@/services/coops/prediction-class.js';
import { getNdbcService } from '@/services/ndbc/ndbc-service.js';

export const noaaMarineStationResource = resource('noaa-marine://station/{station_id}', {
  name: 'noaa_marine_station',
  description: `Metadata for a CO-OPS or NDBC station by ID: name, coordinates, source, data capabilities, the CO-OPS prediction class, active CO-OPS observed current-meter flag (observed_currents), and — for NDBC — the physical platform class. The type field is the primary data capability, meaning the same thing here as in noaa_marine_find_stations, and is omitted when the station reports no data capability (including meter-only CO-OPS current stations, which carry observed_currents: true and empty capabilities); platform is the NDBC platform class (buoy, fixed, oilrig, dart, tao, usv, other), a separate axis that CO-OPS stations do not carry. prediction_class is a third axis, again identical to the field of that name on noaa_marine_find_stations: a tide station is reference (serving hilo, hourly and 6-minute predictions) or subordinate (hilo only). A subordinate row can carry a catalog reference_id. If it matches the station itself, no separate reference is listed. A current station carries its class per depth bin in bins[], whose bin numbers are what noaa_marine_get_currents takes as bin for series="predicted" (observed current meters can use different bins and defaults). state is a CO-OPS station's US state or territory code, resolved as on noaa_marine_find_stations: its own catalog code, or — when its catalog rows carry none, as with every current station — the state of the nearest state-bearing tide or water-level station within 25 km, marked state_derived: true and possibly wrong on waters shared across a state or national border; failing both, the station's own non-code catalog value (e.g. FM) as published, and otherwise omitted. CO-OPS station IDs are numeric or alphanumeric for tide stations, numeric for water-level stations and alphanumeric for current stations, while NDBC station IDs are mostly 5-character alphanumeric codes, with some 7-digit numbers — use noaa_marine_find_stations to discover them. A station ID that neither catalog carries is a station_not_found error, distinct from source_unavailable, which says a catalog could not be read and so was never searched.`,
  mimeType: 'application/json',
  cacheHint: { ttlMs: 21_600_000, cacheScope: 'public' },
  params: z.object({
    station_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,20}$/)
      .describe(
        'Station identifier. CO-OPS: numeric (e.g. 9447130) or alphanumeric (e.g. ACT4176). NDBC: e.g. 46041.',
      ),
  }),

  errors: [
    {
      reason: 'station_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Both catalogs were read and neither carries this station ID.',
      recovery:
        'Use noaa_marine_find_stations to look the ID up — query matches station names and IDs on both sources.',
    },
    {
      reason: 'source_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'A station catalog could not be read, and no catalog that was read carries this ID.',
      recovery:
        'Retry in a few moments — the station catalogs are cached for six hours once a fetch succeeds.',
    },
  ],

  async handler(params, ctx) {
    const coopsSvc = getCoopsService();
    const ndbcSvc = getNdbcService();
    const id = params.station_id.toUpperCase();

    // Search CO-OPS lists (with `currents` settled independently) and NDBC in parallel
    const [coopsCoreResult, coopsCurrentsResult, ndbcResult] = await Promise.allSettled([
      Promise.all([
        coopsSvc.getStations('tidepredictions', ctx),
        coopsSvc.getStations('currentpredictions', ctx),
        coopsSvc.getStations('waterlevels', ctx),
      ]),
      coopsSvc.getStations('currents', ctx),
      ndbcSvc.getActiveStations(ctx),
    ]);

    // Check CO-OPS — require the core catalogs because capabilities, bins, prediction class,
    // and derived states all depend on them; resolving from `type=currents` alone would return
    // truncated metadata with no notice channel.
    if (coopsCoreResult.status === 'fulfilled') {
      const [tide, current, waterLevel] = coopsCoreResult.value;
      const currents =
        coopsCurrentsResult.status === 'fulfilled' ? coopsCurrentsResult.value : undefined;
      // Each list is read on its own, because a field's meaning depends on which catalog
      // published it: the prediction class of a tide row is not the class of a current bin.
      // `currentpredictions` carries one row per depth bin, so that one is a filter.
      const tideRow = tide.find((s) => s.id.toUpperCase() === id);
      const currentRows = current.filter((s) => s.id.toUpperCase() === id);
      const waterLevelRow = waterLevel.find((s) => s.id.toUpperCase() === id);
      const observedCurrentRow = currents?.find((s) => s.id.toUpperCase() === id);
      // Preserve currentpredictions name on overlap; fall back to observedCurrentRow for meter-only stations.
      const match = tideRow ?? currentRows[0] ?? waterLevelRow ?? observedCurrentRow;

      if (match) {
        const caps: string[] = [];
        if (tideRow) caps.push('tide');
        if (currentRows.length > 0) caps.push('current');
        if (waterLevelRow) caps.push('water_level');

        const result: Record<string, unknown> = {
          station_id: match.id,
          name: match.name,
          source: 'coops',
          latitude: match.lat,
          longitude: match.lng,
          capabilities: caps,
        };
        // `type` is the primary data capability — the same axis find_stations reports. Meter-only
        // stations carry empty capabilities and omit `type`. The CO-OPS catalog prediction class
        // is a third axis and reports under its own name, identically on both surfaces (#14).
        if (caps[0]) result.type = caps[0];
        if (observedCurrentRow) result.observed_currents = true;
        // The same resolved state noaa_marine_find_stations reports and filters on.
        const resolved = coopsSvc
          .stationStates({
            tide,
            current,
            waterLevel,
            ...(currents !== undefined ? { currents } : {}),
          })
          .get(match.id);
        if (resolved) {
          result.state = resolved.state;
          if (resolved.derived) result.state_derived = true;
        }
        const predictionClass = tidePredictionClass(tideRow?.type);
        if (predictionClass) result.prediction_class = predictionClass;
        // A reference station's row carries `reference_id` as an empty string.
        if (tideRow?.reference_id) result.reference_id = tideRow.reference_id;
        const bins = currentRows
          .filter((s) => s.currbin !== undefined)
          .map((s) => {
            const bin: Record<string, unknown> = { bin: s.currbin, depth: s.depth ?? null };
            if (s.depthType) bin.depth_type = s.depthType;
            const binClass = currentPredictionClass(s.type);
            if (binClass) bin.prediction_class = binClass;
            return bin;
          });
        if (bins.length > 0) result.bins = bins;
        return result;
      }
    }

    // Check NDBC
    if (ndbcResult.status === 'fulfilled') {
      const match = ndbcResult.value.find((s) => s.id.toUpperCase() === id);
      if (match) {
        // Data capabilities from the catalog flags only — no fabricated "buoy" when all are off (#13).
        // `current_profile` (NDBC observed ocean currents) is named apart from CO-OPS `current`;
        // `water_quality` is the sub-surface water-column flag. Same derivation as find_stations,
        // so `type` means the same thing on both surfaces (#14).
        const caps: string[] = [];
        if (match.hasMet) caps.push('met');
        if (match.hasCurrents) caps.push('current_profile');
        if (match.hasWaterQuality) caps.push('water_quality');
        const result: Record<string, unknown> = {
          station_id: match.id,
          name: match.name,
          source: 'ndbc',
          latitude: match.lat,
          longitude: match.lon,
          capabilities: caps,
        };
        // `type` is the primary data capability (same axis as find_stations), omitted when the
        // station serves no data. `platform` is the NDBC physical class — a separate axis (#14).
        if (caps[0]) result.type = caps[0];
        if (match.type) result.platform = match.type;
        if (match.owner) result.owner = match.owner;
        return result;
      }
    }

    // No catalog that answered carries the ID. Whether that means "this station does not exist"
    // depends on whether every catalog was actually read — a rejected leg was never searched, so
    // reporting NotFound for it would assert something the handler never checked.
    const coopsCoreFailed = coopsCoreResult.status === 'rejected';
    const coopsCurrentsFailed = coopsCurrentsResult.status === 'rejected';
    const unread: string[] = [];
    const answered: string[] = [];
    if (coopsCoreFailed) {
      unread.push('coops');
    } else if (coopsCurrentsFailed) {
      unread.push('coops (currents)');
      answered.push('coops');
    } else {
      answered.push('coops');
    }
    (ndbcResult.status === 'rejected' ? unread : answered).push('ndbc');

    if (unread.length > 0) {
      const searched =
        answered.length > 0
          ? `it is not in the ${answered.join(' or ')} catalog`
          : 'no catalog could be searched';
      // A throttled CO-OPS catalog clears on its own after a couple of minutes, and retrying
      // "in a few moments" only re-sends into the block — so the hint names the wait instead.
      const coopsThrottled =
        (coopsCoreResult.status === 'rejected' && isCoopsThrottled(coopsCoreResult.reason)) ||
        (coopsCurrentsResult.status === 'rejected' && isCoopsThrottled(coopsCurrentsResult.reason));
      throw ctx.fail(
        'source_unavailable',
        `Station ${params.station_id} could not be resolved: the ${unread.join(' and ')} ${unread.length > 1 ? 'catalogs' : 'catalog'} could not be read, and ${searched}.`,
        {
          ...(coopsThrottled
            ? {
                recovery: {
                  hint: 'CO-OPS is temporarily refusing requests from this server after a burst of calls. Wait a couple of minutes before reading the station again, and space successive calls rather than sending them back to back.',
                },
              }
            : {}),
          station_id: params.station_id,
          unread_sources: unread,
        },
      );
    }

    throw ctx.fail(
      'station_not_found',
      `Station ${params.station_id} not found in CO-OPS or NDBC. Use noaa_marine_find_stations to discover valid IDs.`,
      { station_id: params.station_id },
    );
  },
});
