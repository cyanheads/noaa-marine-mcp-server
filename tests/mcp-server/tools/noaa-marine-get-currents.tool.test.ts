/**
 * @fileoverview Tests for noaa_marine_get_currents tool.
 * @module tests/mcp-server/tools/noaa-marine-get-currents.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { noaaMarineGetCurrents } from '@/mcp-server/tools/definitions/noaa-marine-get-currents.tool.js';
import { CoopsBodyError, initCoopsService } from '@/services/coops/coops-service.js';
import { callsTo, installCoopsFake } from '../../support/coops-http.js';

/**
 * Live `MAX_SLACK` rows: CO-OPS sends `Velocity_Major` and the mean bearings as JSON
 * numbers, signs the velocity by flow sense, and carries `Bin`/`Depth` as strings.
 */
const MAX_SLACK_EVENTS = [
  {
    Time: '2025-01-15 06:30',
    Type: 'max flood',
    Velocity_Major: 1.8,
    meanFloodDir: 90,
    meanEbbDir: 270,
    Bin: '1',
    Depth: '16',
  },
  {
    Time: '2025-01-15 09:15',
    Type: 'slack water',
    Velocity_Major: 0,
    meanFloodDir: 90,
    meanEbbDir: 270,
    Bin: '1',
    Depth: '16',
  },
  {
    Time: '2025-01-15 12:45',
    Type: 'max ebb',
    Velocity_Major: -2.1,
    meanFloodDir: 90,
    meanEbbDir: 270,
    Bin: '1',
    Depth: '16',
  },
];

/**
 * Live 6-minute rows: no `Direction` key at all, a signed `Velocity_Major`, and the
 * station's mean flood/ebb bearings on every row.
 */
const SIX_MIN_PREDS = [
  {
    Time: '2025-01-15 06:00',
    Velocity_Major: 1.73,
    meanFloodDir: 37,
    meanEbbDir: 226,
    Bin: '1',
    Depth: '15',
  },
  {
    Time: '2025-01-15 06:06',
    Velocity_Major: -1.42,
    meanFloodDir: 37,
    meanEbbDir: 226,
    Bin: '1',
    Depth: '15',
  },
  {
    Time: '2025-01-15 06:12',
    Velocity_Major: 0,
    meanFloodDir: 37,
    meanEbbDir: 226,
    Bin: '1',
    Depth: '15',
  },
];

function setupCoops() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initCoopsService(null as any, null as any, { applicationId: 'test' });
}

/** Wires the currents service to a fixed station catalog and prediction result. */
async function mockCurrents(
  predictions: Record<string, unknown>,
  stations: readonly Record<string, unknown>[] = [
    { id: 'ACT4176', name: 'Admiralty Inlet', lat: 48.15, lng: -122.75 },
  ],
) {
  const { getCoopsService } = await import('@/services/coops/coops-service.js');
  const svc = getCoopsService();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.spyOn(svc, 'getStations').mockResolvedValue(stations as any);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  vi.spyOn(svc, 'fetchCurrentPredictions').mockResolvedValue(predictions as any);
  return svc;
}

describe('noaaMarineGetCurrents', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setupCoops();
  });

  it('uses the harmonic bin CO-OPS chooses when bin is omitted', async () => {
    const http = installCoopsFake((endpoint) =>
      Response.json(
        endpoint === 'catalog'
          ? { stations: [] }
          : {
              current_predictions: {
                cp: [
                  {
                    Time: '2026-11-06 00:00',
                    Velocity_Major: 0.1,
                    meanFloodDir: 277,
                    meanEbbDir: 88,
                    Bin: '2',
                    Depth: '15',
                  },
                ],
              },
            },
      ),
    );
    try {
      const result = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'ACT8851',
        begin_date: '20261106',
        end_date: '20261107',
        interval: '6min',
      });

      expect(result.isError).toBeFalsy();
      expect(callsTo(http, 'data').map((url) => url.searchParams.has('bin'))).toEqual([false]);
      expect(result.structuredContent).toMatchObject({
        bin: 2,
        depth: 15,
        predictions: [{ time: '2026-11-06 00:00', type: 'flood', speed: 0.1, direction: 277 }],
      });
      expect(result.structuredContent).not.toHaveProperty('events');
      expect(result.structuredContent).not.toHaveProperty('notice');
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining('6-min predictions'),
      });
    } finally {
      http.restore();
    }
  });

  describe('CO-OPS current response replay', () => {
    const input = {
      station_id: 'ACT8851',
      begin_date: '20261106',
      end_date: '20261107',
      interval: '6min' as const,
      bin: 1,
    };
    const eventRows = [
      { Type: 'slack', Time: '2026-11-06 00:03', Velocity_Major: 0 },
      { Type: 'flood', Time: '2026-11-06 01:56', Velocity_Major: 0.43 },
      { Type: 'slack', Time: '2026-11-06 03:53', Velocity_Major: 0 },
    ].map((row) => ({ ...row, Bin: '1', Depth: '5', meanFloodDir: 272, meanEbbDir: 91 }));
    const events = [
      { time: '2026-11-06 00:03', type: 'slack' },
      { time: '2026-11-06 01:56', type: 'flood', speed: 0.43, direction: 272 },
      { time: '2026-11-06 03:53', type: 'slack' },
    ] as const;

    it.each([
      { offset: 0, limit: 50, expected: events, next: undefined },
      { offset: 1, limit: 1, expected: [events[1]], next: 2 },
      { offset: 2, limit: 1, expected: [events[2]], next: null },
      { offset: 3, limit: 1, expected: [], next: null },
    ])(
      'returns events with a fallback notice at offset $offset',
      async ({ offset, limit, expected, next }) => {
        const http = installCoopsFake((endpoint) =>
          Response.json(
            endpoint === 'catalog' ? { stations: [] } : { current_predictions: { cp: eventRows } },
          ),
        );
        try {
          const result = await runToolContract(noaaMarineGetCurrents, { ...input, offset, limit });
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toMatchObject({
            bin: 1,
            depth: 5,
            events: expected,
            predictions: [],
            notice: expect.stringContaining('bin 1 has no 6-minute curve'),
          });
          if (next !== undefined) {
            expect(result.structuredContent).toMatchObject({
              rows_matched: 3,
              rows_returned: expected.length,
              next_offset: next,
            });
          } else {
            expect(result.structuredContent).not.toHaveProperty('rows_matched');
          }
          expect(result.content[0]).toMatchObject({
            text: expect.stringContaining(
              expected.length ? '**Events**' : '**Events:** none returned.',
            ),
          });
          expect(result.content).toContainEqual(
            expect.objectContaining({
              text: expect.stringContaining('bin 1 has no 6-minute curve'),
            }),
          );
          for (const event of expected) {
            expect(result.content[0]).toMatchObject({
              text: expect.stringContaining(`${event.time}: ${event.type}`),
            });
          }
          expect(callsTo(http, 'data').map((url) => url.searchParams.get('interval'))).toEqual([
            '6',
          ]);
        } finally {
          http.restore();
        }
      },
    );

    it.each([
      {
        interval: '6min' as const,
        end_date: '20260201',
        upstreamInterval: '6',
      },
      {
        interval: 'MAX_SLACK' as const,
        end_date: '20270101',
        upstreamInterval: 'MAX_SLACK',
      },
    ])(
      'allows the $interval date span at the limit',
      async ({ interval, end_date, upstreamInterval }) => {
        const http = installCoopsFake((endpoint) =>
          Response.json(
            endpoint === 'catalog'
              ? { stations: [] }
              : { current_predictions: { cp: interval === '6min' ? SIX_MIN_PREDS : eventRows } },
          ),
        );
        try {
          const result = await runToolContract(noaaMarineGetCurrents, {
            ...input,
            begin_date: '20260101',
            end_date,
            interval,
          });
          expect(result.isError).toBeFalsy();
          expect(callsTo(http, 'data').map((url) => url.searchParams.get('interval'))).toEqual([
            upstreamInterval,
          ]);
        } finally {
          http.restore();
        }
      },
    );

    it('rejects a 32-day 6-minute span before making any request', async () => {
      const http = installCoopsFake(() => Response.json({ stations: [] }));
      try {
        const result = await runToolContract(noaaMarineGetCurrents, {
          ...input,
          begin_date: '20260101',
          end_date: '20260202',
        });
        expect(http.calls).toHaveLength(0);
        expect(result.structuredContent).toMatchObject({
          error: {
            code: JsonRpcErrorCode.ValidationError,
            data: { reason: 'date_range_exceeded', max_days: 31 },
          },
        });
        expect(result.content[0]).toMatchObject({ text: expect.stringContaining('31 days') });
        expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Split') });
      } finally {
        http.restore();
      }
    });

    it.each([
      {
        message:
          ' Wrong Date: The requested begin/end date or range are not valid.  Range Limit Exceeded: The size limit for data retrieval for this product is 31 days ',
        code: JsonRpcErrorCode.ValidationError,
        reason: 'date_range_exceeded',
        data: { max_days: 31 },
        hint: 'Split',
      },
      {
        message: ' Wrong Station ID: Please submit a valid station ID ',
        code: JsonRpcErrorCode.NotFound,
        reason: 'station_not_found',
        data: {},
        hint: 'noaa_marine_find_stations',
      },
    ])('classifies a CO-OPS HTTP 400 as $reason', async ({ message, code, reason, data, hint }) => {
      const http = installCoopsFake((endpoint) =>
        endpoint === 'catalog'
          ? Response.json({ stations: [] })
          : Response.json({ error: { message } }, { status: 400 }),
      );
      try {
        const result = await runToolContract(noaaMarineGetCurrents, input);
        expect(callsTo(http, 'data')).toHaveLength(1);
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          error: { code, data: { ...data, reason } },
        });
        expect(result.content[0]).toMatchObject({ text: expect.stringContaining(hint) });
      } finally {
        http.restore();
      }
    });
  });

  it('returns MAX_SLACK events with flood, slack, and ebb types', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({ events: MAX_SLACK_EVENTS, stationName: 'Admiralty Inlet' });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(result.station_id).toBe('ACT4176');
    expect(result.station_name).toBe('Admiralty Inlet');
    expect(result.events).toHaveLength(3);

    const flood = result.events!.find((e) => e.type === 'flood');
    expect(flood).toBeDefined();
    expect(flood!.speed).toBe(1.8);
    expect(flood!.direction).toBe(90);

    const slack = result.events!.find((e) => e.type === 'slack');
    expect(slack).toBeDefined();

    const ebb = result.events!.find((e) => e.type === 'ebb');
    expect(ebb).toBeDefined();
    expect(ebb!.speed).toBe(2.1); // absolute value applied
    expect(ebb!.direction).toBe(270);
  });

  it('keeps a mean bearing of exactly 0° rather than dropping it as absent', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({
      events: [{ ...MAX_SLACK_EVENTS[0]!, meanFloodDir: 0 }],
      stationName: 'Due North',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(result.events![0]!.direction).toBe(0);
  });

  // --- #19: the metric speed unit is cm/s on every surface ---

  it('names metric current speeds cm/s on both consumption surfaces', async () => {
    await mockCurrents({ events: MAX_SLACK_EVENTS, stationName: 'Admiralty Inlet' });

    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
      units: 'metric',
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Record<string, unknown>).units).toBe('metric');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('cm/s');
    // The 100×-off label the metric path used to render.
    expect(text).not.toMatch(/\d m\/s/);
  });

  it('leaves english current speeds labelled in knots', async () => {
    await mockCurrents({ events: MAX_SLACK_EVENTS, stationName: 'Admiralty Inlet' });

    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
    });

    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('1.8 kt');
    expect(text).not.toContain('cm/s');
  });

  // --- #19: 6-minute rows carry the flood/ebb sense and a derived mean bearing ---

  it('derives the 6-minute bearing from the velocity sign and keeps the sense in type', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({ predictions: SIX_MIN_PREDS, stationName: 'Admiralty Inlet' });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT1616',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(result.predictions).toHaveLength(3);
    // Positive velocity → flood, and the station's mean flood direction.
    expect(result.predictions![0]).toMatchObject({
      time: '2025-01-15 06:00',
      type: 'flood',
      speed: 1.73,
      direction: 37,
    });
    // Negative velocity → ebb, mean ebb direction, and speed stays a non-negative magnitude.
    expect(result.predictions![1]).toMatchObject({
      time: '2025-01-15 06:06',
      type: 'ebb',
      speed: 1.42,
      direction: 226,
    });
    // Exactly zero → slack, and no bearing is invented for it.
    expect(result.predictions![2]).toMatchObject({
      time: '2025-01-15 06:12',
      type: 'slack',
      speed: 0,
      direction: null,
    });
  });

  it('renders the 6-minute flow sense and cm/s on the text surface', async () => {
    await mockCurrents({ predictions: SIX_MIN_PREDS, stationName: 'Admiralty Inlet' });

    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'ACT1616',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
      units: 'metric',
    });

    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('flood');
    expect(text).toContain('ebb');
    expect(text).toContain('slack');
    expect(text).toContain('cm/s');
    expect(text).toContain('@37°');
    expect(text).toContain('@226°');
  });

  it('reports direction null when CO-OPS sends no mean bearing for the row', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({
      predictions: [
        { Time: '2025-01-15 06:00', Velocity_Major: 1.2, Bin: '1', Depth: null },
        { Time: '2025-01-15 06:06', Velocity_Major: -1.4, Bin: '1', Depth: null },
      ],
      stationName: 'Puget Sound Station',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'PUG1516',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    // #4: a bearing CO-OPS does not report stays null rather than becoming a fabricated 0.
    expect(result.predictions?.[0]?.direction).toBeNull();
    expect(result.predictions?.[1]?.direction).toBeNull();
    // The flow sense still survives, because it comes from the velocity, not the bearing.
    expect(result.predictions?.[0]?.type).toBe('flood');
    expect(result.predictions?.[1]?.type).toBe('ebb');
  });

  // --- #27: bin selection and the bin/depth echo ---

  it('passes an explicit bin to CO-OPS and echoes the bin and depth it answered with', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    const svc = await mockCurrents({
      events: MAX_SLACK_EVENTS.map((e) => ({ ...e, Bin: '10', Depth: '49' })),
      stationName: 'West Point, West of',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'PUG1515',
      begin_date: '20250115',
      end_date: '20250115',
      bin: 10,
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(svc.fetchCurrentPredictions).toHaveBeenCalledWith(
      expect.objectContaining({ bin: 10 }),
      ctx,
    );
    expect(result.bin).toBe(10);
    expect(result.depth).toBe(49);
  });

  it('echoes bin and depth for the default bin when no bin was requested', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    const svc = await mockCurrents({
      events: MAX_SLACK_EVENTS.map((e) => ({ ...e, Bin: '15', Depth: '16' })),
      stationName: 'West Point, West of',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'PUG1515',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(svc.fetchCurrentPredictions).toHaveBeenCalledWith(
      expect.not.objectContaining({ bin: expect.anything() }),
      ctx,
    );
    expect(result.bin).toBe(15);
    expect(result.depth).toBe(16);
  });

  it('reports a null depth when CO-OPS publishes none for the bin', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({
      events: MAX_SLACK_EVENTS.map((e) => ({ ...e, Depth: null })),
      stationName: 'Admiralty Inlet',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    expect(result.bin).toBe(1);
    expect(result.depth).toBeNull();
  });

  it('renders the bin and its depth in the header, labelled in the requested units', async () => {
    await mockCurrents({
      events: MAX_SLACK_EVENTS.map((e) => ({ ...e, Bin: '15', Depth: '16' })),
      stationName: 'West Point, West of',
    });
    const english = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'PUG1515',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const englishText = english.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(englishText).toContain('Bin:** 15');
    expect(englishText).toContain('16 ft');

    vi.restoreAllMocks();
    setupCoops();
    await mockCurrents({
      events: MAX_SLACK_EVENTS.map((e) => ({ ...e, Bin: '15', Depth: '4.9' })),
      stationName: 'West Point, West of',
    });
    const metric = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'PUG1515',
      begin_date: '20250115',
      end_date: '20250115',
      units: 'metric',
    });
    const metricText = metric.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(metricText).toContain('4.9 m');
  });

  it("reports an unavailable bin with the station's real bins in the recovery", async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchCurrentPredictions').mockRejectedValue(
      new CoopsBodyError(
        'bin_unavailable',
        'CO-OPS error: Available bin number of PUG1515: 15, 10, 1, ',
        { availableBins: [15, 10, 1] },
      ),
    );

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'PUG1515',
      begin_date: '20250115',
      end_date: '20250115',
      bin: 99,
    });
    const err = await Promise.resolve(noaaMarineGetCurrents.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: { reason: 'bin_unavailable' },
    });
    const hint = (err as { data: { recovery?: { hint?: string } } }).data.recovery?.hint ?? '';
    // The whole list in CO-OPS's own order — asserting the bins separately would let "15"
    // alone satisfy a check for bin 1.
    expect(hint).toContain('bins 15, 10, 1');
  });

  // --- #26: a weak-and-variable answer is a success carrying CO-OPS's own wording ---

  it('returns an empty MAX_SLACK list plus a disclosure when currents are weak and variable', async () => {
    await mockCurrents({
      events: [],
      statement: 'Currents are weak and variable',
      stationName: 'Bainbridge Island',
    });

    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'PUG1506',
      begin_date: '20250115',
      end_date: '20250115',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.events).toEqual([]);
    expect(structured.notice).toContain('Currents are weak and variable');
    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('Currents are weak and variable');
  });

  it('returns an empty 6-minute list plus the same disclosure', async () => {
    await mockCurrents({
      predictions: [],
      statement: 'Currents are weak and variable',
      stationName: 'Bainbridge Island',
    });

    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'PUG1506',
      begin_date: '20250115',
      end_date: '20250115',
      interval: '6min',
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    expect(structured.predictions).toEqual([]);
    expect(structured.notice).toContain('Currents are weak and variable');
  });

  it('reports a coverage statement as predictions_unavailable rather than an unknown station', async () => {
    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([
      { id: 'PCT1676', name: 'Bahia de Banderas', lat: 20.65, lng: -105.25, currbin: 1, type: 'S' },
    ] as never);
    vi.spyOn(svc, 'fetchCurrentPredictions').mockRejectedValue(
      new CoopsBodyError(
        'predictions_unavailable',
        'CO-OPS error: Currents predictions are not available from the requested station.',
      ),
    );

    // Through the contract runner, which fills the declared recovery as production does.
    const result = await runToolContract(noaaMarineGetCurrents, {
      station_id: 'PCT1676',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const error = (
      result.structuredContent as {
        error: { message: string; data?: { reason?: string; recovery?: { hint?: string } } };
      }
    ).error;

    expect(result.isError).toBe(true);
    expect(error.data?.reason).toBe('predictions_unavailable');
    expect(error.message).toBe(
      'CO-OPS publishes no current predictions for station PCT1676, though it is in the current-predictions catalog.',
    );
    // The ID came from the discovery tool, so the recovery points at another station rather
    // than sending the caller back to re-verify this one.
    expect(error.data?.recovery?.hint).toBe(
      'Try the next nearest current station from noaa_marine_find_stations, preferring one whose bins[] report a harmonic prediction_class.',
    );
  });

  // --- The coverage sentence also answers an ID CO-OPS does not know; the catalog separates them ---

  describe('"not available" answer for a station the catalog may not list', () => {
    const NOT_AVAILABLE = {
      error: { message: 'Currents predictions are not available from the requested station.' },
    };

    it('reports an ID the read catalog does not list as station_not_found', async () => {
      const http = installCoopsFake((endpoint) =>
        Response.json(
          endpoint === 'catalog'
            ? { stations: [{ id: 'ACT4176', name: 'Admiralty Inlet', lat: 48.15, lng: -122.75 }] }
            : NOT_AVAILABLE,
        ),
      );
      try {
        const result = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'XQZ1234',
          begin_date: '20261205',
          end_date: '20261206',
        });
        const { error } = result.structuredContent as {
          error: {
            code: number;
            message: string;
            data?: { reason?: string; recovery?: { hint?: string } };
          };
        };
        const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

        expect(callsTo(http, 'data')).toHaveLength(1);
        expect(error.code).toBe(JsonRpcErrorCode.NotFound);
        expect(error.data?.reason).toBe('station_not_found');
        expect(error.message).not.toContain('is in the current-predictions catalog');
        expect(error.message).toContain('XQZ1234');
        expect(error.data?.recovery?.hint).toContain(
          'noaa_marine_find_stations with types=["current"]',
        );
        expect(text).toContain('(reason station_not_found');
      } finally {
        http.restore();
      }
    });

    it('keeps predictions_unavailable for a cataloged ID sent in another letter case', async () => {
      // `pct1676` resolves to the cataloged weak-and-variable station `PCT1676` before calling
      // CO-OPS, so it is reported as `predictions_unavailable`, not an unknown ID.
      const http = installCoopsFake((endpoint) =>
        Response.json(
          endpoint === 'catalog'
            ? {
                stations: [
                  {
                    id: 'PCT1676',
                    name: 'Elliott Bay entrance',
                    lat: 47.612,
                    lng: -122.40717,
                    currbin: 1,
                    type: 'W',
                  },
                ],
              }
            : NOT_AVAILABLE,
        ),
      );
      try {
        const result = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'pct1676',
          begin_date: '20261205',
          end_date: '20261206',
        });
        const { error } = result.structuredContent as {
          error: { message: string; data?: { reason?: string } };
        };

        expect(callsTo(http, 'data')[0]?.searchParams.get('station')).toBe('PCT1676');
        expect(error.data?.reason).toBe('predictions_unavailable');
        expect(error.message).toBe(
          'CO-OPS publishes no current predictions for station PCT1676, though it is in the current-predictions catalog.',
        );
      } finally {
        http.restore();
      }
    });

    it('keeps predictions_unavailable when the catalog could not be read, without claiming the station is in it', async () => {
      const { getCoopsService } = await import('@/services/coops/coops-service.js');
      vi.spyOn(getCoopsService(), 'getStations').mockRejectedValue(new Error('catalog down'));
      const http = installCoopsFake(() => Response.json(NOT_AVAILABLE));
      try {
        const result = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'PCT1676',
          begin_date: '20261205',
          end_date: '20261206',
        });
        const { error } = result.structuredContent as {
          error: { message: string; data?: { reason?: string } };
        };

        expect(callsTo(http, 'data')).toHaveLength(1);
        expect(error.data?.reason).toBe('predictions_unavailable');
        expect(error.message).toBe('CO-OPS publishes no current predictions for station PCT1676.');
      } finally {
        http.restore();
      }
    });
  });

  it('still serves a subordinate current station its normal MAX_SLACK series', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    await mockCurrents({ events: MAX_SLACK_EVENTS, stationName: 'Subordinate Passage' }, [
      { id: 'ACT8851', name: 'Subordinate Passage', lat: 40, lng: -73, type: 'S' },
    ]);

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT8851',
      begin_date: '20250115',
      end_date: '20250115',
    });
    const result = await noaaMarineGetCurrents.handler(input, ctx);

    // Unlike a subordinate tide station, a subordinate current station publishes the full series.
    expect(result.events).toHaveLength(3);
  });

  it('throws ctx.fail("date_range_exceeded") for range > 365 days', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });
    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20230101',
      end_date: '20250101',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'date_range_exceeded' },
    });
  });

  it('throws ctx.fail("invalid_date_range") for an impossible calendar date, without calling CO-OPS', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    const fetchSpy = vi
      .spyOn(svc, 'fetchCurrentPredictions')
      .mockResolvedValue({ events: [], stationName: 'x' });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250231', // Feb 31 — does not exist
      end_date: '20250302',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("invalid_date_range") for a reversed range, without calling CO-OPS', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    const fetchSpy = vi
      .spyOn(svc, 'fetchCurrentPredictions')
      .mockResolvedValue({ events: [], stationName: 'x' });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250110',
      end_date: '20250101', // before begin_date
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_date_range' },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('throws ctx.fail("station_not_found") on an unclassifiable CO-OPS rejection', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as any);
    // CO-OPS returns HTTP 400 for invalid station IDs — simulate with McpError + status
    vi.spyOn(svc, 'fetchCurrentPredictions').mockRejectedValue(
      new McpError(JsonRpcErrorCode.InvalidParams, 'CO-OPS fetch failed', { status: 400 }),
    );

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'XQZ1234',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'station_not_found' },
    });
  });

  it('throws ctx.fail("no_predictions") when events array is empty', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchCurrentPredictions').mockResolvedValue({
      events: [],
      stationName: 'Quiet',
    });

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT0000',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_predictions' },
    });
  });

  it('throws ctx.fail("no_predictions") on CoopsBodyError with no_predictions reason', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchCurrentPredictions').mockRejectedValue(
      new CoopsBodyError('no_predictions', 'CO-OPS error: No Predictions data was found.'),
    );

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'ACT4176',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_predictions' },
    });
  });

  it('throws ctx.fail("station_not_found") on CoopsBodyError with station_error reason', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetCurrents.errors });

    const { getCoopsService } = await import('@/services/coops/coops-service.js');
    const svc = getCoopsService();
    vi.spyOn(svc, 'getStations').mockResolvedValue([] as never);
    vi.spyOn(svc, 'fetchCurrentPredictions').mockRejectedValue(
      new CoopsBodyError('station_error', 'CO-OPS error: Wrong Station ID.'),
    );

    const input = noaaMarineGetCurrents.input.parse({
      station_id: 'XQZ1234',
      begin_date: '20250115',
      end_date: '20250115',
    });
    await expect(noaaMarineGetCurrents.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'station_not_found' },
    });
  });

  // --- #18 / #49: both intervals page limit rows from offset, disclosed on both surfaces ---

  describe('paging', () => {
    /** 6-minute current rows at their real width. */
    function sixMin(count: number): Record<string, unknown>[] {
      return Array.from({ length: count }, (_, i) => {
        const minutes = i * 6;
        const day = String(15 + Math.floor(minutes / 1440)).padStart(2, '0');
        const hour = String(Math.floor((minutes % 1440) / 60)).padStart(2, '0');
        const minute = String(minutes % 60).padStart(2, '0');
        return {
          Bin: '15',
          Depth: '16',
          meanEbbDir: 341,
          meanFloodDir: 234,
          Time: `2025-01-${day} ${hour}:${minute}`,
          Velocity_Major: Number((Math.sin((i + 1) / 20) * 2.317).toFixed(3)),
        };
      });
    }

    /** A full day of max/slack events — the regression pin for the unpaged event view. */
    const FULL_DAY_EVENTS = (
      [
        ['2025-01-15 02:47', 'slack water', 0],
        ['2025-01-15 06:30', 'max flood', 1.8],
        ['2025-01-15 09:15', 'slack water', 0],
        ['2025-01-15 12:45', 'max ebb', -2.1],
        ['2025-01-15 15:52', 'slack water', 0],
        ['2025-01-15 19:04', 'max flood', 2.2],
        ['2025-01-15 22:11', 'slack water', 0],
        ['2025-01-15 23:58', 'max ebb', -1.6],
      ] as [string, string, number][]
    ).map(([Time, Type, Velocity_Major]) => ({
      Bin: '15',
      Depth: '16',
      meanEbbDir: 341,
      meanFloodDir: 234,
      Time,
      Type,
      Velocity_Major,
    }));

    it('returns a MAX_SLACK day of fewer than 50 events exactly as the unpaged output, with no disclosure', async () => {
      await mockCurrents({ events: FULL_DAY_EVENTS, stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250115',
        station_id: 'ACT1616',
      });

      // Captured against the pre-paging tool for this exact fixture.
      expect(JSON.stringify(result.structuredContent)).toBe(
        '{"station_id":"ACT1616","station_name":"Admiralty Inlet","units":"english","bin":15,"depth":16,"events":[{"time":"2025-01-15 02:47","type":"slack"},{"time":"2025-01-15 06:30","type":"flood","speed":1.8,"direction":234},{"time":"2025-01-15 09:15","type":"slack"},{"time":"2025-01-15 12:45","type":"ebb","speed":2.1,"direction":341},{"time":"2025-01-15 15:52","type":"slack"},{"time":"2025-01-15 19:04","type":"flood","speed":2.2,"direction":234},{"time":"2025-01-15 22:11","type":"slack"},{"time":"2025-01-15 23:58","type":"ebb","speed":1.6,"direction":341}]}',
      );
      expect(result.content).toHaveLength(1);
      expect(result.content.map((b) => (b as { text?: string }).text ?? '').join('')).toBe(
        '## Tidal Currents — Admiralty Inlet (ACT1616)\n**Units:** english (speed in kt) · **Bin:** 15 · **Depth:** 16 ft\n\n**Events** (8 max/slack events):\n2025-01-15 02:47: slack\n2025-01-15 06:30: flood 1.8 kt @234°\n2025-01-15 09:15: slack\n2025-01-15 12:45: ebb 2.1 kt @341°\n2025-01-15 15:52: slack\n2025-01-15 19:04: flood 2.2 kt @234°\n2025-01-15 22:11: slack\n2025-01-15 23:58: ebb 1.6 kt @341°',
      );
    });

    /** The same eight-event daily pattern repeated across `days`, as a long-range event series. */
    function maxSlackDays(days: number): Record<string, unknown>[] {
      const rows: Record<string, unknown>[] = [];
      for (let d = 0; d < days; d += 1) {
        const date = new Date(Date.UTC(2025, 0, 1 + d)).toISOString().slice(0, 10);
        for (const event of FULL_DAY_EVENTS) {
          rows.push({ ...event, Time: `${date} ${event.Time.slice(11)}` });
        }
      }
      return rows;
    }

    it('pages a long MAX_SLACK range at the default of 50 events and discloses the accounting', async () => {
      const rows = maxSlackDays(365);
      await mockCurrents({ events: rows, stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250101',
        end_date: '20251231',
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as {
        events: { time: string }[];
        next_offset?: number | null;
        notice?: string;
        rows_matched?: number;
        rows_returned?: number;
        truncated?: boolean;
      };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      expect(structured.rows_matched).toBe(2920);
      expect(structured.truncated).toBe(true);
      expect(structured.rows_returned).toBe(50);
      expect(structured.events).toHaveLength(50);
      expect(structured.next_offset).toBe(50);
      expect(structured.notice).toBe(
        'This page carries events 1–50 of 2920. Call again with offset=50 for the next page.',
      );
      // Every event on the page reaches the text surface too — no head slice.
      for (const e of structured.events) expect(text).toContain(e.time);
      expect(text).toContain('offset=50');
    });

    it('walks a long MAX_SLACK range to the empty page and reassembles every event', async () => {
      const rows = maxSlackDays(365);
      await mockCurrents({ events: rows, stationName: 'Admiralty Inlet' });
      const times: string[] = [];
      let offset: number | null = 0;
      let pages = 0;

      while (offset !== null) {
        const result = await runToolContract(noaaMarineGetCurrents, {
          begin_date: '20250101',
          end_date: '20251231',
          limit: 500,
          offset,
          station_id: 'ACT1616',
        });
        const structured = result.structuredContent as {
          events: { time: string }[];
          next_offset?: number | null;
        };
        times.push(...structured.events.map((e) => e.time));
        pages += 1;
        expect(structured.next_offset).toBe(pages === 6 ? null : offset + 500);
        offset = structured.next_offset ?? null;
        expect(pages).toBeLessThanOrEqual(6);
      }

      expect(times).toEqual(rows.map((r) => r.Time as string));

      const past = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250101',
        end_date: '20251231',
        offset: rows.length,
        station_id: 'ACT1616',
      });
      const pastStructured = past.structuredContent as Record<string, unknown>;
      expect(past.isError).toBeFalsy();
      expect(pastStructured.events).toEqual([]);
      expect(pastStructured.next_offset).toBeNull();
      expect(pastStructured.truncated).toBe(false);
    });

    it('lets limit lower the MAX_SLACK page and keeps the bin echo on it', async () => {
      await mockCurrents({ events: maxSlackDays(365), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250101',
        end_date: '20251231',
        limit: 4,
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.events).toHaveLength(4);
      expect(structured.next_offset).toBe(4);
      // The bin is a property of the response, not of the page.
      expect(structured.bin).toBe(15);
      expect(structured.depth).toBe(16);
    });

    it('returns a 6-minute range of exactly the default 50 rows whole, with no paging disclosure', async () => {
      await mockCurrents({ predictions: sixMin(50), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250115',
        interval: '6min',
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(50);
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('rows_matched');
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('notice');
    });

    it('pages a 6-minute range of 51 rows, leaving one row at offset 50', async () => {
      await mockCurrents({ predictions: sixMin(51), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250115',
        interval: '6min',
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(50);
      expect(structured).toMatchObject({ next_offset: 50, rows_matched: 51, truncated: true });
    });

    it('bounds a long 6-minute range and renders exactly the page, with no head slice', async () => {
      const rows = sixMin(720);
      await mockCurrents({ predictions: rows, stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250117',
        interval: '6min',
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as {
        predictions: { time: string }[];
        rows_matched?: number;
        truncated?: boolean;
      };
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      expect(structured.rows_matched).toBe(720);
      expect(structured.truncated).toBe(true);
      expect(structured.predictions).toHaveLength(50);
      for (const p of structured.predictions) expect(text).toContain(p.time);
      expect(text).not.toContain('more');
      expect(text).toContain('offset');
    });

    it('walks first page to empty page and reassembles the whole 6-minute curve', async () => {
      const rows = sixMin(720);
      await mockCurrents({ predictions: rows, stationName: 'Admiralty Inlet' });
      const times: string[] = [];
      let offset: number | null = 0;
      let pages = 0;

      while (offset !== null) {
        const result = await runToolContract(noaaMarineGetCurrents, {
          begin_date: '20250115',
          end_date: '20250117',
          interval: '6min',
          offset,
          station_id: 'ACT1616',
        });
        const structured = result.structuredContent as {
          next_offset?: number | null;
          predictions: { time: string }[];
        };
        times.push(...structured.predictions.map((p) => p.time));
        pages += 1;
        offset = structured.next_offset ?? null;
        expect(pages).toBeLessThan(40);
      }

      expect(pages).toBeGreaterThanOrEqual(3);
      expect(times).toEqual(rows.map((r) => r.Time as string));

      const past = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250117',
        interval: '6min',
        offset: 720,
        station_id: 'ACT1616',
      });
      const pastStructured = past.structuredContent as Record<string, unknown>;
      expect(past.isError).toBeFalsy();
      expect(pastStructured.predictions).toEqual([]);
      expect(pastStructured.next_offset).toBeNull();
      expect(pastStructured.truncated).toBe(false);
    });

    it('keeps the bin echo, flow sense, and bearing on a paged row', async () => {
      await mockCurrents({ predictions: sixMin(720), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250117',
        interval: '6min',
        // The fixture's first ebb is row 63, so the page has to reach past it.
        limit: 100,
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as {
        bin: number | null;
        depth: number | null;
        predictions: { direction: number | null; speed: number; type: string }[];
      };

      expect(structured.bin).toBe(15);
      expect(structured.depth).toBe(16);
      expect(structured.predictions.find((p) => p.type === 'flood')?.direction).toBe(234);
      expect(structured.predictions.find((p) => p.type === 'ebb')?.direction).toBe(341);
    });

    it('lets limit lower the 6-minute page', async () => {
      await mockCurrents({ predictions: sixMin(720), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250117',
        interval: '6min',
        limit: 6,
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.predictions).toHaveLength(6);
      expect(structured.next_offset).toBe(6);
    });

    it('clamps limit 1001 on the 6-minute curve to 1,000 rows, the clamp leading the page notice', async () => {
      await mockCurrents({ predictions: sixMin(1200), stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250119',
        interval: '6min',
        limit: 1001,
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;
      const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

      expect(structured.predictions).toHaveLength(1000);
      expect(structured).toMatchObject({ next_offset: 1000, rows_matched: 1200 });
      const notice =
        'Requested limit 1001; applied limit 1000, the per-call cap. This page carries predictions 1–1000 of 1200. Call again with offset=1000 for the next page.';
      expect(structured.notice).toBe(notice);
      expect(text).toContain(notice);
    });

    it('names a clamp on a MAX_SLACK range that fits the capped page whole', async () => {
      await mockCurrents({ events: FULL_DAY_EVENTS, stationName: 'Admiralty Inlet' });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250115',
        limit: 1001,
        station_id: 'ACT1616',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.events).toHaveLength(8);
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured.notice).toBe('Requested limit 1001; applied limit 1000, the per-call cap.');
    });

    it('puts the clamp ahead of a CO-OPS statement in the one notice', async () => {
      await mockCurrents({
        events: [],
        statement: 'Currents are weak and variable',
        stationName: 'Bainbridge Island',
      });
      const result = await runToolContract(noaaMarineGetCurrents, {
        begin_date: '20250115',
        end_date: '20250115',
        limit: 2000,
        station_id: 'PUG1506',
      });
      const structured = result.structuredContent as Record<string, unknown>;

      expect(structured.events).toEqual([]);
      expect(structured.notice).toBe(
        'Requested limit 2000; applied limit 1000, the per-call cap. CO-OPS returned a statement instead of current predictions for station PUG1506: "Currents are weak and variable".',
      );
    });

    it('describes paging by count, with no response-size budget anywhere on the surface', () => {
      const surface = JSON.stringify([
        noaaMarineGetCurrents.description,
        z.toJSONSchema(noaaMarineGetCurrents.input, { io: 'input' }),
        z.toJSONSchema(noaaMarineGetCurrents.output),
        z.toJSONSchema(z.object(noaaMarineGetCurrents.enrichment ?? {})),
      ]);

      expect(surface).not.toMatch(/budget|response size|fits? one response|largest page|byte/i);
    });

    it('advertises limit with its default and no maximum, and offset with no maximum', () => {
      const schema = z.toJSONSchema(noaaMarineGetCurrents.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.limit).toMatchObject({ default: 50, minimum: 1, multipleOf: 1 });
      expect(schema.properties.limit).not.toHaveProperty('maximum');
      expect(schema.properties.limit!.description).toContain(
        'Default 50; a larger value returns at most 1,000 and says so.',
      );
      expect(schema.properties.offset).toMatchObject({ default: 0, minimum: 0, multipleOf: 1 });
      expect(schema.properties.offset).not.toHaveProperty('maximum');
    });
  });

  it('format renders station name and event entries', () => {
    const output = {
      station_id: 'ACT4176',
      station_name: 'Admiralty Inlet',
      units: 'english',
      bin: 1,
      depth: 16,
      events: [
        { time: '2025-01-15 06:30', type: 'flood' as const, speed: 1.8, direction: 90 },
        { time: '2025-01-15 09:15', type: 'slack' as const },
      ],
    };
    const blocks = noaaMarineGetCurrents.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('ACT4176');
    expect(text).toContain('Admiralty Inlet');
    expect(text).toContain('flood');
    expect(text).toContain('1.8');
  });

  // --- #71: autumn DST clock-back notice on 6min curves ---

  describe('autumn DST clock-back notice (#71)', () => {
    const loadFixture = <T = Record<string, unknown>>(name: string): T =>
      JSON.parse(
        readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
      ) as T;

    const PUG1515_AUTUMN_6 = loadFixture('pug1515-20271107-currents-6-lst-ldt.json');
    const PUG1515_RECORD = loadFixture('mdapi-station-pug1515.json');

    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('emits the autumn notice on PUG1515 6min curve (lst_ldt) across pages and reads bare stations/PUG1515.json once', async () => {
      const http = installCoopsFake((endpoint) => {
        if (endpoint === 'catalog') {
          return Response.json({
            stations: [{ id: 'PUG1515', name: 'West Point, West of', lat: 47.66, lng: -122.44 }],
          });
        }
        if (endpoint === 'station') return Response.json(PUG1515_RECORD);
        return Response.json(PUG1515_AUTUMN_6);
      });
      onTestFinished(() => http.restore());

      const whole = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1515',
        begin_date: '2027-11-07',
        end_date: '2027-11-07',
        interval: '6min',
        limit: 300,
      });
      const structured = whole.structuredContent as Record<string, unknown>;
      expect(structured.predictions).toHaveLength(240);
      expect(structured.notice).toContain('2027-11-07');
      expect(structured.notice).toContain('01:00');
      expect(structured.notice).toContain('gmt');
      expect(structured.notice).not.toContain('if this station keeps daylight time');
      expect(textOf(whole)).toContain('2027-11-07');

      const pastEnd = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1515',
        begin_date: '2027-11-07',
        end_date: '2027-11-07',
        interval: '6min',
        offset: 500,
      });
      expect((pastEnd.structuredContent as Record<string, unknown>).notice).toContain('2027-11-07');

      const stationCalls = callsTo(http, 'station');
      expect(stationCalls).toHaveLength(1);
      expect(stationCalls[0]!.pathname).toBe('/mdapi/prod/webapi/stations/PUG1515.json');
      expect(stationCalls[0]!.searchParams.has('expand')).toBe(false);
    });

    it('skips the notice when observedst is false and uses conditional wording on station read failure', async () => {
      let mode: 'false' | 'error' = 'false';
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'catalog') return Response.json({ stations: [] });
        if (endpoint === 'station') {
          if (mode === 'error') return new Response('down', { status: 503 });
          const id = url.pathname.split('/').pop()!.replace('.json', '');
          return Response.json({ count: 1, stations: [{ id, observedst: false }] });
        }
        return Response.json(PUG1515_AUTUMN_6);
      });
      onTestFinished(() => http.restore());

      const noDst = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'HAI1101',
        begin_date: '2027-11-07',
        end_date: '2027-11-07',
        interval: '6min',
        limit: 300,
      });
      expect(noDst.structuredContent).not.toHaveProperty('notice');

      mode = 'error';
      const failed = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1515',
        begin_date: '2027-11-07',
        end_date: '2027-11-07',
        interval: '6min',
        limit: 300,
      });
      expect(failed.isError).toBeFalsy();
      expect((failed.structuredContent as Record<string, unknown>).notice).toContain(
        'if this station keeps daylight time',
      );
    });

    it('emits no DST notice and makes no station read on 6min events[] fallback, MAX_SLACK, gmt, or lst', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'catalog') return Response.json({ stations: [] });
        if (endpoint === 'station') throw new Error(`Unexpected station read: ${url}`);
        if (
          url.searchParams.get('station') === 'SUB1111' ||
          url.searchParams.get('interval') === 'MAX_SLACK'
        ) {
          return Response.json({
            current_predictions: {
              cp: [
                {
                  Type: 'flood',
                  Time: '2027-11-07 06:00',
                  Velocity_Major: 1.2,
                  meanFloodDir: 234,
                  meanEbbDir: 341,
                  Bin: '1',
                  Depth: '16',
                },
              ],
            },
          });
        }
        return Response.json(PUG1515_AUTUMN_6);
      });
      onTestFinished(() => http.restore());

      // Subordinate 6min fallback to events[] gets fallback notice only, no DST notice
      const fallback = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'SUB1111',
        begin_date: '2027-11-07',
        end_date: '2027-11-07',
        interval: '6min',
      });
      const fallbackNotice = String((fallback.structuredContent as Record<string, unknown>).notice);
      expect(fallbackNotice).toContain('no 6-minute curve');
      expect(fallbackNotice).not.toContain('01:00');

      for (const args of [
        {
          station_id: 'PUG1515',
          begin_date: '2027-11-07',
          end_date: '2027-11-07',
          interval: 'MAX_SLACK',
        },
        {
          station_id: 'PUG1515',
          begin_date: '2027-11-07',
          end_date: '2027-11-07',
          interval: '6min',
          time_zone: 'gmt',
          limit: 300,
        },
        {
          station_id: 'PUG1515',
          begin_date: '2027-11-07',
          end_date: '2027-11-07',
          interval: '6min',
          time_zone: 'lst',
          limit: 300,
        },
      ] as const) {
        const res = await runToolContract(noaaMarineGetCurrents, args);
        expect(res.isError).toBeFalsy();
        expect(res.structuredContent).not.toHaveProperty('notice');
      }
      expect(callsTo(http, 'station')).toHaveLength(0);
    });
  });

  // --- #79: observed CO-OPS current meters (`series: "observed"`) ---

  describe('observed CO-OPS current meters (#79)', () => {
    const loadFixtureText = (name: string) =>
      readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');

    const CB_ENGLISH_GMT = loadFixtureText('currents-cb0102-bin4-english-gmt.json');
    const CB_METRIC_GMT = loadFixtureText('currents-cb0102-bin4-metric-gmt.json');
    const CB_ENGLISH_LSTLDT = loadFixtureText('currents-cb0102-bin4-english-lstldt.json');
    const PUG_BIN33 = loadFixtureText('currents-PUG1701-bin33-20170501.json');
    const ERR_BIN999 = loadFixtureText('currents-cb0102-bin999.json');
    const ERR_PUG_NOBIN = loadFixtureText('currents-PUG1701-nobin.json');
    const ERR_PRODUCT_NOT_OFFERED = loadFixtureText('currents-cb0102-empty-20240101.json');
    const ERR_9447130 = loadFixtureText('currents-9447130.json');
    const ERR_ZZ9999 = loadFixtureText('currents-zz9999.json');
    const MDAPI_CB0102 = loadFixtureText('mdapi-cb0102-expanded.json');
    const MDAPI_PUG1701 = loadFixtureText('mdapi-PUG1701-expanded.json');
    const MDAPI_ACT4176 = loadFixtureText('mdapi-ACT4176-expanded.json');
    const MDAPI_SFB1201 = loadFixtureText('mdapi-SFB1201-expanded.json');
    const MI0101_LSTLDT = loadFixtureText('currents-mi0101-bin4-english-lstldt.json');
    const CB0102_PREDS = loadFixtureText('currents-predictions-cb0102-20261226.json');

    const textOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
      result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

    it('advertises series with default "predicted" and enum ["predicted", "observed"] in JSON Schema', () => {
      const schema = z.toJSONSchema(noaaMarineGetCurrents.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.series).toMatchObject({
        default: 'predicted',
        enum: ['predicted', 'observed'],
      });
    });

    it('fetches cb0102 observed currents (english/gmt, omitted bin), pages all 239 rows oldest-first, and resolves 21.39 ft depth', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'data') {
          return new Response(CB_ENGLISH_GMT, {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (endpoint === 'station' && url.pathname.endsWith('/cb0102.json')) {
          return new Response(MDAPI_CB0102, {
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected ${endpoint}: ${url}`);
      });
      onTestFinished(() => http.restore());

      // Walk all 5 pages at default limit 50 (239 rows = 50+50+50+50+39).
      const allTimes: string[] = [];
      let offset: number | null = 0;
      let pages = 0;
      while (offset !== null) {
        const res = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'cb0102',
          begin_date: '2026-12-26',
          end_date: '2026-12-26',
          series: 'observed',
          time_zone: 'gmt',
          units: 'english',
          interval: 'MAX_SLACK', // ignored in observed mode
          offset,
        });
        expect(res.isError).toBeFalsy();
        const structured = res.structuredContent as {
          bin: number | null;
          depth: number | null;
          next_offset?: number | null;
          observations: { direction: number; speed: number; time: string }[];
          rows_matched?: number;
          station_name: string;
          units: string;
        };
        expect(structured.station_name).toBe('Cape Henry LB 2CH');
        expect(structured.bin).toBe(4);
        expect(structured.depth).toBe(21.39);
        expect(structured.units).toBe('english');
        expect(structured.rows_matched).toBe(239);
        expect(structured).not.toHaveProperty('events');
        expect(structured).not.toHaveProperty('predictions');

        const text = textOf(res);
        expect(text).toContain('**Bin:** 4 · **Depth:** 21.39 ft');
        expect(text).toContain('**Observed currents**');
        for (const row of structured.observations) {
          expect(text).toContain(`${row.time}: ${row.speed} kt @${row.direction}°`);
          allTimes.push(row.time);
        }

        pages += 1;
        offset = structured.next_offset ?? null;
      }

      expect(pages).toBe(5);
      expect(allTimes).toHaveLength(239);
      expect(allTimes[0]).toBe('2026-12-26 00:02');
      expect(allTimes.at(-1)).toBe('2026-12-26 23:56');

      // mdapi current-meter metadata was cached across all 5 pages (only 1 station request).
      const stationCalls = callsTo(http, 'station');
      expect(stationCalls).toHaveLength(1);
      expect(stationCalls[0]!.searchParams.get('expand')).toBe('deployments,bins');

      // datagetter received product=currents, omitted bin, and ignored interval.
      const dataCalls = callsTo(http, 'data');
      expect(dataCalls).toHaveLength(5);
      expect(dataCalls[0]!.searchParams.get('product')).toBe('currents');
      expect(dataCalls[0]!.searchParams.has('bin')).toBe(false);
      expect(dataCalls[0]!.searchParams.has('interval')).toBe(false);

      // Past-end offset returns empty page cleanly on both surfaces.
      const pastEnd = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
        time_zone: 'gmt',
        offset: 239,
      });
      expect(pastEnd.isError).toBeFalsy();
      expect(pastEnd.structuredContent).toMatchObject({
        observations: [],
        rows_matched: 239,
        rows_returned: 0,
        next_offset: null,
        truncated: false,
      });
      expect(textOf(pastEnd)).toContain('**Observed currents:** none returned.');
    });

    it('returns metric speeds (cm/s) and 6.52 m depth, honors lst_ldt, and returns depth: null for prior deployments', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'station') {
          return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
        }
        if (endpoint === 'data') {
          if (url.searchParams.get('units') === 'metric') {
            return new Response(CB_METRIC_GMT, {
              headers: { 'content-type': 'application/json' },
            });
          }
          return new Response(CB_ENGLISH_LSTLDT, {
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected ${endpoint}: ${url}`);
      });
      onTestFinished(() => http.restore());

      const metric = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
        time_zone: 'gmt',
        units: 'metric',
        bin: 4,
        limit: 300,
      });
      expect(metric.isError).toBeFalsy();
      expect(metric.structuredContent).toMatchObject({
        bin: 4,
        depth: 6.52,
        units: 'metric',
      });
      expect(
        (metric.structuredContent as { observations: { speed: number }[] }).observations[0]!.speed,
      ).toBe(6.4);
      expect(textOf(metric)).toContain('**Depth:** 6.52 m');
      expect(textOf(metric)).toContain('6.4 cm/s @284°');
      expect(callsTo(http, 'data')[0]!.searchParams.get('bin')).toBe('4');

      // lst_ldt returns local timestamps cleanly.
      const local = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
        time_zone: 'lst_ldt',
        bin: 4,
        limit: 300,
      });
      expect(
        (local.structuredContent as { observations: { time: string; speed: number }[] })
          .observations[0],
      ).toMatchObject({ time: '2026-12-26 00:02', speed: 0.123 });

      // Historical window (2020-08-01) precedes top-level deployment (2025-01-27) → depth: null.
      const historical = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2020-08-01',
        end_date: '2020-08-01',
        series: 'observed',
        time_zone: 'gmt',
        bin: 4,
      });
      expect(historical.isError).toBeFalsy();
      expect(historical.structuredContent).toMatchObject({ bin: 4, depth: null });
    });

    it('replaces literal "null" metadata.name on PUG1701 from mdapi, catalog fallback, or station_id', async () => {
      let mdapiMode: 'ok' | 'down' = 'ok';
      let catalogMode: 'ok' | 'empty' = 'ok';
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'data') {
          return new Response(PUG_BIN33, { headers: { 'content-type': 'application/json' } });
        }
        if (endpoint === 'station') {
          return mdapiMode === 'ok'
            ? new Response(MDAPI_PUG1701, { headers: { 'content-type': 'application/json' } })
            : new Response('down', { status: 503 });
        }
        if (endpoint === 'catalog') {
          const type = url.searchParams.get('type');
          if (catalogMode === 'ok' && type === 'currentpredictions') {
            return Response.json({
              stations: [
                {
                  id: 'PUG1701',
                  name: 'Deception Pass (Narrows)',
                  lat: 48.4062,
                  lng: -122.6431,
                  currbin: 33,
                  depth: 18,
                  type: 'H',
                },
              ],
            });
          }
          return Response.json({ stations: [] });
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      onTestFinished(() => http.restore());

      // Case 1: mdapi supplies real name + 17.59 ft depth (0 catalog fetches).
      const fromMdapi = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1701',
        begin_date: '2017-05-01',
        end_date: '2017-05-01',
        series: 'observed',
        time_zone: 'gmt',
        bin: 33,
        limit: 300,
      });
      expect(fromMdapi.isError).toBeFalsy();
      expect(fromMdapi.structuredContent).toMatchObject({
        station_name: 'Deception Pass (Narrows)',
        bin: 33,
        depth: 17.59,
      });
      expect(
        (fromMdapi.structuredContent as { observations: unknown[] }).observations,
      ).toHaveLength(240);
      expect(callsTo(http, 'catalog')).toHaveLength(0);

      // Case 2: fresh service, mdapi down → falls back to currentpredictions catalog name (depth: null, never prediction 18 ft).
      setupCoops();
      mdapiMode = 'down';
      const fromCatalog = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1701',
        begin_date: '2017-05-01',
        end_date: '2017-05-01',
        series: 'observed',
        time_zone: 'gmt',
        bin: 33,
      });
      expect(fromCatalog.structuredContent).toMatchObject({
        station_name: 'Deception Pass (Narrows)',
        bin: 33,
        depth: null,
      });

      // Case 3: fresh service, mdapi down + empty catalogs → falls back to station_id (never "null").
      setupCoops();
      catalogMode = 'empty';
      const fromId = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1701',
        begin_date: '2017-05-01',
        end_date: '2017-05-01',
        series: 'observed',
        time_zone: 'gmt',
        bin: 33,
      });
      expect(fromId.structuredContent).toMatchObject({
        station_name: 'PUG1701',
        depth: null,
      });
    });

    it('rejects > 31-day observed spans locally before calling CO-OPS even when interval="MAX_SLACK"', async () => {
      const http = installCoopsFake(() => {
        throw new Error('Should not reach CO-OPS');
      });
      onTestFinished(() => http.restore());

      const res = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2026-01-01',
        end_date: '2026-02-02',
        series: 'observed',
        interval: 'MAX_SLACK',
      });
      expect(res.isError).toBe(true);
      expect(http.calls).toHaveLength(0);
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'date_range_exceeded', max_days: 31 },
        },
      });
    });

    it('classifies cb0102 bin=999 as bin_unavailable and PUG1701 omitted bin as bin_required naming valid mdapi bins', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'data') {
          if (url.searchParams.get('station') === 'cb0102') {
            return new Response(ERR_BIN999, { status: 400 });
          }
          return new Response(ERR_PUG_NOBIN, { status: 400 });
        }
        if (endpoint === 'station') {
          if (url.pathname.endsWith('/cb0102.json')) {
            return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
          }
          return new Response(MDAPI_PUG1701, { headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      onTestFinished(() => http.restore());

      const badBin = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
        bin: 999,
      });
      expect(badBin.isError).toBe(true);
      expect(badBin.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'bin_unavailable',
            available_bins: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
            recovery: { hint: expect.stringContaining('default (bin 4)') },
          },
        },
      });

      const missingBin = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'PUG1701',
        begin_date: '20170501',
        end_date: '20170501',
        series: 'observed',
      });
      expect(missingBin.isError).toBe(true);
      expect(missingBin.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.InvalidParams,
          data: {
            reason: 'bin_required',
            available_bins: expect.arrayContaining([1, 33, 34]),
            recovery: { hint: expect.stringContaining('explicit bin') },
          },
        },
      });
    });

    it('separates product_not_offered into no_current_meter (ACT4176) vs no_data (cb0102 / unreadable mdapi)', async () => {
      let failMdapi = false;
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'data') {
          return new Response(ERR_PRODUCT_NOT_OFFERED, {
            headers: { 'content-type': 'application/json' },
          });
        }
        if (endpoint === 'station') {
          if (failMdapi) return new Response('down', { status: 503 });
          if (url.pathname.endsWith('/ACT4176.json')) {
            return new Response(MDAPI_ACT4176, { headers: { 'content-type': 'application/json' } });
          }
          return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      onTestFinished(() => http.restore());

      const predOnly = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'ACT4176',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
      });
      expect(predOnly.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_current_meter' } },
      });

      const emptyWindow = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '20240101',
        end_date: '20240101',
        series: 'observed',
        bin: 4,
      });
      expect(emptyWindow.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'no_data',
            recovery: {
              hint: expect.stringContaining('2004-05-14 to present'),
            },
          },
        },
      });

      // Unreadable mdapi must NEVER fabricate no_current_meter — returns no_data.
      setupCoops();
      failMdapi = true;
      const unreadable = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'ACT4176',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
      });
      expect(unreadable.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_data' } },
      });
    });

    it('separates invalid-station 400 into no_current_meter (9447130 in catalog) vs station_not_found (zz9999)', async () => {
      const http = installCoopsFake((endpoint, url) => {
        if (endpoint === 'data') {
          if (url.searchParams.get('station') === '9447130') {
            return new Response(ERR_9447130, { status: 400 });
          }
          return new Response(ERR_ZZ9999, { status: 400 });
        }
        if (endpoint === 'catalog') {
          if (url.searchParams.get('type') === 'waterlevels') {
            return Response.json({
              stations: [{ id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA' }],
            });
          }
          return Response.json({ stations: [] });
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      onTestFinished(() => http.restore());

      const knownGauge = await runToolContract(noaaMarineGetCurrents, {
        station_id: '9447130',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
      });
      expect(knownGauge.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_current_meter' } },
      });

      const unknown = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'zz9999',
        begin_date: '20261226',
        end_date: '20261226',
        series: 'observed',
      });
      expect(unknown.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'station_not_found' } },
      });
    });

    it('emits #71 autumn DST clock-back notice under lst_ldt using observedst from meter metadata', async () => {
      let mdapiMode: 'true' | 'false' | 'down' = 'true';
      const http = installCoopsFake((endpoint) => {
        if (endpoint === 'data') {
          return Response.json({
            metadata: { id: 'cb0102', name: 'Cape Henry LB 2CH' },
            data: [{ t: '2026-11-01 00:02', s: '0.5', d: '180', b: '4' }],
          });
        }
        if (endpoint === 'station') {
          if (mdapiMode === 'down') return new Response('down', { status: 503 });
          const copy = JSON.parse(MDAPI_CB0102) as { stations: Record<string, unknown>[] };
          copy.stations[0]!.observedst = mdapiMode === 'true';
          return Response.json(copy);
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      onTestFinished(() => http.restore());

      const withDst = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2026-11-01',
        end_date: '2026-11-01',
        series: 'observed',
        time_zone: 'lst_ldt',
      });
      expect((withDst.structuredContent as { notice?: string }).notice).toContain('2026-11-01');
      expect((withDst.structuredContent as { notice?: string }).notice).not.toContain(
        'if this station keeps daylight time',
      );
      expect(textOf(withDst)).toContain('2026-11-01');

      // gmt emits no DST notice.
      const gmt = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2026-11-01',
        end_date: '2026-11-01',
        series: 'observed',
        time_zone: 'gmt',
      });
      expect(gmt.structuredContent).not.toHaveProperty('notice');

      // observedst=false suppresses DST notice.
      setupCoops();
      mdapiMode = 'false';
      const noDst = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2026-11-01',
        end_date: '2026-11-01',
        series: 'observed',
        time_zone: 'lst_ldt',
      });
      expect(noDst.structuredContent).not.toHaveProperty('notice');

      // mdapi failure uses conditional DST wording.
      setupCoops();
      mdapiMode = 'down';
      const condDst = await runToolContract(noaaMarineGetCurrents, {
        station_id: 'cb0102',
        begin_date: '2026-11-01',
        end_date: '2026-11-01',
        series: 'observed',
        time_zone: 'lst_ldt',
      });
      expect((condDst.structuredContent as { notice?: string }).notice).toContain(
        'if this station keeps daylight time',
      );
    });

    it('characterization: preserves exact predicted station_not_found hint, 0 catalog calls on cold exact-case observed success, and generic no_data fallback when mdapi is down', async () => {
      const predictedHint =
        'Use noaa_marine_find_stations with types=["current"] to obtain a valid current station ID like ACT4176.';

      // Predicted station_error and unclassifiable HTTP 400 carry the exact predicted hint.
      for (const responseFactory of [
        () =>
          Response.json(
            { error: { message: 'Wrong Station ID: Please submit a valid station ID' } },
            { status: 400 },
          ),
        () => new Response('<<not json>>', { status: 400 }),
      ]) {
        setupCoops();
        const http = installCoopsFake((endpoint) =>
          endpoint === 'catalog' ? Response.json({ stations: [] }) : responseFactory(),
        );
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'XQZ1234',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
          });
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.NotFound,
              data: { reason: 'station_not_found', recovery: { hint: predictedHint } },
            },
          });
        } finally {
          http.restore();
        }
      }

      // Cold exact-case observed happy path spends 0 catalog calls.
      setupCoops();
      const httpObs = installCoopsFake((endpoint) => {
        if (endpoint === 'data') {
          return new Response(CB_ENGLISH_GMT, { headers: { 'content-type': 'application/json' } });
        }
        if (endpoint === 'station') {
          return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`Unexpected ${endpoint}`);
      });
      try {
        const res = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'cb0102',
          begin_date: '2026-12-26',
          end_date: '2026-12-26',
          series: 'observed',
        });
        expect(res.isError).toBeFalsy();
        expect(callsTo(httpObs, 'catalog')).toHaveLength(0);
        expect(callsTo(httpObs, 'data')).toHaveLength(1);
      } finally {
        httpObs.restore();
      }

      // Observed no_data body error and HTTP 200 empty/all-blank rows fall back to generic recovery when mdapi fails.
      for (const dataBody of [
        JSON.stringify({ error: { message: 'No data was found.' } }),
        JSON.stringify({ metadata: { id: 'cb0102', name: 'Cape Henry LB 2CH' }, data: [] }),
        JSON.stringify({
          metadata: { id: 'cb0102', name: 'Cape Henry LB 2CH' },
          data: [{ t: '2026-12-26 00:00', s: '', d: '', b: '4' }],
        }),
      ]) {
        setupCoops();
        const httpEmpty = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return new Response(dataBody, { headers: { 'content-type': 'application/json' } });
          }
          if (endpoint === 'station') return new Response('down', { status: 503 });
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'cb0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.NotFound,
              data: {
                reason: 'no_data',
                recovery: {
                  hint: 'Try a different date range within the meter deployment period, or use series="predicted" for tidal-current predictions.',
                },
              },
            },
          });
        } finally {
          httpEmpty.restore();
        }
      }
    });

    describe('observed-mode recovery hints (#82)', () => {
      it('attaches observed-mode recovery hint on both station_error and unclassifiable HTTP 400 station_not_found throws', async () => {
        for (const responseFactory of [
          () => new Response(ERR_ZZ9999, { status: 400 }),
          () => new Response('<<not json>>', { status: 400 }),
        ]) {
          setupCoops();
          const http = installCoopsFake((endpoint) => {
            if (endpoint === 'data') return responseFactory();
            if (endpoint === 'catalog') return Response.json({ stations: [] });
            throw new Error(`Unexpected ${endpoint}`);
          });
          try {
            const res = await runToolContract(noaaMarineGetCurrents, {
              station_id: 'zz9999',
              begin_date: '2026-12-26',
              end_date: '2026-12-26',
              series: 'observed',
            });
            const err = (
              res.structuredContent as {
                error: { code: number; data?: { reason?: string; recovery?: { hint?: string } } };
              }
            ).error;
            const hint = err.data?.recovery?.hint ?? '';
            const text = textOf(res);

            expect(res.isError).toBe(true);
            expect(err.code).toBe(JsonRpcErrorCode.NotFound);
            expect(err.data?.reason).toBe('station_not_found');
            expect(hint).toContain('source="coops"');
            expect(hint).toContain('observed_currents: true');
            expect(hint).toContain('PUG1701');
            expect(hint).toContain('bin');
            expect(hint).not.toContain('types=["current"]');
            expect(hint).not.toContain('types: ["current"]');
            expect(hint).not.toContain('prediction_class');
            expect(hint).not.toContain('ACT4176');
            expect(text).toContain(hint);
          } finally {
            http.restore();
          }
        }
      });

      it('covers observed mode in static errors[] and input.station_id.describe() without dropping predicted guidance', () => {
        const schema = z.toJSONSchema(noaaMarineGetCurrents.input, { io: 'input' }) as {
          properties: Record<string, { description?: string }>;
        };
        const stationDesc = schema.properties.station_id?.description ?? '';
        expect(stationDesc).toContain('types=["current"]');
        expect(stationDesc).toContain('ACT4176');
        expect(stationDesc).toContain('source="coops"');
        expect(stationDesc).toContain('observed_currents: true');

        const byReason = new Map(
          (noaaMarineGetCurrents.errors ?? []).map((e) => [e.reason, e.recovery]),
        );
        const nameGiven = byReason.get('station_name_given') ?? '';
        expect(nameGiven).toContain('types=["current"]');
        expect(nameGiven).toContain('prediction_class');
        expect(nameGiven).toContain('source="coops"');
        expect(nameGiven).toContain('observed_currents: true');

        const notFoundRec = byReason.get('station_not_found') ?? '';
        expect(notFoundRec).toContain('types=["current"]');
        expect(notFoundRec).toContain('ACT4176');
        expect(notFoundRec).toContain('source="coops"');
        expect(notFoundRec).toContain('observed_currents: true');

        const noMeter = byReason.get('no_current_meter') ?? '';
        expect(noMeter).toContain('source="coops"');
        expect(noMeter).toContain('observed_currents: true');
      });
    });

    describe('canonical catalog casing (#85)', () => {
      const CURRENTS_CATALOG = [
        { id: 'cb0102', name: 'Cape Henry LB 2CH', lat: 36.9594, lng: -76.0128, observedst: true },
        { id: 'mi0101', name: 'Miami LB M', lat: 25.7685, lng: -80.0833, observedst: true },
      ];
      const CURRENT_PREDICTIONS_CATALOG = [
        {
          id: 'ACT4176',
          name: 'Maurice River entrance',
          lat: 39.2167,
          lng: -75.045,
          currbin: 1,
          type: 'S',
        },
        {
          id: 'PUG1701',
          name: 'Deception Pass (Narrows)',
          lat: 48.4062,
          lng: -122.6431,
          currbin: 33,
          type: 'H',
        },
        {
          id: 'SFB1201',
          name: 'San Francisco Bay Entrance',
          lat: 37.8106,
          lng: -122.502,
          currbin: 10,
          type: 'H',
        },
        {
          id: 'cb0102',
          name: 'Cape Henry LB 2CH',
          lat: 36.9594,
          lng: -76.0128,
          currbin: 14,
          type: 'H',
        },
      ];

      /** Strict case-sensitive CO-OPS fake matching live CO-OPS behavior. */
      function installCaseSensitiveCoops() {
        return installCoopsFake((endpoint, url) => {
          if (endpoint === 'catalog') {
            const type = url.searchParams.get('type');
            if (type === 'currents') return Response.json({ stations: CURRENTS_CATALOG });
            if (type === 'currentpredictions') {
              return Response.json({ stations: CURRENT_PREDICTIONS_CATALOG });
            }
            if (type === 'waterlevels') {
              return Response.json({
                stations: [
                  { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA' },
                ],
              });
            }
            return Response.json({ stations: [] });
          }
          if (endpoint === 'station') {
            const file = url.pathname.split('/').pop();
            if (file === 'PUG1701.json') {
              return new Response(MDAPI_PUG1701, {
                headers: { 'content-type': 'application/json' },
              });
            }
            if (file === 'cb0102.json') {
              return new Response(MDAPI_CB0102, {
                headers: { 'content-type': 'application/json' },
              });
            }
            if (file === 'SFB1201.json') {
              return new Response(MDAPI_SFB1201, {
                headers: { 'content-type': 'application/json' },
              });
            }
            return Response.json(
              {
                errorMsg: `No station was found for id ${file?.replace('.json', '')}`,
                errorCode: 404,
              },
              { status: 404 },
            );
          }
          if (endpoint === 'data') {
            const product = url.searchParams.get('product');
            const station = url.searchParams.get('station');
            const bin = url.searchParams.get('bin');
            if (product === 'currents') {
              if (station === 'PUG1701') {
                if (!bin) return new Response(ERR_PUG_NOBIN, { status: 400 });
                return new Response(PUG_BIN33, { headers: { 'content-type': 'application/json' } });
              }
              if (station === 'cb0102') {
                return new Response(CB_ENGLISH_GMT, {
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (station === 'mi0101') {
                return new Response(MI0101_LSTLDT, {
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (station === 'SFB1201') {
                return new Response(ERR_PRODUCT_NOT_OFFERED, {
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (station === '9447130') return new Response(ERR_9447130, { status: 400 });
              return new Response(ERR_ZZ9999, { status: 400 });
            }
            if (product === 'currents_predictions') {
              if (station === 'cb0102') {
                return new Response(CB0102_PREDS, {
                  headers: { 'content-type': 'application/json' },
                });
              }
              if (station === 'ACT4176') {
                return Response.json({
                  current_predictions: { cp: MAX_SLACK_EVENTS },
                });
              }
              return Response.json(
                { error: { message: 'Wrong Station ID: Please submit a valid station ID' } },
                { status: 400 },
              );
            }
          }
          throw new Error(`Unexpected ${endpoint}: ${url}`);
        });
      }

      it('resolves cold wrong-case observed IDs (pug1701, CB0102, MI0101), echoes canonical station_id, and fetches canonical mdapi metadata', async () => {
        // 1. pug1701 with bin=33 → resolves to PUG1701 via currentpredictions, retries once.
        const httpPug = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'pug1701',
            begin_date: '2017-05-01',
            end_date: '2017-05-01',
            series: 'observed',
            bin: 33,
          });
          expect(res.isError).toBeFalsy();
          expect(res.structuredContent).toMatchObject({
            station_id: 'PUG1701',
            station_name: 'Deception Pass (Narrows)',
            bin: 33,
            depth: 17.59,
          });
          expect(textOf(res)).toContain('(PUG1701)');
          expect(callsTo(httpPug, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'pug1701',
            'PUG1701',
          ]);
          expect(callsTo(httpPug, 'station').map((u) => u.pathname)).toEqual([
            '/mdapi/prod/webapi/stations/PUG1701.json',
          ]);
        } finally {
          httpPug.restore();
        }

        // 2. pug1701 without bin → resolves to PUG1701 and returns bin_required with PUG1701 mdapi bins.
        setupCoops();
        const httpPugNoBin = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'pug1701',
            begin_date: '2017-05-01',
            end_date: '2017-05-01',
            series: 'observed',
          });
          expect(res.isError).toBe(true);
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              message: expect.stringContaining('PUG1701'),
              data: {
                reason: 'bin_required',
                available_bins: expect.arrayContaining([1, 33, 34]),
              },
            },
          });
          expect(callsTo(httpPugNoBin, 'station').map((u) => u.pathname)).toEqual([
            '/mdapi/prod/webapi/stations/PUG1701.json',
          ]);
        } finally {
          httpPugNoBin.restore();
        }

        // 3. CB0102 → resolves to cb0102 from currents (1 catalog call only), retries once.
        setupCoops();
        const httpCb = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.isError).toBeFalsy();
          expect(res.structuredContent).toMatchObject({
            station_id: 'cb0102',
            station_name: 'Cape Henry LB 2CH',
            bin: 4,
            depth: 21.39,
          });
          expect(textOf(res)).toContain('(cb0102)');
          expect(callsTo(httpCb, 'catalog').map((u) => u.searchParams.get('type'))).toEqual([
            'currents',
          ]);
          expect(callsTo(httpCb, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'CB0102',
            'cb0102',
          ]);

          // Warm follow-up with wrong case spends 0 catalog calls and sends canonical ID on first datagetter call.
          const beforeData = callsTo(httpCb, 'data').length;
          const beforeCatalog = callsTo(httpCb, 'catalog').length;
          const warm = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'MI0101',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(warm.isError).toBeFalsy();
          expect(warm.structuredContent).toMatchObject({
            station_id: 'mi0101',
            station_name: 'Miami LB M',
            bin: 4,
          });
          expect(callsTo(httpCb, 'catalog')).toHaveLength(beforeCatalog);
          expect(
            callsTo(httpCb, 'data')
              .slice(beforeData)
              .map((u) => u.searchParams.get('station')),
          ).toEqual(['mi0101']);
        } finally {
          httpCb.restore();
        }
      });

      it('resolves cold MI0101 (meter-only) to mi0101 and never retries unknown zz9999, gauge 9447130, or uncataloged xyz1234', async () => {
        const httpMi = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'MI0101',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.isError).toBeFalsy();
          expect(res.structuredContent).toMatchObject({
            station_id: 'mi0101',
            station_name: 'Miami LB M',
            bin: 4,
          });
          expect(textOf(res)).toContain('(mi0101)');
        } finally {
          httpMi.restore();
        }

        // Unknown zz9999: 1 datagetter call, 0 retries, no duplicate catalog fetches.
        setupCoops();
        const httpUnknown = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'zz9999',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.structuredContent).toMatchObject({
            error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'station_not_found' } },
          });
          expect(callsTo(httpUnknown, 'data')).toHaveLength(1);
          const catalogTypes = callsTo(httpUnknown, 'catalog').map((u) =>
            u.searchParams.get('type'),
          );
          expect(new Set(catalogTypes).size).toBe(catalogTypes.length);
        } finally {
          httpUnknown.restore();
        }

        // Water-level gauge 9447130: 1 datagetter call, 0 retries, still no_current_meter.
        setupCoops();
        const httpGauge = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: '9447130',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.structuredContent).toMatchObject({
            error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_current_meter' } },
          });
          expect(callsTo(httpGauge, 'data')).toHaveLength(1);
        } finally {
          httpGauge.restore();
        }

        // Uncataloged mixed/lowercase xyz1234: never guessed as XYZ1234, 1 datagetter call only.
        setupCoops();
        const httpUncat = installCaseSensitiveCoops();
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'xyz1234',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          expect(res.structuredContent).toMatchObject({
            error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'station_not_found' } },
          });
          expect(callsTo(httpUncat, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'xyz1234',
          ]);
        } finally {
          httpUncat.restore();
        }
      });

      it('resolves predicted CB0102 and act4176 via currentpredictions before datagetter (0 extra requests) and falls back cleanly on catalog failure', async () => {
        const http = installCaseSensitiveCoops();
        try {
          const cbPred = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
          });
          expect(cbPred.isError).toBeFalsy();
          expect(cbPred.structuredContent).toMatchObject({
            station_id: 'cb0102',
            station_name: 'Cape Henry LB 2CH',
            bin: 14,
            depth: 55,
          });
          expect((cbPred.structuredContent as { events: unknown[] }).events).toHaveLength(8);
          expect(textOf(cbPred)).toContain('(cb0102)');
          expect(callsTo(http, 'catalog')).toHaveLength(1);
          expect(callsTo(http, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'cb0102',
          ]);

          const actPred = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'act4176',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
          });
          expect(actPred.isError).toBeFalsy();
          expect(actPred.structuredContent).toMatchObject({
            station_id: 'ACT4176',
            station_name: 'Maurice River entrance',
          });
          expect(textOf(actPred)).toContain('(ACT4176)');
          expect(callsTo(http, 'catalog')).toHaveLength(1);
          expect(callsTo(http, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'cb0102',
            'ACT4176',
          ]);
        } finally {
          http.restore();
        }

        // Catalog failure falls back cleanly to input.station_id (404 avoids retry backoff sleeps).
        setupCoops();
        const httpDown = installCoopsFake((endpoint) => {
          if (endpoint === 'catalog') return new Response('gone', { status: 404 });
          return Response.json({ current_predictions: { cp: MAX_SLACK_EVENTS } });
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'ACT4176',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
          });
          expect(res.isError).toBeFalsy();
          expect(res.structuredContent).toMatchObject({ station_id: 'ACT4176' });
          expect(callsTo(httpDown, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'ACT4176',
          ]);
        } finally {
          httpDown.restore();
        }

        // Output station_id description reflects canonical catalog spelling.
        const outSchema = z.toJSONSchema(noaaMarineGetCurrents.output) as {
          properties: Record<string, { description?: string }>;
        };
        expect(outSchema.properties.station_id?.description).toContain('letter case');
      });

      it('retries at most once when canonical retry also fails, and routes retry bin_unavailable through canonical mdapi', async () => {
        // 1. Canonical retry still returns HTTP 400 -> stops after 1 retry (2 data calls total), never loops.
        const httpAlways400 = installCoopsFake((endpoint, url) => {
          if (endpoint === 'catalog') {
            return Response.json({
              stations: url.searchParams.get('type') === 'currents' ? CURRENTS_CATALOG : [],
            });
          }
          if (endpoint === 'data') return new Response('<<not json>>', { status: 400 });
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
          });
          const err = (
            res.structuredContent as {
              error: { data?: { reason?: string; recovery?: { hint?: string } } };
            }
          ).error;
          expect(err.data?.reason).toBe('station_not_found');
          expect(err.data?.recovery?.hint).toContain('source="coops"');
          expect(callsTo(httpAlways400, 'data').map((u) => u.searchParams.get('station'))).toEqual([
            'CB0102',
            'cb0102',
          ]);
        } finally {
          httpAlways400.restore();
        }

        // 2. Cold wrong-case CB0102 with bin=999 -> retries as cb0102 -> bin_unavailable with cb0102 mdapi bins.
        setupCoops();
        const httpBin = installCoopsFake((endpoint, url) => {
          if (endpoint === 'catalog') {
            return Response.json({
              stations: url.searchParams.get('type') === 'currents' ? CURRENTS_CATALOG : [],
            });
          }
          if (endpoint === 'data') {
            return url.searchParams.get('station') === 'cb0102'
              ? new Response(ERR_BIN999, { status: 400 })
              : new Response(ERR_ZZ9999, { status: 400 });
          }
          if (endpoint === 'station' && url.pathname.endsWith('/cb0102.json')) {
            return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected ${endpoint}: ${url}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
            bin: 999,
          });
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.InvalidParams,
              message: expect.stringContaining('cb0102'),
              data: {
                reason: 'bin_unavailable',
                available_bins: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
              },
            },
          });
          expect(callsTo(httpBin, 'station').map((u) => u.pathname)).toEqual([
            '/mdapi/prod/webapi/stations/cb0102.json',
          ]);
        } finally {
          httpBin.restore();
        }
      });

      it('honors catalog TTL in cachedCanonicalCurrentId and propagates caller cancellation in resolveCanonicalCurrentId', async () => {
        const { getCoopsService } = await import('@/services/coops/coops-service.js');
        const svc = getCoopsService();
        const http = installCaseSensitiveCoops();
        try {
          vi.useFakeTimers({ toFake: ['Date'] });
          vi.setSystemTime(new Date('2026-12-26T00:00:00Z'));
          const ctx = createMockContext();
          expect(svc.cachedCanonicalCurrentId('CB0102')).toBeUndefined();
          expect(await svc.resolveCanonicalCurrentId('CB0102', ctx)).toBe('cb0102');
          expect(svc.cachedCanonicalCurrentId('CB0102')).toBe('cb0102');
          expect(callsTo(http, 'catalog')).toHaveLength(1);

          // Advance past 6-hour cache TTL → cachedCanonicalCurrentId expires without fetching.
          vi.setSystemTime(new Date('2026-12-26T06:00:01Z'));
          expect(svc.cachedCanonicalCurrentId('CB0102')).toBeUndefined();
          expect(callsTo(http, 'catalog')).toHaveLength(1);

          // Pre-aborted caller signal propagates instead of degrading to undefined.
          const ac = new AbortController();
          ac.abort(new Error('caller cancelled'));
          await expect(
            svc.resolveCanonicalCurrentId('CB0102', createMockContext({ signal: ac.signal })),
          ).rejects.toThrow('caller cancelled');
        } finally {
          vi.useRealTimers();
          http.restore();
        }
      });
    });

    describe('deployment period in observed no_data recovery (#86)', () => {
      it('reports SFB1201 deployment 2012-05-19 through 2012-09-11 across all three observed no_data paths and never uses last_good_data', async () => {
        // Path 1: product_not_offered (outside deployment: 2026-12-26) — 0 extra station calls (1 total).
        const http1 = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return new Response(ERR_PRODUCT_NOT_OFFERED, {
              headers: { 'content-type': 'application/json' },
            });
          }
          if (endpoint === 'station') {
            return new Response(MDAPI_SFB1201, { headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'SFB1201',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
            bin: 10,
          });
          const hint =
            (res.structuredContent as { error: { data?: { recovery?: { hint?: string } } } }).error
              .data?.recovery?.hint ?? '';
          expect(res.structuredContent).toMatchObject({
            error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_data' } },
          });
          expect(hint).toContain('2012-05-19 through 2012-09-11');
          expect(hint).toContain('outside the requested dates');
          expect(hint).not.toContain('2012-07-19');
          expect(textOf(res)).toContain(hint);
          expect(callsTo(http1, 'station')).toHaveLength(1);
        } finally {
          http1.restore();
        }

        // Path 2: no_data CO-OPS body error (inside deployment: 2012-06-15) — distinguishes overlap.
        setupCoops();
        const http2 = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return Response.json({ error: { message: 'No data was found.' } });
          }
          if (endpoint === 'station') {
            return new Response(MDAPI_SFB1201, { headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'SFB1201',
            begin_date: '2012-06-15',
            end_date: '2012-06-15',
            series: 'observed',
            bin: 10,
          });
          const hint =
            (res.structuredContent as { error: { data?: { recovery?: { hint?: string } } } }).error
              .data?.recovery?.hint ?? '';
          expect(hint).toContain('2012-05-19 through 2012-09-11');
          expect(hint).toContain('overlap');
          expect(hint).not.toContain('outside the requested dates');
          expect(textOf(res)).toContain(hint);
        } finally {
          http2.restore();
        }

        // Path 3: HTTP 200 empty/all-blank rows (before deployment: 2012-05-10).
        for (const payload of [
          { metadata: { id: 'SFB1201', name: 'San Francisco Bay Entrance' }, data: [] },
          {
            metadata: { id: 'SFB1201', name: 'San Francisco Bay Entrance' },
            data: [{ t: '2012-05-10 00:00', s: '', d: '', b: '10' }],
          },
        ]) {
          setupCoops();
          const http3 = installCoopsFake((endpoint) => {
            if (endpoint === 'data') return Response.json(payload);
            if (endpoint === 'station') {
              return new Response(MDAPI_SFB1201, {
                headers: { 'content-type': 'application/json' },
              });
            }
            throw new Error(`Unexpected ${endpoint}`);
          });
          try {
            const res = await runToolContract(noaaMarineGetCurrents, {
              station_id: 'SFB1201',
              begin_date: '2012-05-10',
              end_date: '2012-05-10',
              series: 'observed',
              bin: 10,
            });
            const hint =
              (res.structuredContent as { error: { data?: { recovery?: { hint?: string } } } })
                .error.data?.recovery?.hint ?? '';
            expect(hint).toContain('2012-05-19 through 2012-09-11');
            expect(hint).toContain('outside the requested dates');
            expect(textOf(res)).toContain(hint);
          } finally {
            http3.restore();
          }
        }
      });

      it('reports multi-deployment cb0102 span 2004-05-14 to present (latest 2025-01-27), distinguishing before-earliest, inter-deployment gap, and inside-deployment windows', async () => {
        const http = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return new Response(ERR_PRODUCT_NOT_OFFERED, {
              headers: { 'content-type': 'application/json' },
            });
          }
          if (endpoint === 'station') {
            return new Response(MDAPI_CB0102, { headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        onTestFinished(() => http.restore());

        const hintFor = async (date: string) => {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'cb0102',
            begin_date: date,
            end_date: date,
            series: 'observed',
            bin: 4,
          });
          const hint =
            (res.structuredContent as { error: { data?: { recovery?: { hint?: string } } } }).error
              .data?.recovery?.hint ?? '';
          expect(textOf(res)).toContain(hint);
          return hint;
        };

        // Before earliest deployment (2004-05-14)
        const before = await hintFor('2000-01-01');
        expect(before).toContain('2004-05-14 to present');
        expect(before).toContain('2025-01-27');
        expect(before).toContain('after the requested dates');

        // Inter-deployment gap (between 2023-03-27 retrieval and 2023-06-05 deployment)
        const gap = await hintFor('2023-04-15');
        expect(gap).toContain('2004-05-14 to present');
        expect(gap).toContain('2025-01-27');
        expect(gap).toContain('inter-deployment gap');

        // Inside older deployment (2023-12-05..2024-06-12) — NEVER claims data starts only on 2025-01-27
        const older = await hintFor('2024-01-01');
        expect(older).toContain('2004-05-14 to present');
        expect(older).toContain('2025-01-27');
        expect(older).toContain('overlap a recorded deployment');
        expect(older).not.toContain('after the requested dates');
        expect(older).not.toContain('inter-deployment gap');

        // Inside latest active deployment (since 2025-01-27)
        const latest = await hintFor('2026-12-26');
        expect(latest).toContain('2004-05-14 to present');
        expect(latest).toContain('2025-01-27');
        expect(latest).toContain('overlap a recorded deployment');
      });

      it('combines #85 + #86: lowercase sfb1201 resolves to SFB1201, reads mdapi/stations/SFB1201.json, and names 2012-05-19 through 2012-09-11', async () => {
        const http = installCoopsFake((endpoint, url) => {
          if (endpoint === 'catalog') {
            if (url.searchParams.get('type') === 'currentpredictions') {
              return Response.json({
                stations: [
                  {
                    id: 'SFB1201',
                    name: 'San Francisco Bay Entrance',
                    lat: 37.8106,
                    lng: -122.502,
                    currbin: 10,
                    type: 'H',
                  },
                ],
              });
            }
            return Response.json({ stations: [] });
          }
          if (endpoint === 'data') {
            if (url.searchParams.get('station') === 'SFB1201') {
              return new Response(ERR_PRODUCT_NOT_OFFERED, {
                headers: { 'content-type': 'application/json' },
              });
            }
            return new Response(ERR_ZZ9999, { status: 400 });
          }
          if (endpoint === 'station' && url.pathname.endsWith('/SFB1201.json')) {
            return new Response(MDAPI_SFB1201, { headers: { 'content-type': 'application/json' } });
          }
          throw new Error(`Unexpected ${endpoint}: ${url}`);
        });
        onTestFinished(() => http.restore());

        const res = await runToolContract(noaaMarineGetCurrents, {
          station_id: 'sfb1201',
          begin_date: '2026-12-26',
          end_date: '2026-12-26',
          series: 'observed',
          bin: 10,
        });
        const err = (
          res.structuredContent as {
            error: {
              code: number;
              message: string;
              data?: { reason?: string; recovery?: { hint?: string } };
            };
          }
        ).error;
        expect(res.isError).toBe(true);
        expect(err.code).toBe(JsonRpcErrorCode.NotFound);
        expect(err.data?.reason).toBe('no_data');
        expect(err.message).toContain('SFB1201');
        expect(err.data?.recovery?.hint).toContain('SFB1201');
        expect(err.data?.recovery?.hint).toContain('2012-05-19 through 2012-09-11');
        expect(textOf(res)).toContain('2012-05-19 through 2012-09-11');
        expect(callsTo(http, 'station').map((u) => u.pathname)).toEqual([
          '/mdapi/prod/webapi/stations/SFB1201.json',
        ]);
      });

      it('falls back to generic no_data recovery when mdapi omits deployment dates, and handles active single-deployment meters', async () => {
        const genericHint =
          'Try a different date range within the meter deployment period, or use series="predicted" for tidal-current predictions.';

        // Undated meter (has bins, no deployed date) → generic recovery.
        const httpUndated = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return new Response(ERR_PRODUCT_NOT_OFFERED, {
              headers: { 'content-type': 'application/json' },
            });
          }
          if (endpoint === 'station') {
            return Response.json({
              count: 1,
              stations: [{ id: 'TEST01', bins: { units: 'meters', bins: [{ num: 1, depth: 5 }] } }],
            });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const res = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'TEST01',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'observed',
            bin: 1,
          });
          expect(res.structuredContent).toMatchObject({
            error: {
              code: JsonRpcErrorCode.NotFound,
              data: { reason: 'no_data', recovery: { hint: genericHint } },
            },
          });
        } finally {
          httpUndated.restore();
        }

        // Active single-deployment meter: pre-start vs on/after start.
        setupCoops();
        const httpActive = installCoopsFake((endpoint) => {
          if (endpoint === 'data') {
            return Response.json({ error: { message: 'No data was found.' } });
          }
          if (endpoint === 'station') {
            return Response.json({
              count: 1,
              stations: [
                {
                  id: 'mi0101',
                  deployed: '2024-03-01 00:00:00',
                  retrieved: '',
                  deployments: {
                    deployments: [{ deployed: '2024-03-01 00:00:00', retrieved: '' }],
                  },
                },
              ],
            });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const before = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'mi0101',
            begin_date: '2024-02-01',
            end_date: '2024-02-05',
            series: 'observed',
          });
          const beforeHint =
            (before.structuredContent as { error: { data?: { recovery?: { hint?: string } } } })
              .error.data?.recovery?.hint ?? '';
          expect(beforeHint).toContain('since 2024-03-01');
          expect(beforeHint).toContain('after the requested dates');

          const after = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'mi0101',
            begin_date: '2024-05-01',
            end_date: '2024-05-05',
            series: 'observed',
          });
          const afterHint =
            (after.structuredContent as { error: { data?: { recovery?: { hint?: string } } } })
              .error.data?.recovery?.hint ?? '';
          expect(afterHint).toContain('since 2024-03-01');
          expect(afterHint).toContain('on or after its start');
        } finally {
          httpActive.restore();
        }
      });

      it('echoes canonical catalog stationId in predicted-mode bin_unavailable and no_predictions errors', async () => {
        setupCoops();
        const http = installCoopsFake((endpoint, url) => {
          if (endpoint === 'catalog' && url.searchParams.get('type') === 'currentpredictions') {
            return Response.json({
              stations: [{ id: 'cb0102', name: 'Cape Henry LB 2CH', lat: 36.96, lng: -76.01 }],
            });
          }
          if (endpoint === 'data' && url.searchParams.get('product') === 'currents_predictions') {
            expect(url.searchParams.get('station')).toBe('cb0102');
            if (url.searchParams.get('bin') === '999') {
              return Response.json(
                { error: { message: 'Wrong Bin Number: Available bin number of cb0102: 4, 14,' } },
                { status: 400 },
              );
            }
            return Response.json({
              error: { message: 'No Predictions data was found for station cb0102.' },
            });
          }
          throw new Error(`Unexpected ${endpoint}`);
        });
        try {
          const badBin = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
            bin: 999,
          });
          const binErr = (
            badBin.structuredContent as {
              error: { message: string; data?: { reason?: string; recovery?: { hint?: string } } };
            }
          ).error;
          expect(binErr.data?.reason).toBe('bin_unavailable');
          expect(binErr.message).toContain('Station cb0102');
          expect(binErr.data?.recovery?.hint).toContain('Station cb0102');

          const noPred = await runToolContract(noaaMarineGetCurrents, {
            station_id: 'CB0102',
            begin_date: '2026-12-26',
            end_date: '2026-12-26',
            series: 'predicted',
          });
          const noPredErr = (
            noPred.structuredContent as {
              error: { message: string; data?: { reason?: string } };
            }
          ).error;
          expect(noPredErr.data?.reason).toBe('no_predictions');
          expect(noPredErr.message).toContain('station cb0102');
        } finally {
          http.restore();
        }
      });
    });
  });
});
