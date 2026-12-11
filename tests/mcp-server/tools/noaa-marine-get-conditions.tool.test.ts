/**
 * @fileoverview Tests for noaa_marine_get_conditions tool.
 * @module tests/mcp-server/tools/noaa-marine-get-conditions.tool.test
 */

import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noaaMarineGetConditions } from '@/mcp-server/tools/definitions/noaa-marine-get-conditions.tool.js';
import { initNdbcService } from '@/services/ndbc/ndbc-service.js';

const NDBC_STATION = {
  id: '46041',
  name: 'Cape Elizabeth',
  lat: 47.35,
  lon: -124.73,
  hasMet: true,
  hasCurrents: false,
  hasWaterQuality: false,
};

/** Equatorial mooring: the catalog reports a real lat="0" that must survive as 0, not null. */
const EQUATORIAL_STATION = {
  id: '15002',
  name: 'Java',
  lat: 0,
  lon: 95.28,
  hasMet: true,
  hasCurrents: false,
  hasWaterQuality: false,
};

const FULL_SENSORS = {
  windDirectionDeg: 270,
  windSpeedMs: 5.2,
  gustSpeedMs: 7.1,
  waveHeightM: 2.1,
  dominantPeriodSec: 14,
  averagePeriodSec: 9.0,
  meanWaveDirectionDeg: 275,
  pressureHpa: 1013.5,
  airTempC: 12.3,
  waterTempC: 11.0,
  dewPointC: 8.5,
  visibilityNmi: null,
  tideFt: null,
};

/** Every block on the newest row; recentRows is that row, as the parser returns it by default. */
const FULL_OBS = {
  observedAt: '2025-01-15T12:00:00Z',
  staleGroups: [],
  wavesObservedAt: '2025-01-15T12:00:00Z',
  ...FULL_SENSORS,
  hasOlderRows: false,
  recentRows: [{ observedAt: '2025-01-15T12:00:00Z', ...FULL_SENSORS }],
};

const SPARSE_SENSORS = {
  windDirectionDeg: null,
  windSpeedMs: null,
  gustSpeedMs: null,
  waveHeightM: null,
  dominantPeriodSec: null,
  averagePeriodSec: null,
  meanWaveDirectionDeg: null,
  pressureHpa: null,
  airTempC: null,
  waterTempC: 11.0,
  dewPointC: null,
  visibilityNmi: null,
  tideFt: null,
};

/** Sparse observation: only water temp reported, rest null (MM in source). */
const SPARSE_OBS = {
  observedAt: '2025-01-15T12:00:00Z',
  staleGroups: [],
  wavesObservedAt: null,
  ...SPARSE_SENSORS,
  hasOlderRows: false,
  recentRows: [{ observedAt: '2025-01-15T12:00:00Z', ...SPARSE_SENSORS }],
};

/** All-null sensor output — the base every `format()` case overrides a field or two on. */
const NULL_OUTPUT = {
  station_id: '46041',
  station_name: 'Cape Elizabeth',
  latitude: 47.35 as number | null,
  longitude: -124.73 as number | null,
  observed_at: '2025-01-15T12:00:00Z',
  observation_age_minutes: 0,
  waves_observed_at: '2025-01-15T12:00:00Z' as string | null,
  source: 'ndbc',
  wind_direction_deg: null as number | null,
  wind_speed_ms: null as number | null,
  gust_speed_ms: null as number | null,
  wave_height_m: null as number | null,
  dominant_period_sec: null as number | null,
  average_period_sec: null as number | null,
  mean_wave_direction_deg: null as number | null,
  pressure_hpa: null as number | null,
  air_temp_c: null as number | null,
  water_temp_c: 11.0 as number | null,
  dew_point_c: null as number | null,
  visibility_nmi: null as number | null,
  tide_ft: null as number | null,
};

function setupNdbc() {
  initNdbcService();
}

const CATALOG_URL = 'https://www.ndbc.noaa.gov/activestations.xml';
const realtimeUrl = (id: string) => `https://www.ndbc.noaa.gov/data/realtime2/${id}.txt`;

const RT_HEADER =
  '#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE\n' +
  '#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft\n';

/**
 * Route NDBC URLs to canned bodies (a number is an HTTP status). Every request is recorded;
 * an unrouted URL answers 410 — a non-transient status, so nothing retries — and shows up in
 * the recorded list the assertions pin.
 */
function routeNdbc(routes: Record<string, string | number>): string[] {
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request) => {
      const url = input instanceof Request ? input.url : String(input);
      requested.push(url);
      const route = routes[url] ?? 410;
      return typeof route === 'number'
        ? new Response('Not Found', { status: route })
        : new Response(route, { status: 200 });
    }),
  );
  return requested;
}

const textOf = (result: { content: unknown[] }) =>
  result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');

/** The error envelope a failed call carries on structuredContent. */
const errorOf = (result: { structuredContent?: unknown }) =>
  (
    result.structuredContent as {
      error: { code: number; message: string; data: Record<string, unknown> };
    }
  ).error;

/** The realtime2 columns after the five time columns, in file order. */
const RT_COLUMNS = [
  'WDIR',
  'WSPD',
  'GST',
  'WVHT',
  'DPD',
  'APD',
  'MWD',
  'PRES',
  'ATMP',
  'WTMP',
  'DEWP',
  'VIS',
  'PTDY',
  'TIDE',
] as const;

/** One realtime2 data row at `epochMs`, every column not in `values` written as MM. */
function rtRow(
  epochMs: number,
  values: Partial<Record<(typeof RT_COLUMNS)[number], string>>,
): string {
  const d = new Date(epochMs);
  const p = (n: number) => String(n).padStart(2, '0');
  const time = `${d.getUTCFullYear()} ${p(d.getUTCMonth() + 1)} ${p(d.getUTCDate())} ${p(d.getUTCHours())} ${p(d.getUTCMinutes())}`;
  return `${time} ${RT_COLUMNS.map((c) => values[c] ?? 'MM').join(' ')}`;
}

/** 2026-12-05T05:10:00Z — the newest row of the 46042-shaped file. */
const BUOY_T0 = Date.UTC(2026, 11, 5, 5, 10);

/**
 * A 46042-shaped file: `count` rows 10 minutes apart from BUOY_T0 back, every row's wind and
 * pressure distinct, and waves only on every third row starting 20 minutes back — so the newest
 * row has MM waves and the top-level wave block resolves from the row 20 minutes earlier.
 */
function buoyFile(count: number): string {
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    rows.push(
      rtRow(BUOY_T0 - i * 600_000, {
        WDIR: String((350 + i * 10) % 360),
        WSPD: (9 + i / 10).toFixed(1),
        GST: (11 + i / 10).toFixed(1),
        ...(i % 3 === 2 && { WVHT: '4.2', DPD: '16', APD: '9.7', MWD: '305' }),
        PRES: (1022.7 - i / 10).toFixed(1),
        ATMP: '14.6',
        WTMP: '19.2',
        DEWP: '7.3',
      }),
    );
  }
  return `${RT_HEADER}${rows.join('\n')}\n`;
}

/** 2026-10-29T15:18:00Z — the newest row of the HCGN7-shaped relay file. */
const RELAY_T0 = Date.UTC(2026, 9, 29, 15, 18);

/**
 * An HCGN7-shaped relay file: `count` rows 6 minutes apart, no wave sensor, and wind missing
 * on the newest row only — so the top-level wind block resolves from the row 6 minutes earlier.
 */
function relayFile(count: number): string {
  const rows: string[] = [];
  for (let i = 0; i < count; i++) {
    rows.push(
      rtRow(RELAY_T0 - i * 360_000, {
        ...(i > 0 && { WDIR: String(i * 10), WSPD: (7 + i / 10).toFixed(1), GST: '8.2' }),
        PRES: (1024.3 - i / 10).toFixed(1),
        WTMP: '18.8',
      }),
    );
  }
  return `${RT_HEADER}${rows.join('\n')}\n`;
}

/** Live activestations.xml rows for the two stations the recent-observation cases read. */
const RECENT_CATALOG = `<?xml version="1.0" encoding="utf-8"?><stations created="2026-12-05T05:20:00UTC" count="2">
<station id="46042" lat="36.785" lon="-122.396" elev="0" name="MONTEREY - 27NM WNW of Monterey, CA" owner="NDBC" pgm="NDBC Meteorological/Ocean" type="buoy" met="y" currents="n" waterquality="n" dart="n"/>
<station id="hcgn7" lat="35.209" lon="-75.704" elev="1.9" name="8654467 - USCG Station Hatteras, NC" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
</stations>`;

describe('noaaMarineGetConditions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setupNdbc();
  });

  it('returns full observation for a valid NDBC buoy', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(FULL_OBS);

    const input = noaaMarineGetConditions.input.parse({ station_id: '46041' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    expect(result.station_id).toBe('46041');
    expect(result.station_name).toBe('Cape Elizabeth');
    expect(result.latitude).toBe(47.35);
    expect(result.longitude).toBe(-124.73);
    expect(result.observed_at).toBe('2025-01-15T12:00:00Z');
    expect(result.source).toBe('ndbc');
    expect(result.wind_speed_ms).toBe(5.2);
    expect(result.wave_height_m).toBe(2.1);
    expect(result.water_temp_c).toBe(11.0);
    // MM fields are null
    expect(result.visibility_nmi).toBeNull();
    expect(result.tide_ft).toBeNull();
  });

  it('preserves null sensor values for sparse upstream observations (MM fields)', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(SPARSE_OBS);

    const input = noaaMarineGetConditions.input.parse({ station_id: '46041' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    // Output schema validates null values for all optional sensor fields
    expect(result.wind_speed_ms).toBeNull();
    expect(result.wave_height_m).toBeNull();
    expect(result.pressure_hpa).toBeNull();
    expect(result.water_temp_c).toBe(11.0); // sole non-null sensor
  });

  it('throws ctx.fail("buoy_not_found") when NDBC returns 404', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]);

    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    vi.spyOn(svc, 'fetchObservation').mockRejectedValue(
      notFound('NDBC buoy XXXXX not found — verify the station ID.', {
        stationId: 'XXXXX',
        reason: 'buoy_not_found',
      }),
    );

    const input = noaaMarineGetConditions.input.parse({ station_id: 'XXXXX' });
    await expect(noaaMarineGetConditions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
  });

  it('preserves no_sensor_data when the buoy file exists but all sensors are missing', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]);

    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    // Service-level notFound for an existing-but-empty file carries reason: 'no_sensor_data'.
    vi.spyOn(svc, 'fetchObservation').mockRejectedValue(
      notFound('NDBC buoy TEST1 has all sensor fields missing — buoy offline or sensor failure.', {
        stationId: 'TEST1',
        reason: 'no_sensor_data',
      }),
    );

    const input = noaaMarineGetConditions.input.parse({ station_id: 'TEST1' });
    await expect(noaaMarineGetConditions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'no_sensor_data' },
    });
  });

  it('maps a bare NotFound 404 (no reason) to buoy_not_found', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]);

    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    // fetchWithTimeout throws a 404 before the service's own check runs: status, no reason.
    vi.spyOn(svc, 'fetchObservation').mockRejectedValue(notFound('HTTP 404', { status: 404 }));

    const input = noaaMarineGetConditions.input.parse({ station_id: 'ZZZZZ' });
    await expect(noaaMarineGetConditions.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'buoy_not_found' },
    });
  });

  // --- #17: a station with no active-stations entry has unknown coordinates, not 0, 0 ---

  it('falls back to station_id as name and null coordinates when station not in active list', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]); // station not in list
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(FULL_OBS);

    // OSTF1 serves a live .txt file and is absent from activestations.xml.
    const input = noaaMarineGetConditions.input.parse({ station_id: 'OSTF1' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    // A station ID is an honest label for a station; 0, 0 is a point in the Gulf of Guinea.
    expect(result.station_name).toBe('OSTF1');
    expect(result.latitude).toBeNull();
    expect(result.longitude).toBeNull();
    expect(Object.values(result)).not.toContain(0);
  });

  it('keeps a real catalog zero on one axis as 0, not null', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([EQUATORIAL_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(FULL_OBS);

    const input = noaaMarineGetConditions.input.parse({ station_id: '15002' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    expect(result.latitude).toBe(0);
    expect(result.longitude).toBe(95.28);
  });

  it('returns catalog coordinates unchanged for a station present in the list', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(FULL_OBS);

    const input = noaaMarineGetConditions.input.parse({ station_id: '46041' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    expect(result.latitude).toBe(47.35);
    expect(result.longitude).toBe(-124.73);
  });

  it('declares nullable coordinates the same way the sibling NDBC tools do', async () => {
    const { noaaMarineGetCurrentProfile } = await import(
      '@/mcp-server/tools/definitions/noaa-marine-get-current-profile.tool.js'
    );
    const { noaaMarineGetOceanObservations } = await import(
      '@/mcp-server/tools/definitions/noaa-marine-get-ocean-observations.tool.js'
    );

    for (const axis of ['latitude', 'longitude'] as const) {
      for (const sibling of [noaaMarineGetCurrentProfile, noaaMarineGetOceanObservations]) {
        expect(noaaMarineGetConditions.output.shape[axis].safeParse(null).success).toBe(
          sibling.output.shape[axis].safeParse(null).success,
        );
      }
      expect(noaaMarineGetConditions.output.shape[axis].safeParse(null).success).toBe(true);
    }
  });

  // --- #20: a malformed-upstream failure is not reclassified as a NotFound reason ---

  it('lets a ServiceUnavailable from the parser pass through unreclassified', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]);

    const { serviceUnavailable } = await import('@cyanheads/mcp-ts-core/errors');
    vi.spyOn(svc, 'fetchObservation').mockRejectedValue(
      serviceUnavailable(
        "NDBC realtime file for BADTS carries no row with a valid observation timestamp — every row's time columns are malformed upstream.",
        { stationId: 'BADTS' },
      ),
    );

    const input = noaaMarineGetConditions.input.parse({ station_id: 'BADTS' });
    const err = await Promise.resolve(noaaMarineGetConditions.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    expect((err as { code: number }).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    // Distinct from both declared NotFound reasons (#6).
    expect((err as { data?: { reason?: string } }).data?.reason).toBeUndefined();
  });

  // --- #11: discovery guidance must not route callers back to the failing search ---

  it('points every recovery path at a capability-filtered NDBC search', () => {
    const recoveries = noaaMarineGetConditions.errors!.map((e) => e.recovery);
    expect(recoveries).toHaveLength(2);
    for (const recovery of recoveries) {
      expect(recovery).toContain('noaa_marine_find_stations');
      expect(recovery).toContain('types=["met"]');
    }
  });

  it('does not advertise an unfiltered NDBC search as the way to find station IDs', () => {
    const surfaces = [
      noaaMarineGetConditions.description,
      ...noaaMarineGetConditions.errors!.map((e) => e.recovery),
    ];
    for (const text of surfaces) {
      // The circular guidance was a bare source="ndbc" pointer with no capability filter.
      const pointers = text!.match(/source="ndbc"(?!\s+and\s+types)/g) ?? [];
      expect(pointers).toEqual([]);
    }
  });

  it('names the met filter in the buoy_not_found message, not just the recovery', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });
    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([]);
    const { notFound } = await import('@cyanheads/mcp-ts-core/errors');
    vi.spyOn(svc, 'fetchObservation').mockRejectedValue(notFound('HTTP 404', { status: 404 }));

    const input = noaaMarineGetConditions.input.parse({ station_id: 'EBSW1' });
    const err = await Promise.resolve(noaaMarineGetConditions.handler(input, ctx)).catch(
      (e: unknown) => e,
    );

    // Sibling tools already name the capability filter in the message — match them, so the
    // message cannot send a caller back to the unfiltered search that produced the bad ID.
    expect((err as Error).message).toContain('types=["met"]');
    expect((err as Error).message).not.toMatch(/noaa_marine_find_stations\.$/);
  });

  it('carries the met caveat rather than promising conditions data', () => {
    // hasMet is a strong but imperfect predictor — station 44033 is flagged met="n" and
    // still serves live wind/air-temp. The description must not overpromise.
    expect(noaaMarineGetConditions.description).toContain('most likely');
  });

  it('format renders station name, observation timestamp, and sensor values', () => {
    const output = {
      station_id: '46041',
      station_name: 'Cape Elizabeth',
      latitude: 47.35,
      longitude: -124.73,
      observed_at: '2025-01-15T12:00:00Z',
      observation_age_minutes: 0,
      waves_observed_at: '2025-01-15T12:00:00Z',
      source: 'ndbc',
      wind_direction_deg: 270,
      wind_speed_ms: 5.2,
      gust_speed_ms: 7.1,
      wave_height_m: 2.1,
      dominant_period_sec: 14,
      average_period_sec: 9.0,
      mean_wave_direction_deg: 275,
      pressure_hpa: 1013.5,
      air_temp_c: 12.3,
      water_temp_c: 11.0,
      dew_point_c: 8.5,
      visibility_nmi: null,
      tide_ft: null,
    };
    const blocks = noaaMarineGetConditions.format!(output);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('Cape Elizabeth');
    expect(text).toContain('46041');
    expect(text).toContain('2025-01-15T12:00:00Z');
    expect(text).toContain('5.2 m/s');
    expect(text).toContain('2.1 m');
    // JS renders 11.0 as '11', then ' °C' is appended
    expect(text).toContain('11');
    expect(text).toContain('°C');
  });

  it('format marks null sensor values as "not reported"', () => {
    const blocks = noaaMarineGetConditions.format!(NULL_OUTPUT);
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('not reported');
    expect(text).not.toContain('null');
  });

  // --- #17: unknown coordinates render as unknown, never as a coordinate pair ---

  it('format renders unknown coordinates rather than a fabricated position', () => {
    const blocks = noaaMarineGetConditions.format!({
      ...NULL_OUTPUT,
      latitude: null,
      longitude: null,
    });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toContain('**Location:** unknown, unknown');
    expect(text).not.toContain('**Location:** 0, 0');
  });

  it('format renders both coordinates when the catalog has them', () => {
    const blocks = noaaMarineGetConditions.format!(NULL_OUTPUT);
    expect((blocks[0] as { text: string }).text).toContain('**Location:** 47.35, -124.73');
  });

  // --- #24: the resolved wave block carries its own timestamp on both surfaces ---

  it('returns the wave block timestamp in structuredContent', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue({
      ...FULL_OBS,
      observedAt: '2026-09-17T15:10:00Z',
      wavesObservedAt: '2026-09-17T14:50:00Z',
    });

    const input = noaaMarineGetConditions.input.parse({ station_id: '46041' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    expect(result.observed_at).toBe('2026-09-17T15:10:00Z');
    expect(result.waves_observed_at).toBe('2026-09-17T14:50:00Z');
    expect(noaaMarineGetConditions.output.safeParse(result).success).toBe(true);
  });

  it('returns a null wave timestamp when no wave sample resolved', async () => {
    const ctx = createMockContext({ errors: noaaMarineGetConditions.errors });

    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(SPARSE_OBS);

    const input = noaaMarineGetConditions.input.parse({ station_id: '46041' });
    const result = await noaaMarineGetConditions.handler(input, ctx);

    expect(result.waves_observed_at).toBeNull();
    expect(result.wave_height_m).toBeNull();
  });

  it('format renders the wave block timestamp beside the wave values', () => {
    const blocks = noaaMarineGetConditions.format!({
      ...NULL_OUTPUT,
      observed_at: '2026-09-17T15:10:00Z',
      waves_observed_at: '2026-09-17T14:50:00Z',
      wave_height_m: 1.5,
      dominant_period_sec: 9,
      average_period_sec: 6.4,
      mean_wave_direction_deg: 306,
    });
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('2026-09-17T14:50:00Z');
    expect(text).toContain('1.5 m');
    // A caller must not read the 14:50 wave sample as a 15:10 value.
    expect(text).toContain('2026-09-17T15:10:00Z');
  });

  it('format marks a missing wave timestamp rather than omitting the line', () => {
    const blocks = noaaMarineGetConditions.format!({ ...NULL_OUTPUT, waves_observed_at: null });
    const text = (blocks[0] as { text: string }).text;
    expect(text).toMatch(/Sampled at: not reported/);
    expect(text).not.toContain('null');
  });

  // --- #24 disclosure: a block older than observed_at that no output field dates ---

  it('carries the stale-reading notice on structuredContent and content[]', async () => {
    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    // Live 46119 shape: wind resolved from the row 10 minutes before the newest.
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue({
      ...FULL_OBS,
      observedAt: '2026-09-17T15:55:00Z',
      wavesObservedAt: null,
      waveHeightM: null,
      dominantPeriodSec: null,
      averagePeriodSec: null,
      meanWaveDirectionDeg: null,
      staleGroups: [{ group: 'wind', observedAt: '2026-09-17T15:45:00Z' }],
    });

    const result = await runToolContract(noaaMarineGetConditions, { station_id: '46119' });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as Record<string, unknown>;
    // The notice names the output fields the caller holds, not the internal block name.
    expect(structured.notice).toContain('wind_speed_ms');
    expect(structured.notice).toContain('2026-09-17T15:45:00Z');
    expect(structured.notice).toContain('2026-09-17T15:55:00Z');

    const text = result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
    expect(text).toContain('wind_speed_ms');
    expect(text).toContain('2026-09-17T15:45:00Z');
  });

  it('leaves the wave block out of the notice — waves_observed_at already dates it', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-09-17T15:20:00Z'));
    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue({
      ...FULL_OBS,
      observedAt: '2026-09-17T15:10:00Z',
      wavesObservedAt: '2026-09-17T14:50:00Z',
      staleGroups: [{ group: 'wave', observedAt: '2026-09-17T14:50:00Z' }],
    });

    const result = await runToolContract(noaaMarineGetConditions, { station_id: '46041' });
    const structured = result.structuredContent as Record<string, unknown>;

    expect(structured.waves_observed_at).toBe('2026-09-17T14:50:00Z');
    expect(structured.notice).toBeUndefined();
  });

  it('emits no notice when every block came from the newest row', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2025-01-15T15:00:00Z'));
    const { getNdbcService } = await import('@/services/ndbc/ndbc-service.js');
    const svc = getNdbcService();
    vi.spyOn(svc, 'getActiveStations').mockResolvedValue([NDBC_STATION]);
    vi.spyOn(svc, 'fetchObservation').mockResolvedValue(FULL_OBS);

    const result = await runToolContract(noaaMarineGetConditions, { station_id: '46041' });

    expect((result.structuredContent as Record<string, unknown>).notice).toBeUndefined();
    expect(result.structuredContent).toHaveProperty('observation_age_minutes', 180);
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('**Observation age:** 180 minutes');
    expect(text).not.toContain('may have stopped reporting');
  });

  it('does not claim a fixed ten-minute observation cadence', () => {
    // Measured row cadence across the live draw: 5, 6, 10, 15, 20, 30, and 60 minutes.
    expect(noaaMarineGetConditions.description).not.toMatch(/every 10 minutes/);
    expect(noaaMarineGetConditions.description).not.toMatch(/10–20 minutes old/);
    expect(noaaMarineGetConditions.description).toContain('waves_observed_at');
  });

  // --- #46: a CO-OPS station ID reads the NDBC station that relays that gauge's met sensors ---

  describe('CO-OPS ID resolution (fetch-level: real service, parser, and status mapping)', () => {
    /** Live activestations.xml rows (2026-10-29). DUP1/DUP2 are a synthetic two-met-relay gauge. */
    const CATALOG = `<?xml version="1.0" encoding="utf-8"?><stations created="2026-10-29T15:50:03UTC" count="7">
<station id="46041" lat="47.351" lon="-124.741" elev="0" name="CAPE ELIZABETH - 45NM NW of Aberdeen, WA" owner="NDBC" pgm="NDBC Meteorological/Ocean" type="buoy" met="y" currents="n" waterquality="n" dart="n"/>
<station id="hcgn7" lat="35.209" lon="-75.704" elev="1.9" name="8654467 - USCG Station Hatteras, NC" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
<station id="nlhc3" lat="41.372" lon="-72.096" elev="2.4" name="8461490 - New London, CT" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
<station id="nlnc3" lat="41.361" lon="-72.09" elev="2.4" name="8461490 - New London, CT" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="n" currents="n" waterquality="n" dart="n"/>
<station id="tshf1" lat="27.929" lon="-82.426" elev="2.1" name="8726679  - East Bay Causeway, FL" owner="NOAA NOS PORTS" pgm="NOS/CO-OPS" type="fixed" met="n" currents="n" waterquality="n" dart="n"/>
<station id="anta2" lat="61.238" lon="-149.89" elev="7.4" name="9455920 - Anchorage, AK" owner="NOS" pgm="NOS/CO-OPS" type="fixed" met="n" currents="n" waterquality="n" dart="n"/>
<station id="dup1" lat="40.0" lon="-70.0" elev="1" name="1234567 - Twin Gauge" owner="NOS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
<station id="dup2" lat="40.1" lon="-70.1" elev="1" name="1234567 - Twin Gauge" owner="NOS" type="fixed" met="y" currents="n" waterquality="n" dart="n"/>
</stations>`;

    /** HCGN7's live shape: a fixed station — wind, pressure, water temp; no wave sensor. */
    const RELAY_TXT = `${RT_HEADER}2026 10 29 15 18  10  7.2  8.2    MM    MM    MM  MM 1024.3    MM  18.8    MM   MM   MM    MM\n`;
    /** Newest row carries no wind; the wind block resolves from the row 6 minutes earlier. */
    const STALE_WIND_TXT = `${RT_HEADER}2026 10 29 15 18  MM   MM   MM    MM    MM    MM  MM 1024.3    MM  18.8    MM   MM   MM    MM\n2026 10 29 15 12  10  7.2  8.2    MM    MM    MM  MM 1024.2    MM  18.8    MM   MM   MM    MM\n`;
    const ALL_MM_TXT = `${RT_HEADER}2026 10 29 15 18  MM   MM   MM    MM    MM    MM  MM     MM    MM    MM    MM   MM   MM    MM\n`;
    const BUOY_TXT = `${RT_HEADER}2026 10 29 15 20 270  5.2  7.1   2.1    14   9.0 275 1013.5  12.3  11.0   8.5   MM   MM    MM\n`;

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-29T15:25:00Z'));
    });

    it('makes the same two requests as before on the hit path, with no resolution fields', async () => {
      const requested = routeNdbc({ [CATALOG_URL]: CATALOG, [realtimeUrl('46041')]: BUOY_TXT });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '46041' });

      expect(result.isError).toBeFalsy();
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('46041')]);
      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured.station_id).toBe('46041');
      expect(structured).not.toHaveProperty('coops_station_id');
      expect(structured.notice).toBeUndefined();
      expect(textOf(result)).not.toContain('CO-OPS');
    });

    it('keeps the unchanged buoy_not_found message when no station name carries the ID', async () => {
      const requested = routeNdbc({ [CATALOG_URL]: CATALOG, [realtimeUrl('9999991')]: 404 });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '9999991' });

      expect(result.isError).toBe(true);
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('9999991')]);
      const error = errorOf(result);
      expect(error.data.reason).toBe('buoy_not_found');
      expect(error.message).toBe(
        'NDBC has no observation file for station 9999991 — use noaa_marine_find_stations with source="ndbc" and types=["met"] to find a conditions-capable station.',
      );
    });

    it('never looks for a relay when the requested ID fails no_sensor_data', async () => {
      // HCGN7 itself is offline: its file exists, every sensor is MM. That is not a miss.
      const requested = routeNdbc({ [CATALOG_URL]: CATALOG, [realtimeUrl('HCGN7')]: ALL_MM_TXT });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: 'HCGN7' });

      expect(requested).toEqual([CATALOG_URL, realtimeUrl('HCGN7')]);
      expect(errorOf(result).data.reason).toBe('no_sensor_data');
    });

    it('reads a CO-OPS ID through its NDBC relay on both surfaces', async () => {
      const requested = routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('8654467')]: 404,
        [realtimeUrl('HCGN7')]: RELAY_TXT,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '8654467' });

      expect(result.isError).toBeFalsy();
      // The miss path adds exactly one request: the relay's file. The catalog is not refetched.
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('8654467'), realtimeUrl('HCGN7')]);

      const structured = result.structuredContent as Record<string, unknown>;
      expect(structured).toMatchObject({
        station_id: 'HCGN7',
        coops_station_id: '8654467',
        station_name: '8654467 - USCG Station Hatteras, NC',
        latitude: 35.209,
        longitude: -75.704,
        observed_at: '2026-10-29T15:18:00Z',
        wind_speed_ms: 7.2,
        pressure_hpa: 1024.3,
        water_temp_c: 18.8,
        wave_height_m: null,
      });
      expect(structured.notice).toBe('CO-OPS station 8654467 read through its NDBC relay HCGN7.');
      expect(noaaMarineGetConditions.output.safeParse(structured).success).toBe(true);

      const text = textOf(result);
      expect(text).toContain('(HCGN7)');
      expect(text).toContain('**CO-OPS station:** 8654467');
      expect(text).toContain('CO-OPS station 8654467 read through its NDBC relay HCGN7.');
      expect(text).toContain('**Location:** 35.209, -75.704');
    });

    it('keeps the met-flagged relay when a gauge has two (8461490 → NLHC3, not NLNC3)', async () => {
      const requested = routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('8461490')]: 404,
        [realtimeUrl('NLHC3')]: RELAY_TXT,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '8461490' });

      expect(result.isError).toBeFalsy();
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('8461490'), realtimeUrl('NLHC3')]);
      expect(result.structuredContent).toMatchObject({
        station_id: 'NLHC3',
        coops_station_id: '8461490',
        latitude: 41.372,
        longitude: -72.096,
      });
    });

    it('matches a relay name with a run of spaces before the dash (8726679 → TSHF1)', async () => {
      routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('8726679')]: 404,
        [realtimeUrl('TSHF1')]: RELAY_TXT,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '8726679' });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        station_id: 'TSHF1',
        coops_station_id: '8726679',
      });
    });

    it('fails buoy_not_found naming both IDs when the relay has no file', async () => {
      const requested = routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('9455920')]: 404,
        [realtimeUrl('ANTA2')]: 404,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '9455920' });

      expect(requested).toEqual([CATALOG_URL, realtimeUrl('9455920'), realtimeUrl('ANTA2')]);
      const error = errorOf(result);
      expect(error.data.reason).toBe('buoy_not_found');
      expect(error.message).toContain('9455920');
      expect(error.message).toContain('ANTA2');
      expect(error.message).toContain('types=["met"]');
      expect(textOf(result)).toContain('ANTA2');
    });

    it('fails no_sensor_data naming both IDs when the relay file is all MM', async () => {
      routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('8654467')]: 404,
        [realtimeUrl('HCGN7')]: ALL_MM_TXT,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '8654467' });

      const error = errorOf(result);
      expect(error.data.reason).toBe('no_sensor_data');
      expect(error.message).toContain('8654467');
      expect(error.message).toContain('HCGN7');
    });

    it('fails buoy_not_found naming every match when the met flag leaves more than one', async () => {
      const requested = routeNdbc({ [CATALOG_URL]: CATALOG, [realtimeUrl('1234567')]: 404 });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '1234567' });

      // Neither relay is read: guessing between two met relays would be a silent choice.
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('1234567')]);
      const error = errorOf(result);
      expect(error.data.reason).toBe('buoy_not_found');
      expect(error.message).toContain('DUP1');
      expect(error.message).toContain('DUP2');
      expect(error.message).toContain('1234567');
    });

    it('joins the resolution and stale-block sentences into one notice', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-29T18:18:01Z'));
      routeNdbc({
        [CATALOG_URL]: CATALOG,
        [realtimeUrl('8654467')]: 404,
        [realtimeUrl('HCGN7')]: STALE_WIND_TXT,
      });

      const result = await runToolContract(noaaMarineGetConditions, { station_id: '8654467' });

      expect(result.isError).toBeFalsy();
      const notice = (result.structuredContent as Record<string, unknown>).notice as string;
      // notice is last-write-wins: one sentence must not replace the other.
      expect(notice).toContain('CO-OPS station 8654467 read through its NDBC relay HCGN7.');
      expect(notice).toContain(
        'wind_direction_deg, wind_speed_ms, gust_speed_ms at 2026-10-29T15:12:00Z',
      );
      expect(textOf(result)).toContain('CO-OPS station 8654467 read through its NDBC relay HCGN7.');
      expect(textOf(result)).toContain('2026-10-29T15:12:00Z');
      expect(result.structuredContent).toMatchObject({
        observation_age_minutes: 180,
        observed_at: '2026-10-29T15:18:00Z',
        wind_speed_ms: 7.2,
      });
      expect(notice).toContain('may have stopped reporting');
      expect(notice).toContain('types=["met"]');
      expect(textOf(result)).toContain('**Observation age:** 180 minutes');
      expect(textOf(result)).toContain(notice);
    });
  });

  it('describes station_id as the station read, and names the CO-OPS route, on every surface', () => {
    const outputStationId = noaaMarineGetConditions.output.shape.station_id.description!;
    expect(outputStationId).not.toMatch(/echoed from the request/i);
    expect(noaaMarineGetConditions.input.shape.station_id.description).toMatch(/CO-OPS/);
    expect(noaaMarineGetConditions.description).toMatch(/CO-OPS/);
    const notFound = noaaMarineGetConditions.errors!.find((e) => e.reason === 'buoy_not_found')!;
    expect(notFound.when).toMatch(/CO-OPS/);
  });

  // --- #67: the default call is pinned byte for byte, at the fetch level ---

  describe('default output (characterization, fetch-level)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    /** Each case: the routed files, the clock, and today's exact output for the call. */
    const cases = [
      {
        name: 'buoy whose newest row has MM waves (46042)',
        routes: { [CATALOG_URL]: RECENT_CATALOG, [realtimeUrl('46042')]: buoyFile(30) },
        now: '2026-12-05T05:25:00Z',
        input: { station_id: '46042' },
        structured:
          '{"station_id":"46042","station_name":"MONTEREY - 27NM WNW of Monterey, CA","latitude":36.785,"longitude":-122.396,"observed_at":"2026-12-05T05:10:00Z","observation_age_minutes":15,"source":"ndbc","wind_direction_deg":350,"wind_speed_ms":9,"gust_speed_ms":11,"wave_height_m":4.2,"dominant_period_sec":16,"average_period_sec":9.7,"mean_wave_direction_deg":305,"waves_observed_at":"2026-12-05T04:50:00Z","pressure_hpa":1022.7,"air_temp_c":14.6,"water_temp_c":19.2,"dew_point_c":7.3,"visibility_nmi":null,"tide_ft":null}',
        text: '## Marine Conditions — MONTEREY - 27NM WNW of Monterey, CA (46042)\n**Observed at:** 2026-12-05T05:10:00Z · **Observation age:** 15 minutes · **Source:** ndbc\n**Location:** 36.785, -122.396\n\n### Wind\nDirection: 350 °T · Speed: 9 m/s · Gust: 11 m/s\n\n### Waves\nHeight: 4.2 m · Dominant period: 16 s · Avg period: 9.7 s\nDirection: 305 °T\nSampled at: 2026-12-05T04:50:00Z\n\n### Atmospheric\nPressure: 1022.7 hPa · Air temp: 14.6 °C · Dew point: 7.3 °C\n\n### Water\nSea surface temp: 19.2 °C',
      },
      {
        name: 'CO-OPS relay with a stale wind block and an old newest row (8654467 → HCGN7)',
        routes: {
          [CATALOG_URL]: RECENT_CATALOG,
          [realtimeUrl('8654467')]: 404,
          [realtimeUrl('HCGN7')]: relayFile(30),
        },
        now: '2026-10-29T18:18:01Z',
        input: { station_id: '8654467' },
        structured:
          '{"station_id":"HCGN7","coops_station_id":"8654467","station_name":"8654467 - USCG Station Hatteras, NC","latitude":35.209,"longitude":-75.704,"observed_at":"2026-10-29T15:18:00Z","observation_age_minutes":180,"source":"ndbc","wind_direction_deg":10,"wind_speed_ms":7.1,"gust_speed_ms":8.2,"wave_height_m":null,"dominant_period_sec":null,"average_period_sec":null,"mean_wave_direction_deg":null,"waves_observed_at":null,"pressure_hpa":1024.3,"air_temp_c":null,"water_temp_c":18.8,"dew_point_c":null,"visibility_nmi":null,"tide_ft":null,"notice":"CO-OPS station 8654467 read through its NDBC relay HCGN7. Measured before observed_at (2026-10-29T15:18:00Z) — wind_direction_deg, wind_speed_ms, gust_speed_ms at 2026-10-29T15:12:00Z. NDBC writes each block of columns on its own cycle, so a block is read from the most recent row within 90 minutes that carried it. The latest observation is 180 minutes old. The station may have stopped reporting. Use noaa_marine_find_stations with source=\\"ndbc\\" and types=[\\"met\\"] to find other candidate stations."}',
        text: '## Marine Conditions — 8654467 - USCG Station Hatteras, NC (HCGN7)\n**Observed at:** 2026-10-29T15:18:00Z · **Observation age:** 180 minutes · **Source:** ndbc\n**Location:** 35.209, -75.704\n**CO-OPS station:** 8654467 (met sensors relayed by NDBC station HCGN7)\n\n### Wind\nDirection: 10 °T · Speed: 7.1 m/s · Gust: 8.2 m/s\n\n### Waves\nHeight: not reported · Dominant period: not reported · Avg period: not reported\nDirection: not reported\nSampled at: not reported\n\n### Atmospheric\nPressure: 1024.3 hPa · Air temp: not reported · Dew point: not reported\n\n### Water\nSea surface temp: 18.8 °C\n\n\n> CO-OPS station 8654467 read through its NDBC relay HCGN7. Measured before observed_at (2026-10-29T15:18:00Z) — wind_direction_deg, wind_speed_ms, gust_speed_ms at 2026-10-29T15:12:00Z. NDBC writes each block of columns on its own cycle, so a block is read from the most recent row within 90 minutes that carried it. The latest observation is 180 minutes old. The station may have stopped reporting. Use noaa_marine_find_stations with source="ndbc" and types=["met"] to find other candidate stations.',
      },
    ];

    // Every case runs with limit omitted and with limit 1: both must be today's output exactly.
    const calls = cases.flatMap((c) => [
      { ...c, label: 'limit omitted', call: c.input },
      { ...c, label: 'limit 1', call: { ...c.input, limit: 1 } },
    ]);

    it.each(calls)('$name, $label: structuredContent and content[] as today', async (c) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse(c.now));
      routeNdbc(c.routes);

      const result = await runToolContract(noaaMarineGetConditions, c.call);

      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result.structuredContent)).toBe(c.structured);
      expect(textOf(result)).toBe(c.text);
    });
  });

  // --- #67: limit > 1 adds the newest rows, each as the file holds it ---

  describe('recent_observations (fetch-level)', () => {
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    beforeEach(() => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-05T05:25:00Z'));
    });

    const structuredOf = (result: { structuredContent?: unknown }) =>
      result.structuredContent as Record<string, unknown> & {
        recent_observations?: Record<string, unknown>[];
      };

    /** A row of the 13 sensor fields where only the given ones are reported. */
    const row = (observedAt: string, values: Record<string, number>) => ({
      observed_at: observedAt,
      wind_direction_deg: null,
      wind_speed_ms: null,
      gust_speed_ms: null,
      wave_height_m: null,
      dominant_period_sec: null,
      average_period_sec: null,
      mean_wave_direction_deg: null,
      pressure_hpa: null,
      air_temp_c: null,
      water_temp_c: null,
      dew_point_c: null,
      visibility_nmi: null,
      tide_ft: null,
      ...values,
    });

    const TABLE_HEADER =
      '| observed_at | wind_direction_deg | wind_speed_ms | gust_speed_ms | wave_height_m | dominant_period_sec | average_period_sec | mean_wave_direction_deg | pressure_hpa | air_temp_c | water_temp_c | dew_point_c | visibility_nmi | tide_ft |';

    it('returns the newest three rows, newest first, each raw on both surfaces', async () => {
      const requested = routeNdbc({
        [CATALOG_URL]: RECENT_CATALOG,
        [realtimeUrl('46042')]: buoyFile(30),
      });

      const result = await runToolContract(noaaMarineGetConditions, {
        station_id: '46042',
        limit: 3,
      });

      expect(result.isError).toBeFalsy();
      // No request is added: the rows come from the file already read.
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('46042')]);
      const structured = structuredOf(result);
      const sensors = { air_temp_c: 14.6, water_temp_c: 19.2, dew_point_c: 7.3 };
      expect(structured.recent_observations).toEqual([
        row('2026-12-05T05:10:00Z', {
          wind_direction_deg: 350,
          wind_speed_ms: 9,
          gust_speed_ms: 11,
          pressure_hpa: 1022.7,
          ...sensors,
        }),
        row('2026-12-05T05:00:00Z', {
          wind_direction_deg: 0,
          wind_speed_ms: 9.1,
          gust_speed_ms: 11.1,
          pressure_hpa: 1022.6,
          ...sensors,
        }),
        row('2026-12-05T04:50:00Z', {
          wind_direction_deg: 10,
          wind_speed_ms: 9.2,
          gust_speed_ms: 11.2,
          wave_height_m: 4.2,
          dominant_period_sec: 16,
          average_period_sec: 9.7,
          mean_wave_direction_deg: 305,
          pressure_hpa: 1022.5,
          ...sensors,
        }),
      ]);
      // The top level keeps today's meaning: the wave block from the row 20 minutes back.
      expect(structured).toMatchObject({
        observed_at: '2026-12-05T05:10:00Z',
        observation_age_minutes: 15,
        wave_height_m: 4.2,
        waves_observed_at: '2026-12-05T04:50:00Z',
        wind_speed_ms: 9,
      });
      expect(structured.notice).toBeUndefined();
      expect(structured.truncated).toBe(true);
      expect(noaaMarineGetConditions.output.safeParse(structured).success).toBe(true);

      const text = textOf(result);
      expect(text).toContain('**Truncated:** yes — the realtime file holds rows older than these.');
      expect(text).toContain(TABLE_HEADER);
      expect(text).toContain(
        '| 2026-12-05T05:10:00Z | 350 | 9 | 11 | — | — | — | — | 1022.7 | 14.6 | 19.2 | 7.3 | — | — |',
      );
      expect(text).toContain(
        '| 2026-12-05T05:00:00Z | 0 | 9.1 | 11.1 | — | — | — | — | 1022.6 | 14.6 | 19.2 | 7.3 | — | — |',
      );
      expect(text).toContain(
        '| 2026-12-05T04:50:00Z | 10 | 9.2 | 11.2 | 4.2 | 16 | 9.7 | 305 | 1022.5 | 14.6 | 19.2 | 7.3 | — | — |',
      );
      expect(text).not.toContain('2026-12-05T04:40:00Z');
    });

    it('returns every row when the file holds fewer than limit', async () => {
      routeNdbc({ [CATALOG_URL]: RECENT_CATALOG, [realtimeUrl('46042')]: buoyFile(2) });

      const result = await runToolContract(noaaMarineGetConditions, {
        station_id: '46042',
        limit: 5,
      });

      expect(result.isError).toBeFalsy();
      const rows = structuredOf(result).recent_observations!;
      expect(rows.map((r) => r.observed_at)).toEqual([
        '2026-12-05T05:10:00Z',
        '2026-12-05T05:00:00Z',
      ]);
      expect(structuredOf(result).notice).toBeUndefined();
      expect(structuredOf(result).truncated).toBe(false);
      expect(textOf(result)).toContain(
        '**Truncated:** no — these are every row the realtime file holds.',
      );
    });

    it("returns the relay's rows for a CO-OPS ID read through its NDBC relay", async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-29T15:25:00Z'));
      const requested = routeNdbc({
        [CATALOG_URL]: RECENT_CATALOG,
        [realtimeUrl('8654467')]: 404,
        [realtimeUrl('HCGN7')]: relayFile(30),
      });

      const result = await runToolContract(noaaMarineGetConditions, {
        station_id: '8654467',
        limit: 3,
      });

      expect(result.isError).toBeFalsy();
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('8654467'), realtimeUrl('HCGN7')]);
      const structured = structuredOf(result);
      expect(structured).toMatchObject({ station_id: 'HCGN7', coops_station_id: '8654467' });
      expect(structured.recent_observations).toEqual([
        row('2026-10-29T15:18:00Z', { pressure_hpa: 1024.3, water_temp_c: 18.8 }),
        row('2026-10-29T15:12:00Z', {
          wind_direction_deg: 10,
          wind_speed_ms: 7.1,
          gust_speed_ms: 8.2,
          pressure_hpa: 1024.2,
          water_temp_c: 18.8,
        }),
        row('2026-10-29T15:06:00Z', {
          wind_direction_deg: 20,
          wind_speed_ms: 7.2,
          gust_speed_ms: 8.2,
          pressure_hpa: 1024.1,
          water_temp_c: 18.8,
        }),
      ]);
      // The top-level wind block still resolves from the row 6 minutes back.
      expect(structured).toMatchObject({ wind_speed_ms: 7.1, wind_direction_deg: 10 });
    });

    it('clamps limit 25 to 24 rows and joins the clamp into the one notice', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-29T18:18:01Z'));
      const requested = routeNdbc({
        [CATALOG_URL]: RECENT_CATALOG,
        [realtimeUrl('8654467')]: 404,
        [realtimeUrl('HCGN7')]: relayFile(30),
      });

      const result = await runToolContract(noaaMarineGetConditions, {
        station_id: '8654467',
        limit: 25,
      });

      expect(result.isError).toBeFalsy();
      expect(requested).toEqual([CATALOG_URL, realtimeUrl('8654467'), realtimeUrl('HCGN7')]);
      const structured = structuredOf(result);
      const rows = structured.recent_observations!;
      expect(rows).toHaveLength(24);
      expect(rows[0]!.observed_at).toBe('2026-10-29T15:18:00Z');
      expect(rows[23]!.observed_at).toBe('2026-10-29T13:00:00Z');
      // notice is last-write-wins: clamp, relay, older-block, and freshness all reach it.
      const notice =
        'Requested limit 25; applied limit 24, the per-call cap. CO-OPS station 8654467 read through its NDBC relay HCGN7. Measured before observed_at (2026-10-29T15:18:00Z) — wind_direction_deg, wind_speed_ms, gust_speed_ms at 2026-10-29T15:12:00Z. NDBC writes each block of columns on its own cycle, so a block is read from the most recent row within 90 minutes that carried it. The latest observation is 180 minutes old. The station may have stopped reporting. Use noaa_marine_find_stations with source="ndbc" and types=["met"] to find other candidate stations.';
      expect(structured.notice).toBe(notice);
      expect(textOf(result)).toContain(`> ${notice}`);
      expect(textOf(result)).toContain('| 2026-10-29T13:00:00Z |');
    });

    it.each([2, 24, 25])(
      'fails buoy_not_found exactly as the default call does at limit %i',
      async (limit) => {
        const requested = routeNdbc({
          [CATALOG_URL]: RECENT_CATALOG,
          [realtimeUrl('9999991')]: 404,
        });

        const result = await runToolContract(noaaMarineGetConditions, {
          station_id: '9999991',
          limit,
        });

        expect(result.isError).toBe(true);
        expect(requested).toEqual([CATALOG_URL, realtimeUrl('9999991')]);
        const error = errorOf(result);
        expect(error.data.reason).toBe('buoy_not_found');
        expect(error.message).toBe(
          'NDBC has no observation file for station 9999991 — use noaa_marine_find_stations with source="ndbc" and types=["met"] to find a conditions-capable station.',
        );
      },
    );

    it.each([2, 24, 25])(
      'fails no_sensor_data exactly as the default call does at limit %i',
      async (limit) => {
        // Every sensor MM in the window, a full row 2 hours back that a row list would reach.
        const allMm = rtRow(BUOY_T0, {});
        const old = rtRow(BUOY_T0 - 120 * 60_000, { WSPD: '5.0', WTMP: '11.0' });
        const requested = routeNdbc({
          [CATALOG_URL]: RECENT_CATALOG,
          [realtimeUrl('46042')]: `${RT_HEADER}${allMm}\n${old}\n`,
        });

        const result = await runToolContract(noaaMarineGetConditions, {
          station_id: '46042',
          limit,
        });

        expect(result.isError).toBe(true);
        expect(requested).toEqual([CATALOG_URL, realtimeUrl('46042')]);
        const error = errorOf(result);
        expect(error.data.reason).toBe('no_sensor_data');
        expect(error.message).toBe(
          'NDBC buoy 46042 reported no usable sensor data — the buoy file exists but every sensor value is missing (buoy offline or sensor failure).',
        );
      },
    );
  });

  it('format renders recent rows as a table, a dash for a value the row did not report', () => {
    const blocks = noaaMarineGetConditions.format!({
      ...NULL_OUTPUT,
      recent_observations: [
        {
          observed_at: '2026-12-05T05:10:00Z',
          wind_direction_deg: 360,
          wind_speed_ms: 9,
          gust_speed_ms: 11,
          wave_height_m: null,
          dominant_period_sec: null,
          average_period_sec: null,
          mean_wave_direction_deg: null,
          pressure_hpa: 1022.7,
          air_temp_c: 14.6,
          water_temp_c: 19.2,
          dew_point_c: 7.3,
          visibility_nmi: 5.5,
          tide_ft: -0.4,
        },
      ],
    });
    const text = (blocks[0] as { text: string }).text;

    expect(text).toContain('### Recent observations (newest first)');
    expect(text).toContain(
      '| 2026-12-05T05:10:00Z | 360 | 9 | 11 | — | — | — | — | 1022.7 | 14.6 | 19.2 | 7.3 | 5.5 | -0.4 |',
    );
    expect(text).not.toContain('null');
  });

  it.each([
    [true, '**Truncated:** yes — the realtime file holds rows older than these.'],
    [false, '**Truncated:** no — these are every row the realtime file holds.'],
  ])('format renders truncated %s', (truncated, line) => {
    const blocks = noaaMarineGetConditions.format!({
      ...NULL_OUTPUT,
      recent_observations: [],
      truncated,
    });
    expect((blocks[0] as { text: string }).text).toContain(line);
  });

  it('format renders no recent-observations section when the field is absent', () => {
    const text = (noaaMarineGetConditions.format!(NULL_OUTPUT)[0] as { text: string }).text;
    expect(text).not.toContain('Recent observations');
  });
});

// Last in the file: it resets the module registry to re-read NOAA_CLAMP_LIMITS, which would
// split the statically imported service singleton from any later test's dynamic imports.
describe('noaaMarineGetConditions under NOAA_CLAMP_LIMITS=false', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('rejects limit 25 with -32602 and advertises maximum 24', async () => {
    vi.resetModules();
    vi.stubEnv('NOAA_CLAMP_LIMITS', 'false');
    const { noaaMarineGetConditions: strict } = await import(
      '@/mcp-server/tools/definitions/noaa-marine-get-conditions.tool.js'
    );

    const result = await runToolContract(strict, { station_id: '46042', limit: 25 });

    expect(result.isError).toBe(true);
    expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
    expect(strict.input.parse({ station_id: '46042', limit: 24 }).limit).toBe(24);
    const schema = z.toJSONSchema(strict.input, { io: 'input' }) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(schema.properties.limit).toMatchObject({ maximum: 24, default: 1 });
  });
});
