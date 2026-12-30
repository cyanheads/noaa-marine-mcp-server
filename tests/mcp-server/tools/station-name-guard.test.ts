/**
 * @fileoverview Tests for the place-name check on CO-OPS `station_id` inputs: the helper's value
 * table at its own seam, then one wiring case per side for each of the five CO-OPS-ID tools,
 * driven through the contract runner against the CO-OPS HTTP fake.
 * @module tests/mcp-server/tools/station-name-guard.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { noaaMarineGetCurrents } from '@/mcp-server/tools/definitions/noaa-marine-get-currents.tool.js';
import { noaaMarineGetFloodDays } from '@/mcp-server/tools/definitions/noaa-marine-get-flood-days.tool.js';
import { noaaMarineGetMonthlyMeans } from '@/mcp-server/tools/definitions/noaa-marine-get-monthly-means.tool.js';
import { noaaMarineGetTidePredictions } from '@/mcp-server/tools/definitions/noaa-marine-get-tide-predictions.tool.js';
import { noaaMarineGetWaterLevel } from '@/mcp-server/tools/definitions/noaa-marine-get-water-level.tool.js';
import { stationNameGuard } from '@/mcp-server/tools/station-name-guard.js';
import { initCoopsService } from '@/services/coops/coops-service.js';
import { callsTo, installCoopsFake } from '../../support/coops-http.js';

describe('stationNameGuard', () => {
  it('rejects a letters-only name, calling it a place name and routing it to the station search', () => {
    expect(stationNameGuard('Seattle', 'tide')).toEqual({
      message:
        '"Seattle" is a place name, not a CO-OPS station ID — every CO-OPS station ID contains a digit.',
      hint: 'Call noaa_marine_find_stations with query: "Seattle" and types: ["tide"], then call again with a station ID it returns. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and types: ["tide"].',
    });
  });

  it.each([
    ['Elliott-Bay', 'Elliott Bay'],
    ['Elliott_Bay', 'Elliott Bay'],
    ['Port--Townsend_', 'Port Townsend'],
    ['_Shilshole-_-Bay', 'Shilshole Bay'],
  ])('reads - and _ in %s as spaces in the hinted query', (stationId, query) => {
    const rejection = stationNameGuard(stationId, 'tide');
    expect(rejection?.message).toBe(
      `"${stationId}" is a place name, not a CO-OPS station ID — every CO-OPS station ID contains a digit.`,
    );
    expect(rejection?.hint).toContain(`query: "${query}" and types: ["tide"]`);
  });

  it.each(['current', 'water_level'] as const)(
    'names the caller-supplied types value %s in both hint searches',
    (kind) => {
      const hint = stationNameGuard('Seattle', kind)?.hint ?? '';
      expect(hint.split(`types: ["${kind}"]`)).toHaveLength(3);
    },
  );

  it('leaves the query out of the hint when the value holds only - and _', () => {
    expect(stationNameGuard('-_-', 'current')?.hint).toBe(
      'Call noaa_marine_find_stations with a place name as query, or with a latitude and longitude, and types: ["current"], then call again with a station ID it returns whose bins[] report a harmonic prediction_class.',
    );
    expect(stationNameGuard('-_-', 'tide')?.hint).toBe(
      'Call noaa_marine_find_stations with a place name as query, or with a latitude and longitude, and types: ["tide"], then call again with a station ID it returns.',
    );
    expect(stationNameGuard('Seattle', 'water_level')?.hint).toBe(
      'Call noaa_marine_find_stations with query: "Seattle" and types: ["water_level"], then call again with a station ID it returns. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and types: ["water_level"].',
    );
  });

  it('steers a current-station search past weak-and-variable stations, which publish no predictions', () => {
    // The only "Elliott Bay" current station, PCT1676, and the nearest to Shilshole, PCT1661, have
    // a single weak_and_variable bin, and CO-OPS answers both "not available".
    expect(stationNameGuard('Elliott-Bay', 'current')?.hint).toBe(
      'Call noaa_marine_find_stations with query: "Elliott Bay" and types: ["current"], then call again with a station ID it returns whose bins[] report a harmonic prediction_class. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and types: ["current"].',
    );
    expect(stationNameGuard('Elliott-Bay', 'tide')?.hint).not.toContain('prediction_class');
  });

  it('routes observed_current to source: "coops" omitting types and naming observed_currents: true and Survey bin', () => {
    expect(stationNameGuard('Miami', 'observed_current')).toEqual({
      message:
        '"Miami" is a place name, not a CO-OPS station ID — every CO-OPS station ID contains a digit.',
      hint: 'Call noaa_marine_find_stations with query: "Miami" and source: "coops" (omit types so meter-only stations stay visible), then call again with a station ID carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and source: "coops" (omitting types).',
    });
    expect(stationNameGuard('Elliott-Bay', 'observed_current')?.hint).toContain(
      'query: "Elliott Bay" and source: "coops"',
    );
    expect(stationNameGuard('-_-', 'observed_current')).toEqual({
      message:
        '"-_-" is a place name, not a CO-OPS station ID — every CO-OPS station ID contains a digit.',
      hint: 'Call noaa_marine_find_stations with a place name as query, or with a latitude and longitude, and source: "coops" (omit types so meter-only stations stay visible), then call again with a station ID carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.',
    });
    expect(stationNameGuard('cb0102', 'observed_current')).toBeUndefined();
    expect(stationNameGuard('PUG1701', 'observed_current')).toBeUndefined();
  });

  it.each(['9447130', 'ACT4176', 'PUG1515', 'XQZ1234', '9999990', 'a1'])(
    'passes %s, which carries a digit',
    (stationId) => {
      expect(stationNameGuard(stationId, 'tide')).toBeUndefined();
    },
  );
});

/** The five CO-OPS-ID tools, each with valid non-ID arguments and its station search type. */
const TOOLS = [
  {
    name: 'noaa_marine_get_tide_predictions',
    run: (station_id: string) =>
      runToolContract(noaaMarineGetTidePredictions, {
        station_id,
        begin_date: '2026-12-05',
        end_date: '2026-12-06',
      }),
    kind: 'tide',
    endpoint: 'data' as const,
  },
  {
    name: 'noaa_marine_get_water_level',
    run: (station_id: string) =>
      runToolContract(noaaMarineGetWaterLevel, {
        station_id,
        begin_date: '2026-11-05',
        end_date: '2026-11-06',
      }),
    kind: 'water_level',
    endpoint: 'data' as const,
  },
  {
    name: 'noaa_marine_get_monthly_means',
    run: (station_id: string) =>
      runToolContract(noaaMarineGetMonthlyMeans, {
        station_id,
        begin_date: '2025-01-01',
        end_date: '2025-03-31',
      }),
    kind: 'water_level',
    endpoint: 'data' as const,
  },
  {
    name: 'noaa_marine_get_flood_days',
    run: (station_id: string) =>
      runToolContract(noaaMarineGetFloodDays, {
        station_id,
        begin_year: 2022,
        end_year: 2022,
      }),
    kind: 'water_level',
    endpoint: 'htf_annual' as const,
  },
  {
    name: 'noaa_marine_get_currents',
    run: (station_id: string) =>
      runToolContract(noaaMarineGetCurrents, {
        station_id,
        begin_date: '2026-12-05',
        end_date: '2026-12-06',
      }),
    kind: 'current',
    endpoint: 'data' as const,
  },
] as const;

type ErrorEnvelope = {
  error: { code: number; data?: { reason?: string; recovery?: { hint?: string } } };
};

describe.each(TOOLS)('$name station_id place-name check', ({ run, kind, endpoint }) => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
  });

  it.each([
    ['Seattle', 'Seattle'],
    ['Elliott-Bay', 'Elliott Bay'],
  ])('rejects %s as station_name_given before any CO-OPS request', async (stationId, query) => {
    // Any request at all is refused with a status no code path retries, and `calls` records
    // every request, matched or not — so zero calls means nothing was fetched.
    const http = installCoopsFake(
      (endpoint, url) =>
        new Response(`Unexpected CO-OPS ${endpoint} request: ${url}`, { status: 418 }),
    );
    try {
      const result = await run(stationId);
      const { error } = result.structuredContent as ErrorEnvelope;
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      expect(http.calls).toHaveLength(0);
      expect(result.isError).toBe(true);
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(error.code).toBe(-32602);
      expect(error.data?.reason).toBe('station_name_given');
      expect(error.data?.recovery?.hint).toContain(
        `noaa_marine_find_stations with query: "${query}" and types: ["${kind}"]`,
      );
      expect(error.data?.recovery?.hint).toContain('latitude and longitude');
      expect(text).toContain(`"${stationId}" is a place name, not a CO-OPS station ID`);
      expect(text).toContain(`query: "${query}"`);
      expect(text).toContain('(reason station_name_given');
    } finally {
      http.restore();
    }
  });

  it('still sends a digit-bearing unknown ID to CO-OPS', async () => {
    const http = installCoopsFake((ep) => {
      if (ep === 'catalog') return Response.json({ stations: [] });
      if (ep === 'details') return Response.json({ error: 'not found' }, { status: 404 });
      if (ep === 'htf_annual') return Response.json({ count: 0, AnnualFloodCount: [] });
      return Response.json(
        {
          error: { message: 'The station is not a valid station or there is system error.' },
        },
        { status: 400 },
      );
    });
    try {
      const result = await run('XQZ1234');
      const { error } = result.structuredContent as ErrorEnvelope;

      expect(callsTo(http, endpoint).length).toBeGreaterThan(0);
      expect(callsTo(http, endpoint)[0]?.searchParams.get('station')).toBe('XQZ1234');
      expect(error.data?.reason).toBe('station_not_found');
    } finally {
      http.restore();
    }
  });
});

describe('noaa_marine_get_currents (series="observed") station_id place-name check (#82)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
  });

  it.each([
    ['Miami', 'Miami'],
    ['Elliott-Bay', 'Elliott Bay'],
  ])(
    'rejects %s with observed-mode recovery hint before any CO-OPS request',
    async (stationId, query) => {
      const http = installCoopsFake(
        (endpoint, url) =>
          new Response(`Unexpected CO-OPS ${endpoint} request: ${url}`, { status: 418 }),
      );
      try {
        const result = await runToolContract(noaaMarineGetCurrents, {
          station_id: stationId,
          begin_date: '2026-12-26',
          end_date: '2026-12-26',
          series: 'observed',
        });
        const { error } = result.structuredContent as ErrorEnvelope;
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
        const hint = error.data?.recovery?.hint ?? '';

        expect(http.calls).toHaveLength(0);
        expect(result.isError).toBe(true);
        expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(error.data?.reason).toBe('station_name_given');
        expect(hint).toContain(`query: "${query}"`);
        expect(hint).toContain('source: "coops"');
        expect(hint).toContain('observed_currents: true');
        expect(hint).toContain('PUG1701');
        expect(hint).toContain('bin');
        expect(hint).not.toContain('types: ["current"]');
        expect(hint).not.toContain('types=["current"]');
        expect(hint).not.toContain('prediction_class');
        expect(hint).not.toContain('ACT4176');
        expect(text).toContain(hint);
        expect(text).toContain('(reason station_name_given');
      } finally {
        http.restore();
      }
    },
  );

  it('rejects punctuation-only "-_-" in observed mode without an empty query', async () => {
    const http = installCoopsFake(
      (endpoint, url) =>
        new Response(`Unexpected CO-OPS ${endpoint} request: ${url}`, { status: 418 }),
    );
    try {
      const result = await runToolContract(noaaMarineGetCurrents, {
        station_id: '-_-',
        begin_date: '2026-12-26',
        end_date: '2026-12-26',
        series: 'observed',
      });
      const { error } = result.structuredContent as ErrorEnvelope;
      const hint = error.data?.recovery?.hint ?? '';

      expect(http.calls).toHaveLength(0);
      expect(error.data?.reason).toBe('station_name_given');
      expect(hint).not.toContain('query: ""');
      expect(hint).toContain('source: "coops"');
      expect(hint).toContain('observed_currents: true');
      expect(hint).not.toContain('types: ["current"]');
      expect(hint).not.toContain('prediction_class');
    } finally {
      http.restore();
    }
  });

  it('still sends a digit-bearing unknown ID to CO-OPS in observed mode and attaches observed station_not_found recovery', async () => {
    const http = installCoopsFake((ep) => {
      if (ep === 'catalog') return Response.json({ stations: [] });
      return Response.json(
        { error: { message: 'Wrong Station ID: Please submit a valid station ID' } },
        { status: 400 },
      );
    });
    try {
      const result = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'XQZ1234',
        begin_date: '2026-12-26',
        end_date: '2026-12-26',
        series: 'observed',
      });
      const { error } = result.structuredContent as ErrorEnvelope;
      const hint = error.data?.recovery?.hint ?? '';

      expect(callsTo(http, 'data')).toHaveLength(1);
      expect(callsTo(http, 'data')[0]?.searchParams.get('station')).toBe('XQZ1234');
      expect(error.data?.reason).toBe('station_not_found');
      expect(hint).toContain('source="coops"');
      expect(hint).toContain('observed_currents: true');
      expect(hint).not.toContain('ACT4176');
    } finally {
      http.restore();
    }
  });
});
