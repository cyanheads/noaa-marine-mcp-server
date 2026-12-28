/**
 * @fileoverview Tests for noaa_marine_get_tide_predictions tool.
 * @module tests/mcp-server/tools/noaa-marine-get-tide-predictions.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { noaaMarineGetTidePredictions } from '@/mcp-server/tools/definitions/noaa-marine-get-tide-predictions.tool.js';
import { CoopsBodyError, initCoopsService } from '@/services/coops/coops-service.js';
import { type CoopsEndpoint, callsTo, installCoopsFake } from '../../support/coops-http.js';

const TIDE_PREDICTIONS = [
  { t: '2025-01-15 06:23', v: '5.42', type: 'H' },
  { t: '2025-01-15 12:51', v: '-0.31', type: 'L' },
];

function setupCoops() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initCoopsService(null as any, null as any, { applicationId: 'test' });
}

describe('noaaMarineGetTidePredictions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setupCoops();
  });

  it('returns tide predictions for a valid station and date range', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // Station list lookup for name resolution — returns the matching station
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([
      { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA', type: 'R' },
    ] as any);
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: TIDE_PREDICTIONS,
      stationName: 'Seattle',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetTidePredictions.handler(input, ctx);

    expect(result.station_id).toBe('9447130');
    expect(result.station_name).toBe('Seattle');
    expect(result.datum).toBe('MLLW');
    expect(result.units).toBe('english');
    expect(result.predictions).toHaveLength(2);
    expect(result.predictions[0]).toMatchObject({
      time: '2025-01-15 06:23',
      height: 5.42,
      type: 'H',
    });
    expect(result.predictions[1]).toMatchObject({
      time: '2025-01-15 12:51',
      height: -0.31,
      type: 'L',
    });
  });

  it('throws ctx.fail("date_range_exceeded") for range > 365 days', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });
    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20230101',
      end_date: '20250101',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_range_exceeded' },
    });
  });

  it('throws ctx.fail("invalid_date_range") for an impossible calendar date, without calling CO-OPS', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    const fetchSpy = vi
      .spyOn(svc, 'fetchTidePredictions')
      .mockResolvedValue({ predictions: [], stationName: 'x' });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250231', // Feb 31 — does not exist
      end_date: '20250302',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("invalid_date_range") for a reversed range, without calling CO-OPS', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    const fetchSpy = vi
      .spyOn(svc, 'fetchTidePredictions')
      .mockResolvedValue({ predictions: [], stationName: 'x' });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250110',
      end_date: '20250101', // before begin_date
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("station_not_found") on CO-OPS station error', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as any);
    // CO-OPS returns HTTP 400 for invalid station IDs — simulate with McpError + status
    vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'CO-OPS fetch failed', { status: 400 }),
    );

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '0000000',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'station_not_found' },
    });
  });

  it('throws ctx.fail("no_predictions") when predictions array is empty', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: [],
      stationName: 'Inactive',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9999999',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_predictions' },
    });
  });

  it('throws ctx.fail("no_predictions") on CoopsBodyError with no_predictions reason', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([
      { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA', type: 'R' },
    ] as never);
    vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
      new CoopsBodyError('no_predictions', 'CO-OPS error: No Predictions data was found.'),
    );

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_predictions' },
    });
  });

  it('throws ctx.fail("station_not_found") on CoopsBodyError with station_error reason', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
      new CoopsBodyError('station_error', 'CO-OPS error: Station not available.'),
    );

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9999999',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'station_not_found' },
    });
  });

  // --- CO-OPS answers an unknown ID with the no-predictions sentence; the gauge catalogs separate it ---

  describe('no-predictions answer for an ID the tide catalog does not list', () => {
    const CATALOGS: Record<string, unknown[]> = {
      tidepredictions: [
        { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA', type: 'R' },
      ],
      waterlevels: [
        { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA' },
        // A coastal water-level gauge CO-OPS publishes no tide predictions for.
        { id: '8761955', name: 'Carrollton', lat: 29.9333, lng: -90.1353, state: 'LA' },
      ],
      historicwl: [
        { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33 },
        { id: '8761955', name: 'Carrollton', lat: 29.9333, lng: -90.1353 },
      ],
    };

    /** CO-OPS's HTTP 200 answer to an MLLW prediction request it holds no series for. */
    const NO_PREDICTIONS = {
      error: {
        message: 'No Predictions data was found. Please make sure the Datum input is valid.',
      },
    };

    /** The fake upstream, with the named catalogs answering HTTP 404. */
    function upstream(unreadable: readonly string[] = []) {
      return installCoopsFake((endpoint: CoopsEndpoint, url: URL) => {
        if (endpoint === 'details') return Response.json({ error: 'not found' }, { status: 404 });
        if (endpoint === 'data') return Response.json(NO_PREDICTIONS);
        const type = url.searchParams.get('type') ?? '';
        return unreadable.includes(type)
          ? Response.json({ error: 'unavailable' }, { status: 404 })
          : Response.json({ stations: CATALOGS[type] ?? [] });
      });
    }

    const run = (station_id: string, datum?: 'MHHW') =>
      runToolContract(noaaMarineGetTidePredictions, {
        station_id,
        begin_date: '20261205',
        end_date: '20261206',
        ...(datum && { datum }),
      });

    type Envelope = {
      error: {
        code: number;
        message: string;
        data?: { reason?: string; recovery?: { hint?: string } };
      };
    };

    it('reports an ID in none of the tide, water-level, or historic catalogs as station_not_found', async () => {
      const http = upstream();
      try {
        const result = await run('9999990');
        const { error } = result.structuredContent as Envelope;
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

        expect(error.data?.reason).toBe('station_not_found');
        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(callsTo(http, 'data')).toHaveLength(1);
        expect(callsTo(http, 'catalog').map((url) => url.searchParams.get('type'))).toEqual(
          expect.arrayContaining(['tidepredictions', 'waterlevels', 'historicwl']),
        );
        expect(error.message).toContain('9999990');
        expect(error.message).not.toContain('wrong type or inactive');
        expect(error.data?.recovery?.hint).toContain(
          'noaa_marine_find_stations with types=["tide"]',
        );
        expect(text).toContain('(reason station_not_found');
      } finally {
        http.restore();
      }
    });

    it('keeps no_predictions for a coastal water-level gauge outside the tide catalog', async () => {
      const http = upstream();
      try {
        const result = await run('8761955');
        const { error } = result.structuredContent as Envelope;

        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data?.reason).toBe('no_predictions');
        expect(error.message).toBe(
          'No tide prediction data for station 8761955 — the station may be the wrong type or inactive.',
        );
      } finally {
        http.restore();
      }
    });

    it('keeps no_predictions when the gauge lookup cannot read the water-level catalog', async () => {
      const http = upstream(['waterlevels']);
      try {
        const result = await run('9999990');
        const { error } = result.structuredContent as Envelope;

        expect(error.data?.reason).toBe('no_predictions');
      } finally {
        http.restore();
      }
    });

    it('keeps no_predictions without a gauge lookup when the tide catalog could not be read', async () => {
      const http = upstream(['tidepredictions']);
      try {
        const result = await run('9999990');
        const { error } = result.structuredContent as Envelope;

        expect(error.data?.reason).toBe('no_predictions');
        expect(callsTo(http, 'catalog').map((url) => url.searchParams.get('type'))).not.toEqual(
          expect.arrayContaining(['waterlevels']),
        );
        expect(callsTo(http, 'details')).toHaveLength(0);
      } finally {
        http.restore();
      }
    });

    /*
     * Under any datum but MLLW, CO-OPS's same sentence reads as datum_unavailable — and an ID it
     * does not know at all gets that sentence too, so the datum answer needs the same lookup.
     */
    it('reports an ID in no catalog as station_not_found under a non-MLLW datum, not datum_unavailable', async () => {
      const http = upstream();
      try {
        const result = await run('9999990', 'MHHW');
        const { error } = result.structuredContent as Envelope;

        expect(error.data?.reason).toBe('station_not_found');
        expect(error.message).toBe(
          'CO-OPS returned no tide predictions for station 9999990, which is in none of its tide-prediction, water-level, or historic water-level station lists.',
        );
        expect(error.message).not.toContain('does not carry datum');
      } finally {
        http.restore();
      }
    });

    it('keeps datum_unavailable under a non-MLLW datum for a gauge outside the tide catalog', async () => {
      const http = upstream();
      try {
        const result = await run('8761955', 'MHHW');
        const { error } = result.structuredContent as Envelope;

        expect(error.data?.reason).toBe('datum_unavailable');
        expect(error.message).toBe('Station 8761955 does not carry datum MHHW.');
      } finally {
        http.restore();
      }
    });

    it('keeps datum_unavailable without a gauge lookup for a station the tide catalog lists', async () => {
      const http = upstream();
      try {
        const result = await run('9447130', 'MHHW');
        const { error } = result.structuredContent as Envelope;

        expect(error.data?.reason).toBe('datum_unavailable');
        expect(callsTo(http, 'catalog').map((url) => url.searchParams.get('type'))).toEqual([
          'tidepredictions',
        ]);
        expect(callsTo(http, 'details')).toHaveLength(0);
      } finally {
        http.restore();
      }
    });
  });

  // --- CO-OPS reads a tide ID case-sensitively; the catalog supplies the spelling it knows ---

  describe('a cataloged alphanumeric ID sent in another letter case', () => {
    /** Peavine Pass, a subordinate tide station with an alphanumeric ID. */
    const PEAVINE_PASS = {
      id: 'TWC1165',
      name: 'Peavine Pass',
      lat: 48.6,
      lng: -122.8,
      state: '',
      type: 'S',
      reference_id: '9444900',
    };

    /**
     * The fake upstream. The data endpoint answers a station ID only in the catalog's spelling:
     * any other casing gets the HTTP 400 "not a valid station" body CO-OPS sends for `twc1165`.
     */
    function upstream() {
      return installCoopsFake((endpoint: CoopsEndpoint, url: URL) => {
        if (endpoint === 'catalog') return Response.json({ stations: [PEAVINE_PASS] });
        if (endpoint !== 'data') throw new Error(`Unexpected CO-OPS ${endpoint} request: ${url}`);
        if (url.searchParams.get('station') !== PEAVINE_PASS.id) {
          return Response.json(
            { error: { message: ' The station is not a valid station or there is system error.' } },
            { status: 400 },
          );
        }
        return Response.json({ predictions: TIDE_PREDICTIONS });
      });
    }

    const run = (interval: 'hilo' | '6min') =>
      runToolContract(noaaMarineGetTidePredictions, {
        station_id: 'twc1165',
        begin_date: '20261205',
        end_date: '20261206',
        interval,
      });

    it('sends the ID to CO-OPS as the catalog spells it, and returns that spelling', async () => {
      const http = upstream();
      try {
        const result = await run('hilo');

        expect(result.isError).toBeFalsy();
        expect(callsTo(http, 'data').map((url) => url.searchParams.get('station'))).toEqual([
          'TWC1165',
        ]);
        expect(result.structuredContent).toMatchObject({
          station_id: 'TWC1165',
          station_name: 'Peavine Pass',
          predictions: [
            { time: '2025-01-15 06:23', height: 5.42, type: 'H' },
            { time: '2025-01-15 12:51', height: -0.31, type: 'L' },
          ],
        });
      } finally {
        http.restore();
      }
    });

    it('refuses 6min as subordinate_no_6min without a data request, and the hilo retry its hint names succeeds', async () => {
      const http = upstream();
      try {
        const refused = await run('6min');
        const { error } = refused.structuredContent as {
          error: { data?: { reason?: string; recovery?: { hint?: string } } };
        };

        expect(error.data?.reason).toBe('subordinate_no_6min');
        expect(error.data?.recovery?.hint).toContain('Retry with interval="hilo" for twc1165');
        expect(callsTo(http, 'data')).toHaveLength(0);

        const retried = await run('hilo');
        expect(retried.isError).toBeFalsy();
        expect(retried.structuredContent).toMatchObject({ station_id: 'TWC1165' });
      } finally {
        http.restore();
      }
    });
  });

  // A subordinate tide station publishes only high and low events.

  /** Hungry Harbor — catalog `type: "S"`, deriving its events from Astoria (Tongue Point). */
  const SUBORDINATE_STATION = {
    id: '9440563',
    name: 'Hungry Harbor, Wash.',
    lat: 46.2583,
    lng: -123.848,
    state: 'WA',
    type: 'S',
    reference_id: '9439040',
  };

  /** Seattle — catalog `type: "R"`, published from its own harmonic analysis. */
  const REFERENCE_STATION = {
    id: '9447130',
    name: 'Seattle',
    lat: 47.6,
    lng: -122.33,
    state: 'WA',
    type: 'R',
    reference_id: '',
  };

  const SIX_MIN_CURVE = [
    { t: '2025-01-15 00:00', v: '3.21' },
    { t: '2025-01-15 00:06', v: '3.24' },
  ];

  it('rejects interval 6min on a subordinate station before calling CO-OPS, naming hilo and its reference station', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([SUBORDINATE_STATION] as any);
    const fetchSpy = vi
      .spyOn(svc, 'fetchTidePredictions')
      .mockResolvedValue({ predictions: [], stationName: 'x' });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9440563',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const err = await Promise.resolve(noaaMarineGetTidePredictions.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    expect(err).toMatchObject({ data: { reason: 'subordinate_no_6min' } });
    const hint = (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
    expect(hint).toContain('hilo');
    expect(hint).toContain('9439040');
    // CO-OPS answers this request with the same message an unaccepted datum produces, so the
    // point of reading the class is not spending the call at all.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('omits the reference station from the recovery when the catalog row carries none', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      { ...SUBORDINATE_STATION, reference_id: '' } as any,
    ]);
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: [],
      stationName: 'x',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9440563',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const err = await Promise.resolve(noaaMarineGetTidePredictions.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    const hint = (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
    expect(hint).toContain('hilo');
    expect(hint).not.toContain('reference station ');
  });

  it('still serves a subordinate station its hilo events', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([SUBORDINATE_STATION] as any);
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: TIDE_PREDICTIONS,
      stationName: 'Hungry Harbor, Wash.',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9440563',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetTidePredictions.handler(input, ctx);

    expect(result.predictions).toHaveLength(2);
  });

  it('still serves a reference station its 6-minute curve', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([REFERENCE_STATION] as any);
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: SIX_MIN_CURVE,
      stationName: 'Seattle',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const result = await noaaMarineGetTidePredictions.handler(input, ctx);

    expect(result.predictions).toHaveLength(2);
    expect(result.predictions[0]).toMatchObject({ time: '2025-01-15 00:00', height: 3.21 });
  });

  it('asks CO-OPS anyway when the catalog could not be read, rather than blocking the request', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockRejectedValue(new Error('CO-OPS catalog down'));
    vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
      predictions: SIX_MIN_CURVE,
      stationName: 'Seattle',
    });

    const input = noaaMarineGetTidePredictions.input.parse({
      station_id: '9447130',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const result = await noaaMarineGetTidePredictions.handler(input, ctx);

    expect(result.predictions).toHaveLength(2);
    expect(result.station_name).toBe('Seattle');
  });

  describe('hourly predictions', () => {
    const day = { station_id: '9447130', begin_date: '20261216', end_date: '20261216' };
    const burton = {
      ...SUBORDINATE_STATION,
      id: '9446254',
      name: 'Burton',
      reference_id: '9447130',
    };
    const curve = [
      { t: '2026-12-16 00:00', v: '1.435' },
      { t: '2026-12-16 01:00', v: '1.019' },
    ];

    function upstream(predictions = curve, stations = [REFERENCE_STATION, burton]) {
      const http = installCoopsFake((endpoint) =>
        endpoint === 'catalog' ? Response.json({ stations }) : Response.json({ predictions }),
      );
      onTestFinished(() => http.restore());
      return http;
    }

    it.each(['hourly', 'h', 'H', '60', 60, ' Hourly ', '60min', '1h'])(
      'requests hourly heights for %j and renders them without event markers',
      async (interval) => {
        const http = upstream();
        // The public date alias is resolved before the tool's typed input is parsed.
        const call: Parameters<typeof runToolContract> = [
          noaaMarineGetTidePredictions,
          {
            station_id: '9447130',
            startDate: '2026-12-16',
            end_date: '20261216',
            interval,
            units: 'metric',
          },
        ];
        const result = await runToolContract(...call);
        expect(result.structuredContent).toEqual({
          station_id: '9447130',
          station_name: 'Seattle',
          datum: 'MLLW',
          units: 'metric',
          predictions: [
            { time: '2026-12-16 00:00', height: 1.435 },
            { time: '2026-12-16 01:00', height: 1.019 },
          ],
        });
        expect(result.content).toContainEqual(
          expect.objectContaining({
            text: expect.stringContaining('00:00: 1.435 m\n2026-12-16 01:00: 1.019 m'),
          }),
        );
        expect(callsTo(http, 'data').map((url) => url.searchParams.get('interval'))).toEqual(['h']);
      },
    );

    it.each(['hourly', 'h', '60'])(
      'guides %s to the reference station without fetching predictions',
      async (interval) => {
        const http = upstream();
        const result = await runToolContract(noaaMarineGetTidePredictions, {
          ...day,
          station_id: '9446254',
          interval,
        });
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.InvalidParams,
            data: {
              reason: 'subordinate_no_hourly',
              recovery: { hint: expect.stringMatching(/hilo.*9446254.*hourly.*9447130/) },
            },
          },
        });
        expect(JSON.stringify(result.content)).toMatch(/hilo.*9446254.*hourly.*9447130/);
        expect(callsTo(http, 'data')).toHaveLength(0);
      },
    );

    it.each([
      ['1841275', '1841275', 'hourly'],
      ['1841275', '1841275', '6min'],
      ['TWC1165', 'twc1165', 'h'],
    ])('does not send %s back to itself (%s) for %s', async (id, reference, interval) => {
      const http = upstream(curve, [{ ...burton, id, reference_id: reference }]);
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        ...day,
        station_id: id,
        interval,
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: interval === '6min' ? 'subordinate_no_6min' : 'subordinate_no_hourly',
            recovery: { hint: expect.stringContaining('noaa_marine_find_stations') },
          },
        },
      });
      expect(JSON.stringify(result.content)).toContain('noaa_marine_find_stations');
      expect(JSON.stringify(result)).not.toContain(`reference station ${reference}`);
      expect(callsTo(http, 'data')).toHaveLength(0);
    });

    it('does not guess a reference ID when one is unavailable', async () => {
      upstream(curve, [{ ...burton, reference_id: '' }]);
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        ...day,
        station_id: '9446254',
        interval: 'hourly',
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          data: {
            reason: 'subordinate_no_hourly',
            recovery: { hint: expect.stringContaining('hilo') },
          },
        },
      });
      expect(JSON.stringify(result)).not.toMatch(/9447130|undefined|6min/);
    });

    it.each(['hourly', '6min'])(
      'keeps an ambiguous %s refusal inconclusive without a catalog class',
      async (interval) => {
        const http = installCoopsFake((endpoint) =>
          endpoint === 'catalog'
            ? Response.json({ stations: [{ ...burton, type: '' }] })
            : Response.json({
                error: {
                  message:
                    'No Predictions data was found. Please make sure the Datum input is valid.',
                },
              }),
        );
        onTestFinished(() => http.restore());
        const result = await runToolContract(noaaMarineGetTidePredictions, {
          ...day,
          station_id: '9446254',
          datum: 'NAVD',
          interval,
        });
        expect(result.structuredContent).toMatchObject({
          error: {
            data: { reason: 'no_predictions', recovery: { hint: expect.stringContaining('hilo') } },
          },
        });
        expect(JSON.stringify(result)).not.toContain('no NAVD88 tie');
      },
    );

    it('pages hourly samples at the cap, through the last row and past the end', async () => {
      const rows = Array.from({ length: 1008 }, (_, i) => ({
        t: new Date(Date.UTC(2026, 0, 1, i)).toISOString().slice(0, 16).replaceAll('T', ' '),
        v: String(i / 100),
      }));
      upstream(rows);
      const read = (offset: number) =>
        runToolContract(noaaMarineGetTidePredictions, {
          ...day,
          begin_date: '20260101',
          end_date: '20260211',
          interval: 'h',
          offset,
          limit: 1001,
        });
      const first = await read(0);
      expect(first.structuredContent).toMatchObject({
        rows_matched: 1008,
        rows_returned: 1000,
        next_offset: 1000,
      });
      expect(JSON.stringify(first.content)).toContain('offset=1000');
      const last = await read(1000);
      expect(last.structuredContent).toMatchObject({ rows_returned: 8, next_offset: null });
      expect(JSON.stringify(last.content)).toContain('2026-02-11 23:00: 10.07 ft');
      const past = await read(1008);
      expect(past.structuredContent).toMatchObject({
        predictions: [],
        rows_returned: 0,
        next_offset: null,
      });
    });

    it('distinguishes an empty upstream series at 365 days from an invalid span at 366', async () => {
      const http = upstream([]);
      const read = (end_date: string) =>
        runToolContract(noaaMarineGetTidePredictions, {
          ...day,
          end_date,
          interval: 'hourly',
        });
      expect((await read('20271217')).structuredContent).toMatchObject({
        error: { data: { reason: 'date_range_exceeded' } },
      });
      expect(http.calls).toHaveLength(0);
      expect((await read('20271216')).structuredContent).toMatchObject({
        error: { data: { reason: 'no_predictions' } },
      });
      expect(callsTo(http, 'data')).toHaveLength(1);
    });

    it.each(['1', 'hourly_height', '60s', '2h'])('rejects an unrelated interval %s', (interval) => {
      expect(noaaMarineGetTidePredictions.input.safeParse({ ...day, interval }).success).toBe(
        false,
      );
    });
  });

  // --- #25: the datum enum matches what the predictions product accepts, and a datum the
  // station does not carry is reported as such rather than as a bad station ID ---

  describe('datum', () => {
    /** The byte-identical sentence CO-OPS returns for an unaccepted datum and for other causes. */
    const AMBIGUOUS =
      'CO-OPS error: No Predictions data was found. Please make sure the Datum input is valid.';

    /** The tide catalog listing 9439040, so a datum rejection there is about the datum. */
    const CATALOG_9439040 = [
      { id: '9439040', name: 'Astoria', lat: 46.2073, lng: -123.7683, state: 'OR', type: 'R' },
    ];

    it('accepts every datum the predictions product serves', () => {
      for (const datum of [
        'MLLW',
        'MHHW',
        'MHW',
        'MTL',
        'MSL',
        'MLW',
        'DTL',
        'NAVD',
        'STND',
        'CRD',
      ]) {
        const parsed = noaaMarineGetTidePredictions.input.parse({
          station_id: '9447130',
          begin_date: '20260918',
          end_date: '20260918',
          datum,
        });
        expect(parsed.datum).toBe(datum);
      }
    });

    it('rejects CD at the schema, which CO-OPS accepts at no station', () => {
      expect(() =>
        noaaMarineGetTidePredictions.input.parse({
          station_id: '9447130',
          begin_date: '20260918',
          end_date: '20260918',
          datum: 'CD',
        }),
      ).toThrow();
    });

    it('reports a datum the station does not carry as datum_unavailable, naming MLLW and STND', async () => {
      const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      const svc = getCoopsService();
      vi.spyOn(svc, 'getStations').mockResolvedValue(CATALOG_9439040 as never);
      vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
        new CoopsBodyError('datum_unavailable', AMBIGUOUS),
      );

      const input = noaaMarineGetTidePredictions.input.parse({
        station_id: '9439040',
        begin_date: '20260918',
        end_date: '20260918',
        datum: 'NAVD',
      });
      const err = await Promise.resolve(noaaMarineGetTidePredictions.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).toMatchObject({ data: { reason: 'datum_unavailable' } });
      const hint = (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
      expect(hint).toContain('NAVD88');
      expect(hint).toContain('MLLW');
      expect(hint).toContain('STND');
      // The station ID came from find_stations and is fine — do not send the caller back to it.
      expect(hint).not.toContain('noaa_marine_find_stations');
    });

    /** The datum_unavailable recovery hint for a rejection of `datum` at station 9439040. */
    async function datumHint(datum: string, message: string): Promise<string> {
      const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });
      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      const svc = getCoopsService();
      vi.spyOn(svc, 'getStations').mockResolvedValue(CATALOG_9439040 as never);
      vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
        new CoopsBodyError('datum_unavailable', message),
      );
      const input = noaaMarineGetTidePredictions.input.parse({
        station_id: '9439040',
        begin_date: '20260918',
        end_date: '20260918',
        datum,
      });
      const err = await Promise.resolve(noaaMarineGetTidePredictions.handler(input, ctx)).catch(
        (e: unknown) => e,
      );
      expect(err).toMatchObject({ data: { reason: 'datum_unavailable' } });
      return (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
    }

    it('offers MLLW and STND after a NAVD rejection', async () => {
      expect(await datumHint('NAVD', AMBIGUOUS)).toBe(
        "Station 9439040 has no NAVD88 tie. Retry with datum MLLW for chart-referenced heights, or STND for the station's own datum.",
      );
    });

    it('offers MLLW and STND after another tidal datum is rejected', async () => {
      expect(await datumHint('MHHW', AMBIGUOUS)).toBe(
        "Station 9439040 does not carry datum MHHW. Retry with datum MLLW, the US nautical chart datum, or STND, the station's own datum.",
      );
    });

    it('never names MLLW back after CO-OPS rejects MLLW', async () => {
      expect(
        await datumHint('MLLW', 'CO-OPS error: There is no MLLW for the station: 9439040'),
      ).toBe(
        "Station 9439040 does not carry datum MLLW. Retry with datum STND, the station's own datum.",
      );
    });

    it('never names STND back after CO-OPS rejects STND', async () => {
      expect(
        await datumHint('STND', 'CO-OPS error: There is no STND for the station: 9439040'),
      ).toBe(
        'Station 9439040 does not carry datum STND. Retry with datum MLLW, the US nautical chart datum.',
      );
    });

    it('keeps no_predictions for the same sentence when MLLW was requested', async () => {
      const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      const svc = getCoopsService();
      vi.spyOn(svc, 'getStations').mockResolvedValue([
        { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA', type: 'R' },
      ] as never);
      // The service arm resolves the ambiguity from the requested datum; MLLW yields no_predictions.
      vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
        new CoopsBodyError('no_predictions', AMBIGUOUS),
      );

      const input = noaaMarineGetTidePredictions.input.parse({
        station_id: '9447130',
        begin_date: '20260918',
        end_date: '20260918',
      });
      await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
        code: JsonRpcErrorCode.NotFound,
        data: { reason: 'no_predictions' },
      });
    });

    it('does not report the Great Lakes predictions refusal as station_not_found', async () => {
      const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });

      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      const svc = getCoopsService();
      vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
      vi.spyOn(svc, 'fetchTidePredictions').mockRejectedValue(
        new CoopsBodyError(
          'great_lakes_no_predictions',
          "CO-OPS error: Great Lakes stations don't have Predictions data.",
        ),
      );

      const input = noaaMarineGetTidePredictions.input.parse({
        station_id: '9087044',
        begin_date: '20260918',
        end_date: '20260918',
      });
      const err = await Promise.resolve(noaaMarineGetTidePredictions.handler(input, ctx)).catch(
        (e: unknown) => e,
      );

      expect(err).not.toMatchObject({ data: { reason: 'station_not_found' } });
      expect(err).toMatchObject({ data: { reason: 'no_predictions' } });
      const hint = (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
      // A Great Lakes station has no prediction series at any datum; observed levels are the answer.
      expect(hint).toContain('noaa_marine_get_water_level');
    });
  });

  // --- #18 / #49: the page is limit rows from offset, disclosed identically on both surfaces ---

  describe('paging', () => {
    /** Four hilo events a day: 12 days is 48, 31 days is 124, a year is 1,460. */
    function hiloDays(days: number, month = '07'): { t: string; type: string; v: string }[] {
      const rows: { t: string; type: string; v: string }[] = [];
      for (let d = 0; d < days; d += 1) {
        const day = String((d % 31) + 1).padStart(2, '0');
        const year = 2025 + Math.floor(d / 31);
        rows.push({ t: `${year}-${month}-${day} 02:14`, type: 'H', v: '10.42' });
        rows.push({ t: `${year}-${month}-${day} 08:51`, type: 'L', v: '1.07' });
        rows.push({ t: `${year}-${month}-${day} 15:03`, type: 'H', v: '11.86' });
        rows.push({ t: `${year}-${month}-${day} 21:37`, type: 'L', v: '-0.34' });
      }
      return rows;
    }

    /** A 6-minute curve row: `{"time":"…","height":…}` — narrow, so pages are long. */
    function sixMin(count: number): { t: string; v: string }[] {
      return Array.from({ length: count }, (_, i) => {
        const minutes = i * 6;
        const day = String(1 + Math.floor(minutes / 1440)).padStart(2, '0');
        const hour = String(Math.floor((minutes % 1440) / 60)).padStart(2, '0');
        const minute = String(minutes % 60).padStart(2, '0');
        return { t: `2025-07-${day} ${hour}:${minute}`, v: (3 + (i % 100) / 100).toFixed(3) };
      });
    }

    async function mockPredictions(rows: readonly { t: string; v: string }[]) {
      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      const svc = getCoopsService();
      vi.spyOn(svc, 'getStations').mockResolvedValue([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { id: '9447130', lat: 47.6, lng: -122.33, name: 'Seattle', state: 'WA', type: 'R' } as any,
      ]);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      vi.spyOn(svc, 'fetchTidePredictions').mockResolvedValue({
        predictions: rows as any,
        stationName: 'Seattle',
      });
      return svc;
    }

    const textOf = (result: { content: unknown[] }) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('returns a range of at most the default 50 rows whole, with no disclosure', async () => {
      await mockPredictions(hiloDays(12));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250701',
        end_date: '20250712',
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(48);
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('rows_matched');
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('notice');
    });

    /*
     * #18 pinned this 31-day range as returning whole and byte-identical to the unpaged tool.
     * #49 pages by count at a default of 50, so its 124 events are now three pages.
     */
    it('pages a 31-day hilo range at the default of 50 rows', async () => {
      await mockPredictions(hiloDays(31));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250701',
        end_date: '20250731',
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(50);
      expect(structured).toMatchObject({
        next_offset: 50,
        page_offset: 0,
        rows_matched: 124,
        rows_returned: 50,
        truncated: true,
      });
      const notice =
        'This page carries predictions 1–50 of 124. Call again with offset=50 for the next page.';
      expect(structured.notice).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('walks a 6-minute curve 100 rows at a time and visits every row once', async () => {
      const rows = sixMin(2400);
      await mockPredictions(rows);
      const times: string[] = [];
      let offset: number | null = 0;
      let pages = 0;

      while (offset !== null) {
        const result = await runToolContract(noaaMarineGetTidePredictions, {
          begin_date: '20250701',
          end_date: '20250710',
          interval: '6min',
          limit: 100,
          offset,
          station_id: '9447130',
        });
        const structured = result.structuredContent as {
          next_offset?: number | null;
          predictions: { time: string }[];
        };
        expect(structured.predictions).toHaveLength(100);
        times.push(...structured.predictions.map((p) => p.time));
        pages += 1;
        expect(structured.next_offset).toBe(pages === 24 ? null : offset + 100);
        offset = structured.next_offset ?? null;
        expect(pages).toBeLessThanOrEqual(24);
      }

      expect(times).toEqual(rows.map((r) => r.t));
    });

    it('clamps limit 1001 to 1,000 rows and leads the page notice with the clamp, on both surfaces', async () => {
      await mockPredictions(hiloDays(365));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250101',
        end_date: '20251231',
        limit: 1001,
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(1000);
      expect(structured).toMatchObject({ next_offset: 1000, rows_matched: 1460 });
      const notice =
        'Requested limit 1001; applied limit 1000, the per-call cap. This page carries predictions 1–1000 of 1460. Call again with offset=1000 for the next page.';
      expect(structured.notice).toBe(notice);
      expect(textOf(result)).toContain(notice);
    });

    it('still names the clamp when the clamped page holds the whole range', async () => {
      await mockPredictions(hiloDays(31));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250701',
        end_date: '20250731',
        limit: 5000,
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(124);
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured.notice).toBe('Requested limit 5000; applied limit 1000, the per-call cap.');
    });

    it('describes paging by count, with no response-size budget anywhere on the surface', () => {
      const surface = JSON.stringify([
        noaaMarineGetTidePredictions.description,
        z.toJSONSchema(noaaMarineGetTidePredictions.input, { io: 'input' }),
        z.toJSONSchema(noaaMarineGetTidePredictions.output),
        z.toJSONSchema(z.object(noaaMarineGetTidePredictions.enrichment ?? {})),
      ]);

      expect(surface).not.toMatch(/budget|response size|fits? one response|largest page|byte/i);
    });

    it('advertises limit with its default and no maximum, and offset with no maximum', () => {
      const schema = z.toJSONSchema(noaaMarineGetTidePredictions.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.limit).toMatchObject({ default: 50, minimum: 1, multipleOf: 1 });
      expect(schema.properties.limit).not.toHaveProperty('maximum');
      expect(schema.properties.limit!.description).toBe(
        'Prediction rows to return on this page. Default 50; a larger value returns at most 1,000 and says so.',
      );
      expect(schema.properties.offset).toMatchObject({ default: 0, minimum: 0, multipleOf: 1 });
      expect(schema.properties.offset).not.toHaveProperty('maximum');
    });

    it('pages a year of hilo events at the default of 50 rows', async () => {
      await mockPredictions(hiloDays(365));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250101',
        end_date: '20251231',
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.rows_matched).toBe(1460);
      expect(structured.predictions).toHaveLength(50);
      expect(structured.truncated).toBe(true);
      expect(structured.next_offset).toBe(50);

      const text = textOf(result);
      expect(text).toContain('1460');
      expect(text).toContain('offset');
    });

    it('returns an empty page past the last one rather than an error', async () => {
      await mockPredictions(hiloDays(365));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250101',
        end_date: '20251231',
        offset: 1460,
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(result.isError).toBeFalsy();
      expect(structured.predictions).toEqual([]);
      expect(structured.rows_returned).toBe(0);
      expect(structured.next_offset).toBeNull();
      expect(structured.truncated).toBe(false);
    });

    it('renders exactly the page, with no head slice', async () => {
      await mockPredictions(hiloDays(365));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250101',
        end_date: '20251231',
        station_id: '9447130',
      });
      const structured = result.structuredContent as { predictions: { time: string }[] };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      for (const p of structured.predictions) expect(text).toContain(p.time);
    });

    it('lets limit lower the page', async () => {
      await mockPredictions(hiloDays(365));
      const result = await runToolContract(noaaMarineGetTidePredictions, {
        begin_date: '20250101',
        end_date: '20251231',
        limit: 4,
        station_id: '9447130',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(4);
      expect(structured.next_offset).toBe(4);
    });

    it('still reports an empty upstream series as no_predictions rather than an empty page', async () => {
      const ctx = createMockContext({ errors: noaaMarineGetTidePredictions.errors });
      await mockPredictions([]);
      const input = noaaMarineGetTidePredictions.input.parse({
        begin_date: '20250101',
        end_date: '20250101',
        station_id: '9447130',
      });
      await expect(noaaMarineGetTidePredictions.handler(input, ctx)).rejects.toMatchObject({
        data: { reason: 'no_predictions' },
      });
    });
  });

  it('format renders station name, datum, and at least one prediction entry', () => {
    const output = {
      station_id: '9447130',
      station_name: 'Seattle',
      datum: 'MLLW',
      units: 'english',
      predictions: [
        { time: '2025-01-15 06:23', height: 5.42, type: 'H' },
        { time: '2025-01-15 12:51', height: -0.31, type: 'L' },
      ],
    };
    const blocks = noaaMarineGetTidePredictions.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Seattle');
    expect(text).toContain('9447130');
    expect(text).toContain('MLLW');
    expect(text).toContain('5.42');
    expect(text).toContain('HIGH');
  });

  // --- #71: autumn DST clock-back notice on hourly and 6min curves ---

  describe('autumn DST clock-back notice (#71)', () => {
    const loadFixture = <T = Record<string, unknown>>(name: string): T =>
      JSON.parse(
        readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
      ) as T;

    const SEATTLE_AUTUMN_H = loadFixture('9447130-20241103-predictions-h-lst-ldt.json');
    const BATTERY_HILO = loadFixture('8518750-20221105-20221107-predictions-hilo-lst-ldt.json');
    const TWC1165_RECORD = loadFixture('mdapi-station-twc1165.json');

    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('emits the autumn notice on 9447130 hourly and 6min lst_ldt calls, fetching bare stations/{id}.json once and caching it', async () => {
      const http = installCoopsFake((endpoint) => {
        if (endpoint === 'catalog') {
          return Response.json({
            stations: [{ id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, type: 'R' }],
          });
        }
        if (endpoint === 'station') {
          return Response.json({
            count: 1,
            stations: [{ id: '9447130', observedst: true }],
          });
        }
        return Response.json(SEATTLE_AUTUMN_H);
      });
      onTestFinished(() => http.restore());

      const hourly = await runToolContract(noaaMarineGetTidePredictions, {
        station_id: '9447130',
        begin_date: '2024-11-03',
        end_date: '2024-11-03',
        interval: 'hourly',
      });
      const structured = hourly.structuredContent as Record<string, unknown>;
      expect(structured.notice).toContain('2024-11-03');
      expect(structured.notice).toContain('01:00');
      expect(structured.notice).toContain('gmt');
      expect(structured.notice).not.toContain('if this station keeps daylight time');
      expect(textOf(hourly)).toContain('2024-11-03');

      const stationCalls = callsTo(http, 'station');
      expect(stationCalls).toHaveLength(1);
      expect(stationCalls[0]!.pathname).toBe('/mdapi/prod/webapi/stations/9447130.json');
      expect(stationCalls[0]!.searchParams.has('expand')).toBe(false);
      expect(stationCalls[0]!.searchParams.get('application')).toBe('test');

      // Second call (6min, past-end page) reuses the cached observedst and still carries the notice
      const pastEnd = await runToolContract(noaaMarineGetTidePredictions, {
        station_id: '9447130',
        begin_date: '2024-11-03',
        end_date: '2024-11-03',
        interval: '6min',
        offset: 500,
      });
      expect((pastEnd.structuredContent as Record<string, unknown>).notice).toContain('2024-11-03');
      expect(callsTo(http, 'station')).toHaveLength(1);
    });

    it('emits no notice for observedst: false (1612340) and uses conditional wording when observedst is absent or unreadable', async () => {
      let mode: 'false' | 'missing' | 'error' = 'false';
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'catalog') {
          return Response.json({
            stations: [
              { id: '1612340', name: 'Honolulu', lat: 21.3, lng: -157.87, type: 'R' },
              { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, type: 'R' },
              { id: '9444900', name: 'Port Townsend', lat: 48.11, lng: -122.76, type: 'R' },
            ],
          });
        }
        if (endpoint === 'station') {
          if (mode === 'error') return new Response('down', { status: 503 });
          if (mode === 'missing') {
            return Response.json({
              ...TWC1165_RECORD,
              stations: [
                { ...(TWC1165_RECORD as { stations: object[] }).stations[0], id: '9444900' },
              ],
            });
          }
          const id = url.pathname.split('/').pop()!.replace('.json', '');
          return Response.json({ count: 1, stations: [{ id, observedst: false }] });
        }
        return Response.json(SEATTLE_AUTUMN_H);
      });
      onTestFinished(() => http.restore());

      const honolulu = await runToolContract(noaaMarineGetTidePredictions, {
        station_id: '1612340',
        begin_date: '2024-11-03',
        end_date: '2024-11-03',
        interval: 'hourly',
      });
      expect(honolulu.structuredContent).not.toHaveProperty('notice');

      mode = 'missing';
      const missing = await runToolContract(noaaMarineGetTidePredictions, {
        station_id: '9444900',
        begin_date: '2024-11-03',
        end_date: '2024-11-03',
        interval: 'hourly',
      });
      expect((missing.structuredContent as Record<string, unknown>).notice).toContain(
        'if this station keeps daylight time',
      );

      mode = 'error';
      const failed = await runToolContract(noaaMarineGetTidePredictions, {
        station_id: '9447130',
        begin_date: '2024-11-03',
        end_date: '2024-11-03',
        interval: 'hourly',
      });
      expect(failed.isError).toBeFalsy();
      expect((failed.structuredContent as Record<string, unknown>).notice).toContain(
        'if this station keeps daylight time',
      );
    });

    it('emits no notice and makes no station read on hilo, gmt, lst, or non-DST dates', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'catalog') {
          return Response.json({
            stations: [
              { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, type: 'R' },
              { id: '8518750', name: 'The Battery', lat: 40.7, lng: -74.01, type: 'R' },
            ],
          });
        }
        if (endpoint === 'station') throw new Error(`Unexpected station read: ${url}`);
        if (url.searchParams.get('interval') === 'hilo') return Response.json(BATTERY_HILO);
        return Response.json(SEATTLE_AUTUMN_H);
      });
      onTestFinished(() => http.restore());

      const cases = [
        {
          station_id: '8518750',
          begin_date: '2022-11-05',
          end_date: '2022-11-07',
          interval: 'hilo',
        },
        {
          station_id: '9447130',
          begin_date: '2024-11-03',
          end_date: '2024-11-03',
          interval: 'hourly',
          time_zone: 'gmt',
        },
        {
          station_id: '9447130',
          begin_date: '2024-11-03',
          end_date: '2024-11-03',
          interval: 'hourly',
          time_zone: 'lst',
        },
        {
          station_id: '9447130',
          begin_date: '2024-03-10',
          end_date: '2024-03-10',
          interval: 'hourly',
        },
      ] as const;

      for (const args of cases) {
        const res = await runToolContract(noaaMarineGetTidePredictions, args);
        expect(res.isError).toBeFalsy();
        expect(res.structuredContent).not.toHaveProperty('notice');
      }
      expect(callsTo(http, 'station')).toHaveLength(0);
    });
  });
});
