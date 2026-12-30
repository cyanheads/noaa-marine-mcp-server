/**
 * @fileoverview End-to-end tests for noaa_marine_get_flood_days driven through the real
 * CoopsService against the CO-OPS HTTP fake with live-captured HTF fixtures.
 * @module tests/mcp-server/tools/noaa-marine-get-flood-days.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { noaaMarineGetFloodDays } from '@/mcp-server/tools/definitions/noaa-marine-get-flood-days.tool.js';
import { noaaMarineGetMonthlyMeans } from '@/mcp-server/tools/definitions/noaa-marine-get-monthly-means.tool.js';
import { noaaMarineGetWaterLevel } from '@/mcp-server/tools/definitions/noaa-marine-get-water-level.tool.js';
import { initCoopsService } from '@/services/coops/coops-service.js';
import {
  type CoopsResponder,
  callsTo,
  coopsEndpoint,
  installCoopsFake,
} from '../../support/coops-http.js';

function readFixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');
}

const SEATTLE_ANNUAL = readFixture('htf-annual-9447130.json');
const SEATTLE_MONTHLY_2026 = readFixture('htf-monthly-9447130-2026.json');
const SEATTLE_OUTLOOK = readFixture('htf-outlook-9447130.json');
const SEATTLE_PROJECTIONS = readFixture('htf-projection-9447130.json');
const CHARLESTON_ANNUAL = readFixture('htf-annual-8665530.json');
const CHARLESTON_MONTHLY_2025 = readFixture('htf-monthly-8665530-2025.json');
const CHARLESTON_MONTHLY_2026 = readFixture('htf-monthly-8665530-2026.json');
const CHARLESTON_MONTHLY_2027 = readFixture('htf-monthly-8665530-2027.json');
const FALL_RIVER_MONTHLY_2026 = readFixture('htf-monthly-8447386-2026.json');
const ASTORIA_OUTLOOK = readFixture('htf-outlook-9439040.json');
const TEXAS_POINT_OUTLOOK = readFixture('htf-outlook-8770822.json');
const BUFFALO_ANNUAL = readFixture('htf-annual-9063020.json');
const BUFFALO_OUTLOOK = readFixture('htf-outlook-9063020.json');
const BUFFALO_PROJECTION_500 = readFixture('htf-projection-9063020.html');
const UNKNOWN_ANNUAL = readFixture('htf-annual-9999999.json');

type Result = Awaited<ReturnType<typeof runToolContract>>;

interface FloodDaysOutput {
  begin_year: number;
  end_year: number;
  notice?: string;
  outlook?: {
    high_days: number;
    issued_date: string;
    low_days: number;
    met_year: number;
    method?: string;
  };
  projections?: {
    decade: number;
    high: number | null;
    int_high: number | null;
    int_low: number | null;
    intermediate: number | null;
    low: number | null;
    severity: 'minor' | 'moderate' | 'major';
    source?: string;
  }[];
  station_id: string;
  station_name: string;
  years: {
    major_days: number | null;
    minor_days: number | null;
    missing_days: number | null;
    moderate_days: number | null;
    percent_complete: number | null;
    through_month?: number;
    year: number;
    year_to_date?: boolean;
  }[];
}

interface ErrorEnvelope {
  error: {
    code: number;
    data?: { reason?: string; recovery?: { hint?: string }; retryable?: boolean };
    message: string;
  };
}

function structuredOf(result: Result): FloodDaysOutput {
  return result.structuredContent as FloodDaysOutput;
}

function errorOf(result: Result): ErrorEnvelope['error'] {
  return (result.structuredContent as ErrorEnvelope).error;
}

function textOf(result: Result): string {
  return result.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
}

const DEFAULT_HTF_UPSTREAM: CoopsResponder = (endpoint, url) => {
  const station = url.searchParams.get('station') ?? '';
  if (endpoint === 'htf_annual') {
    if (station === '9447130') return new Response(SEATTLE_ANNUAL);
    if (station === '8665530') return new Response(CHARLESTON_ANNUAL);
    if (station === '9063020') return new Response(BUFFALO_ANNUAL);
    return new Response(UNKNOWN_ANNUAL);
  }
  if (endpoint === 'htf_monthly') {
    const year = url.searchParams.get('year');
    if (station === '9447130' && year === '2026') return new Response(SEATTLE_MONTHLY_2026);
    if (station === '8665530' && year === '2026') return new Response(CHARLESTON_MONTHLY_2026);
    if (station === '8665530' && year === '2025') return new Response(CHARLESTON_MONTHLY_2025);
    if (station === '8665530' && year === '2027') return new Response(CHARLESTON_MONTHLY_2027);
    if (station === '8447386' && year === '2026') return new Response(FALL_RIVER_MONTHLY_2026);
    return new Response(CHARLESTON_MONTHLY_2027);
  }
  if (endpoint === 'htf_outlook') {
    if (station === '9447130') return new Response(SEATTLE_OUTLOOK);
    if (station === '8665530')
      return new Response(SEATTLE_OUTLOOK.replaceAll('9447130', '8665530'));
    return new Response(BUFFALO_OUTLOOK);
  }
  if (endpoint === 'htf_projections') {
    if (station === '9447130') return new Response(SEATTLE_PROJECTIONS);
    return new Response(BUFFALO_PROJECTION_500, {
      status: 500,
      headers: { 'content-type': 'text/html' },
    });
  }
  if (endpoint === 'catalog') {
    const type = url.searchParams.get('type');
    if (type === 'waterlevels') {
      return Response.json({
        stations: [
          { id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, state: 'WA' },
          {
            id: '9063020',
            name: 'Buffalo',
            lat: 42.88,
            lng: -78.89,
            state: 'NY',
            greatlakes: true,
          },
        ],
      });
    }
    if (type === 'historicwl') {
      return Response.json({
        stations: [{ id: '1611347', name: 'Port Allen', lat: 21.9, lng: -159.6, state: 'HI' }],
      });
    }
    if (type === 'tidepredictions') {
      return Response.json({
        stations: [{ id: 'TWC1165', name: 'Peavine Pass', lat: 48.6, lng: -122.8, state: 'WA' }],
      });
    }
    return Response.json({ stations: [] });
  }
  throw new Error(`Unexpected ${endpoint}: ${url}`);
};

let http: ReturnType<typeof installCoopsFake> | undefined;

function fake(respond: CoopsResponder = DEFAULT_HTF_UPSTREAM): NonNullable<typeof http> {
  http = installCoopsFake(respond);
  return http;
}

describe('noaa_marine_get_flood_days', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
  });

  afterEach(() => {
    http?.restore();
    http = undefined;
    vi.useRealTimers();
  });

  it('advertises portable JSON Schema with include_projections default false and cross-links from sibling tools', () => {
    const inputSchema = z.toJSONSchema(noaaMarineGetFloodDays.input) as {
      properties: Record<string, Record<string, unknown>>;
    };
    expect(inputSchema.properties.include_projections?.default).toBe(false);
    expect(inputSchema.properties.end_year?.maximum).toBe(9999);

    const outputSchema = z.toJSONSchema(noaaMarineGetFloodDays.output) as unknown as {
      properties: {
        projections: {
          items: { properties: Record<string, Record<string, unknown>> };
        };
        years: {
          items: { properties: Record<string, Record<string, unknown>> };
        };
      };
    };
    expect(outputSchema.properties.projections.items.properties.source?.format).toBeUndefined();
    expect(outputSchema.properties.years.items.properties.through_month).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 12,
    });
    expect(
      String(outputSchema.properties.years.items.properties.percent_complete?.description),
    ).not.toContain('computed against elapsed days');
    expect(noaaMarineGetFloodDays.description).not.toContain('computed against elapsed days');
    expect(
      String(outputSchema.properties.years.items.properties.year_to_date?.description),
    ).not.toContain('.json');
    expect(
      String(outputSchema.properties.years.items.properties.through_month?.description),
    ).not.toContain('.json');
    expect(
      String(outputSchema.properties.years.items.properties.through_month?.description),
    ).toContain('1–11');

    // Cross-links in water-level and monthly-means tools
    expect(noaaMarineGetWaterLevel.description).toContain('noaa_marine_get_flood_days');
    expect(noaaMarineGetMonthlyMeans.description).toContain('noaa_marine_get_flood_days');
    const wlOutput = z.toJSONSchema(noaaMarineGetWaterLevel.output) as {
      properties: Record<string, { description?: string }>;
    };
    expect(wlOutput.properties.flood_thresholds?.description).toContain(
      'noaa_marine_get_flood_days',
    );
    const mmOutput = z.toJSONSchema(noaaMarineGetMonthlyMeans.output) as {
      properties: Record<string, { description?: string }>;
    };
    expect(mmOutput.properties.noaa_trend?.description).toContain('noaa_marine_get_flood_days');
  });

  it('returns Seattle 9447130 2022 counts and latest 2026 outlook with 0 projection requests by default', async () => {
    const upstream = fake();
    const result = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2022,
      end_year: 2022,
    });
    const structured = structuredOf(result);
    const text = textOf(result);

    expect(result.isError).toBeFalsy();
    expect(structured).toEqual({
      station_id: '9447130',
      station_name: 'Seattle, WA',
      begin_year: 2022,
      end_year: 2022,
      years: [
        {
          year: 2022,
          minor_days: 10,
          moderate_days: 2,
          major_days: 0,
          missing_days: 0,
          percent_complete: 100,
        },
      ],
      outlook: {
        met_year: 2026,
        low_days: 3,
        high_days: 8,
        issued_date: '2026-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
    expect(structured).not.toHaveProperty('projections');
    expect(structured).not.toHaveProperty('notice');

    expect(callsTo(upstream, 'htf_annual')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_monthly')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);
    expect(callsTo(upstream, 'catalog')).toHaveLength(0);

    // Two-surface parity in content[]
    expect(text).toContain('## High Tide Flooding — Seattle, WA (9447130)');
    expect(text).toContain('**Years requested:** 2022–2022');
    expect(text).toContain('cumulative and overlapping');
    expect(text).toContain(
      '**Annual Outlook** (met year 2026, May–Apr): 3–8 flood days (issued 2026-06-24; method: Linear with ENSO Sensitivity)',
    );
    expect(text).toContain(
      '2022: minor 10 · moderate 2 · major 0 · missing 0 d · completeness 100%',
    );
    expect(text).not.toContain('Decadal Projections');
  });

  it('returns 27 flattened decadal projections with markdownLink source when include_projections is true, reusing cached annual+outlook', async () => {
    const upstream = fake();
    await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2022,
      end_year: 2022,
      include_projections: false,
    });
    expect(callsTo(upstream, 'htf_annual')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);

    const result = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2022,
      end_year: 2022,
      include_projections: true,
    });
    const structured = structuredOf(result);
    const text = textOf(result);

    expect(result.isError).toBeFalsy();
    expect(structured.projections).toHaveLength(27);
    expect(structured.projections?.[0]).toEqual({
      severity: 'minor',
      decade: 2020,
      low: 3,
      int_low: 3,
      intermediate: 3,
      int_high: 3,
      high: 3,
      source:
        'https://sealevel.globalchange.gov/internal_resources/756/noaa-nos-techrpt01-global-regional-SLR-scenarios-US.pdf',
    });
    expect(structured.projections?.[26]).toMatchObject({
      severity: 'major',
      decade: 2100,
      low: 0,
      int_low: 0,
      intermediate: 8,
      int_high: 125,
      high: 340,
    });

    // Annual + outlook served from 6h cache; only projections fetched (+1)
    expect(callsTo(upstream, 'htf_annual')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(1);

    // Content renders source via markdownLink and all scenarios
    expect(text).toContain('**Decadal Projections** (27 rows');
    expect(text).toContain(
      '- minor 2020: low 3 · int_low 3 · intermediate 3 · int_high 3 · high 3 · [source](<https://sealevel.globalchange.gov/internal_resources/756/noaa-nos-techrpt01-global-regional-SLR-scenarios-US.pdf>)',
    );
    expect(text).toContain(
      '- major 2100: low 0 · int_low 0 · intermediate 8 · int_high 125 · high 340',
    );
  });

  it('preserves Charleston 8665530 1920 nulls, 1921 zeros/25.2, and 1989 1/1/1 cumulative counts on both surfaces', async () => {
    fake();
    const early = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8665530',
      begin_year: 1920,
      end_year: 1921,
    });
    const earlyStructured = structuredOf(early);
    const earlyText = textOf(early);

    expect(earlyStructured.station_name).toBe('Charleston, SC');
    expect(earlyStructured.years).toEqual([
      {
        year: 1920,
        minor_days: null,
        moderate_days: null,
        major_days: null,
        missing_days: 366,
        percent_complete: null,
      },
      {
        year: 1921,
        minor_days: 0,
        moderate_days: 0,
        major_days: 0,
        missing_days: 273,
        percent_complete: 25.2,
      },
    ]);
    expect(earlyText).toContain(
      '1920: minor n/a · moderate n/a · major n/a · missing 366 d · completeness n/a',
    );
    expect(earlyText).toContain(
      '1921: minor 0 · moderate 0 · major 0 · missing 273 d · completeness 25.2%',
    );

    const hugo = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8665530',
      begin_year: 1989,
      end_year: 1989,
    });
    expect(structuredOf(hugo).years).toEqual([
      {
        year: 1989,
        minor_days: 1,
        moderate_days: 1,
        major_days: 1,
        missing_days: 15,
        percent_complete: 95.9,
      },
    ]);
  });

  it('applies UTC defaults, tags only current UTC year with year_to_date, and emits published-span notice on empty windows', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-15T12:00:00Z'));
    fake();

    // Both omitted → 2017..2026, only 2026 carries year_to_date: true + through_month: 10
    const defaulted = await runToolContract(noaaMarineGetFloodDays, { station_id: '9447130' });
    const dStruct = structuredOf(defaulted);
    expect(dStruct.begin_year).toBe(2017);
    expect(dStruct.end_year).toBe(2026);
    expect(dStruct.years).toHaveLength(10);
    for (const row of dStruct.years.slice(0, 9)) {
      expect(row).not.toHaveProperty('year_to_date');
      expect(row).not.toHaveProperty('through_month');
    }
    expect(dStruct.years[9]).toMatchObject({ year: 2026, year_to_date: true, through_month: 10 });
    expect(dStruct.notice).toContain('2026-10');
    expect(textOf(defaulted)).toContain(
      '2026: minor 2 · moderate 0 · major 0 · missing 0 d · completeness 100% [year_to_date, through 2026-10]',
    );
    expect(textOf(defaulted)).not.toContain(
      '2025: minor 0 · moderate 0 · major 0 · missing 0 d · completeness 100% [year_to_date',
    );

    // Only begin_year → begin_year..currentUtcYear (and start_year alias works)
    const fromBegin = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      start_year: 2024,
    } as unknown as z.input<typeof noaaMarineGetFloodDays.input>);
    expect(structuredOf(fromBegin).begin_year).toBe(2024);
    expect(structuredOf(fromBegin).end_year).toBe(2026);
    expect(structuredOf(fromBegin).years.map((r) => r.year)).toEqual([2024, 2025, 2026]);

    // Only end_year historical → end_year - 9 .. end_year (not reversed)
    const historicalEnd = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      end_year: 1950,
    });
    expect(structuredOf(historicalEnd).begin_year).toBe(1941);
    expect(structuredOf(historicalEnd).end_year).toBe(1950);
    expect(structuredOf(historicalEnd).years).toHaveLength(10);

    // Future out-of-span range → years: [] + notice naming 1920–2026 + outlook still returned
    const future = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2030,
      end_year: 2035,
    });
    const fStruct = structuredOf(future);
    expect(future.isError).toBeFalsy();
    expect(fStruct.years).toEqual([]);
    expect(fStruct.outlook?.met_year).toBe(2026);
    expect(fStruct.notice).toContain('1920–2026');
    expect(fStruct.notice).toContain('2030–2035');
    expect(textOf(future)).toContain('1920–2026');
    expect(textOf(future)).toContain('No annual flood-day records in the requested year range.');

    // Pre-history range → years: [] + notice naming 1920–2026
    const preHistory = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 1900,
      end_year: 1910,
    });
    expect(structuredOf(preHistory).years).toEqual([]);
    expect(structuredOf(preHistory).notice).toContain('1920–2026');
  });

  it('rejects reversed year range locally with invalid_year_range and 0 CO-OPS requests', async () => {
    const upstream = fake();
    const reversed = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2025,
      end_year: 2020,
    });
    expect(reversed.isError).toBe(true);
    expect(errorOf(reversed).code).toBe(JsonRpcErrorCode.ValidationError);
    expect(errorOf(reversed).data?.reason).toBe('invalid_year_range');
    expect(upstream.calls).toHaveLength(0);

    // Future begin_year with omitted end_year also fails locally
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-08-15T12:00:00Z'));
    const futureBeginOnly = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2030,
    });
    expect(futureBeginOnly.isError).toBe(true);
    expect(errorOf(futureBeginOnly).data?.reason).toBe('invalid_year_range');
    expect(upstream.calls).toHaveLength(0);
  });

  it('skips optional outlook/projections on empty AnnualFloodCount and separates no_flood_days vs station_not_found via catalogs', async () => {
    const upstream = fake();

    // 9063020 (cataloged in waterlevels) → no_flood_days, 0 outlook/projection requests even with include_projections: true
    const buffalo = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9063020',
      include_projections: true,
    });
    expect(buffalo.isError).toBe(true);
    expect(errorOf(buffalo).code).toBe(JsonRpcErrorCode.NotFound);
    expect(errorOf(buffalo).data?.reason).toBe('no_flood_days');
    expect(callsTo(upstream, 'htf_annual')).toHaveLength(1);
    expect(callsTo(upstream, 'htf_monthly')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);
    expect(callsTo(upstream, 'catalog')).toHaveLength(1);

    // 9999999 (absent from waterlevels, historicwl, tidepredictions) → station_not_found, 0 optional requests
    const unknown = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9999999',
      include_projections: true,
    });
    expect(unknown.isError).toBe(true);
    expect(errorOf(unknown).code).toBe(JsonRpcErrorCode.NotFound);
    expect(errorOf(unknown).data?.reason).toBe('station_not_found');
    expect(callsTo(upstream, 'htf_monthly')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);

    // Case-insensitive hit in tidepredictions → no_flood_days
    const tideOnly = await runToolContract(noaaMarineGetFloodDays, {
      station_id: 'twc1165',
    });
    expect(tideOnly.isError).toBe(true);
    expect(errorOf(tideOnly).data?.reason).toBe('no_flood_days');
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);
  });

  it('falls back to no_flood_days (never false station_not_found) when catalogs are unavailable on empty annual', async () => {
    const upstream = fake((endpoint, url) => {
      if (endpoint === 'htf_annual') return new Response(UNKNOWN_ANNUAL);
      if (endpoint === 'catalog') return new Response('unavailable', { status: 404 });
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });

    const result = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9063020',
      include_projections: true,
    });
    expect(result.isError).toBe(true);
    expect(errorOf(result).data?.reason).toBe('no_flood_days');
    expect(callsTo(upstream, 'htf_outlook')).toHaveLength(0);
    expect(callsTo(upstream, 'htf_projections')).toHaveLength(0);
  });

  it('returns years: [] with published-span notice for a gap window inside published history', async () => {
    fake((endpoint, url) => {
      if (endpoint === 'htf_annual') {
        return Response.json({
          count: 2,
          AnnualFloodCount: [
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 1920,
              minCount: 1,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2026,
              minCount: 2,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_outlook') return new Response(SEATTLE_OUTLOOK);
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });

    const result = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 1950,
      end_year: 1960,
    });
    const structured = structuredOf(result);
    expect(result.isError).toBeFalsy();
    expect(structured.years).toEqual([]);
    expect(structured.notice).toContain('1920–2026');
    expect(structured.notice).toContain('1950–1960');
  });

  it('keeps years[] intact and emits distinct empty-list vs failure notices when outlook or projections are absent or fail', async () => {
    // 1. Both empty ([])
    fake((endpoint, url) => {
      if (endpoint === 'htf_annual') return new Response(SEATTLE_ANNUAL);
      if (endpoint === 'htf_outlook') return new Response(BUFFALO_OUTLOOK);
      if (endpoint === 'htf_projections') {
        return Response.json({ count: 0, stnId: '9447130', DecadalProjection: [] });
      }
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });

    const emptyRes = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2022,
      end_year: 2022,
      include_projections: true,
    });
    const emptyStruct = structuredOf(emptyRes);
    expect(emptyRes.isError).toBeFalsy();
    expect(emptyStruct.years).toHaveLength(1);
    expect(emptyStruct).not.toHaveProperty('outlook');
    expect(emptyStruct).not.toHaveProperty('projections');
    expect(emptyStruct.notice).toContain('NOAA publishes no annual high-tide flooding outlook');
    expect(emptyStruct.notice).toContain(
      'NOAA publishes no decadal high-tide flooding projections',
    );
    expect(emptyStruct.notice).not.toContain('failed');

    // 2. Both fail (outlook invalid JSON, projections HTTP 500 HTML)
    http?.restore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
    fake((endpoint, url) => {
      if (endpoint === 'htf_annual') return new Response(SEATTLE_ANNUAL);
      if (endpoint === 'htf_outlook') return new Response('<<corrupt>>');
      if (endpoint === 'htf_projections') {
        return new Response(BUFFALO_PROJECTION_500, {
          status: 500,
          headers: { 'content-type': 'text/html' },
        });
      }
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });

    const failRes = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2022,
      end_year: 2022,
      include_projections: true,
    });
    const failStruct = structuredOf(failRes);
    const failText = textOf(failRes);
    expect(failRes.isError).toBeFalsy();
    expect(failStruct.years).toHaveLength(1);
    expect(failStruct).not.toHaveProperty('outlook');
    expect(failStruct).not.toHaveProperty('projections');
    for (const surface of [failStruct.notice ?? '', failText]) {
      expect(surface).toContain('outlook read for station 9447130 failed');
      expect(surface).toContain('projections read for station 9447130 failed');
      expect(surface).not.toContain('NOAA publishes no');
    }
  });

  it('propagates caller abort during optional reads instead of degrading to notices', async () => {
    const requests: Request[] = [];
    const customHttp = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) !== undefined,
        respond: (request) => {
          const ep = coopsEndpoint(request.url);
          if (ep === 'htf_annual') return new Response(SEATTLE_ANNUAL);
          requests.push(request);
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    customHttp.install();
    try {
      const controller = new AbortController();
      const ctx = createMockContext({
        signal: controller.signal,
        errors: noaaMarineGetFloodDays.errors,
      });
      const pending = noaaMarineGetFloodDays.handler(
        noaaMarineGetFloodDays.input.parse({
          station_id: '9447130',
          begin_year: 2022,
          end_year: 2022,
          include_projections: true,
        }),
        ctx,
      );
      await vi.waitFor(() => expect(requests).toHaveLength(2));
      const reason = new DOMException('Client cancelled', 'AbortError');
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(requests.every((r) => r.signal.aborted)).toBe(true);
    } finally {
      customHttp.restore();
    }
  });

  it('returns outlook for stations with blank older placeholder rows (9439040) and unpublished notice for all-blank outlooks (8770822)', async () => {
    const upstream = fake((endpoint, url) => {
      const station = url.searchParams.get('station') ?? '';
      if (endpoint === 'htf_annual') {
        return Response.json({
          count: 1,
          AnnualFloodCount: [
            {
              stnId: station,
              stnName: station === '9439040' ? 'Astoria, OR' : 'Texas Point, Sabine Pass, TX',
              year: 2022,
              minCount: 5,
              modCount: 1,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_outlook') {
        return new Response(station === '9439040' ? ASTORIA_OUTLOOK : TEXAS_POINT_OUTLOOK);
      }
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });

    const astoria = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9439040',
      begin_year: 2022,
      end_year: 2022,
    });
    const aStruct = structuredOf(astoria);
    expect(astoria.isError).toBeFalsy();
    expect(aStruct.outlook).toEqual({
      met_year: 2026,
      low_days: 16,
      high_days: 24,
      issued_date: '2026-06-24',
      method: 'No temporal trend with ENSO Sensitivity',
    });
    expect(aStruct).not.toHaveProperty('notice');
    expect(textOf(astoria)).toContain(
      '**Annual Outlook** (met year 2026, May–Apr): 16–24 flood days (issued 2026-06-24; method: No temporal trend with ENSO Sensitivity)',
    );

    const texasPoint1 = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8770822',
      begin_year: 2022,
      end_year: 2022,
    });
    const tpStruct = structuredOf(texasPoint1);
    expect(texasPoint1.isError).toBeFalsy();
    expect(tpStruct).not.toHaveProperty('outlook');
    expect(tpStruct.notice).toContain(
      'NOAA publishes no annual high-tide flooding outlook for station 8770822',
    );
    expect(tpStruct.notice).not.toContain('failed');
    expect(textOf(texasPoint1)).toContain(
      'NOAA publishes no annual high-tide flooding outlook for station 8770822',
    );

    // Empty outlook outcome is cached for 6 hours
    await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8770822',
      begin_year: 2022,
      end_year: 2022,
    });
    expect(
      callsTo(upstream, 'htf_outlook').filter((u) => u.searchParams.get('station') === '8770822'),
    ).toHaveLength(1);
  });

  it('attaches through_month and cutoff notice for partial current year (8447386) and handles Jan 1 rollover and 12-month completion', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));

    const upstream = fake((endpoint, url) => {
      const station = url.searchParams.get('station') ?? '';
      if (endpoint === 'htf_annual' && station === '8447386') {
        return Response.json({
          count: 2,
          AnnualFloodCount: [
            {
              stnId: '8447386',
              stnName: 'Fall River, MA',
              year: 2025,
              minCount: 0,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100.0,
            },
            {
              stnId: '8447386',
              stnName: 'Fall River, MA',
              year: 2026,
              minCount: 4,
              modCount: 0,
              majCount: 0,
              nanCount: 20,
              percent_completeness: 93.4,
            },
          ],
        });
      }
      if (endpoint === 'htf_outlook' && station === '8447386') {
        return new Response(BUFFALO_OUTLOOK);
      }
      return DEFAULT_HTF_UPSTREAM(endpoint, url);
    });

    const fallRiver = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8447386',
      begin_year: 2025,
      end_year: 2026,
    });
    const frStruct = structuredOf(fallRiver);
    const frText = textOf(fallRiver);
    expect(fallRiver.isError).toBeFalsy();
    expect(frStruct.years).toEqual([
      {
        year: 2025,
        minor_days: 0,
        moderate_days: 0,
        major_days: 0,
        missing_days: 0,
        percent_complete: 100,
      },
      {
        year: 2026,
        minor_days: 4,
        moderate_days: 0,
        major_days: 0,
        missing_days: 20,
        percent_complete: 93.4,
        year_to_date: true,
        through_month: 10,
      },
    ]);
    expect(frStruct.notice).toContain('2026-10');
    expect(frStruct.notice).toContain('processed months');
    expect(frText).toContain(
      '2026: minor 4 · moderate 0 · major 0 · missing 20 d · completeness 93.4% [year_to_date, through 2026-10]',
    );
    expect(callsTo(upstream, 'htf_monthly')).toHaveLength(1);
    expect(Object.fromEntries(callsTo(upstream, 'htf_monthly')[0]!.searchParams)).toEqual({
      station: '8447386',
      year: '2026',
      application: 'test',
    });

    // Jan 1 rollover: 2026 is now currentUtcYear - 1 while currentUtcMonth <= 4, still partial at month 10
    vi.setSystemTime(new Date('2027-01-15T12:00:00Z'));
    const rollover = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8665530',
      begin_year: 2025,
      end_year: 2026,
    });
    const rStruct = structuredOf(rollover);
    expect(rStruct.years[0]).not.toHaveProperty('year_to_date');
    expect(rStruct.years[0]).not.toHaveProperty('through_month');
    expect(rStruct.years[1]).toMatchObject({ year: 2026, year_to_date: true, through_month: 10 });
    expect(rStruct.notice).toContain('2026-10');
    expect(textOf(rollover)).toContain('[year_to_date, through 2026-10]');

    // Verified 12-month year omits both year_to_date and through_month even when year === currentUtcYear
    vi.setSystemTime(new Date('2025-12-31T12:00:00Z'));
    const complete2025 = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8665530',
      begin_year: 2025,
      end_year: 2025,
    });
    const cStruct = structuredOf(complete2025);
    expect(cStruct.years[0]).not.toHaveProperty('year_to_date');
    expect(cStruct.years[0]).not.toHaveProperty('through_month');
    expect(cStruct).not.toHaveProperty('notice');
    expect(textOf(complete2025)).not.toContain('year_to_date');
  });

  it('checks both prior and current year in parallel during Jan–Apr rollover and handles publishedEndYear === currentUtcYear - 1', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-03-15T12:00:00Z'));

    const upstream = fake((endpoint, url) => {
      const station = url.searchParams.get('station') ?? '';
      if (endpoint === 'htf_annual' && station === '9447130') {
        return Response.json({
          count: 2,
          AnnualFloodCount: [
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2026,
              minCount: 5,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2027,
              minCount: 1,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_annual' && station === '8665530') {
        // Latest published year is 2025 (e.g. gauge offline before 2026)
        return Response.json({
          count: 1,
          AnnualFloodCount: [
            {
              stnId: '8665530',
              stnName: 'Charleston, SC',
              year: 2025,
              minCount: 4,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_monthly') {
        const year = Number(url.searchParams.get('year'));
        const count = station === '9447130' ? (year === 2026 ? 11 : 1) : 9;
        return Response.json({
          count,
          MonthlyFloodCount: Array.from({ length: count }, (_, idx) => ({
            stnId: station,
            year,
            month: idx + 1,
          })),
        });
      }
      return DEFAULT_HTF_UPSTREAM(endpoint, url);
    });

    const dualPartial = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2026,
      end_year: 2027,
    });
    const dStruct = structuredOf(dualPartial);
    const dText = textOf(dualPartial);
    expect(dStruct.years).toEqual([
      expect.objectContaining({ year: 2026, year_to_date: true, through_month: 11 }),
      expect.objectContaining({ year: 2027, year_to_date: true, through_month: 1 }),
    ]);
    expect(dStruct.notice).toContain('2026 (through 2026-11)');
    expect(dStruct.notice).toContain('2027 (through 2027-01)');
    expect(dText).toContain('[year_to_date, through 2026-11]');
    expect(dText).toContain('[year_to_date, through 2027-01]');
    expect(
      callsTo(upstream, 'htf_monthly')
        .map((u) => u.searchParams.get('year'))
        .sort(),
    ).toEqual(['2026', '2027']);

    // Mid-year (August 2026): prior year 2025 is checked because 2025 === publishedEndYear
    vi.setSystemTime(new Date('2026-08-15T12:00:00Z'));
    const laggedEnd = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '8665530',
      begin_year: 2025,
      end_year: 2026,
    });
    const lStruct = structuredOf(laggedEnd);
    expect(lStruct.years).toEqual([
      expect.objectContaining({ year: 2025, year_to_date: true, through_month: 9 }),
    ]);
    expect(lStruct.notice).toContain('2025-09');
    expect(textOf(laggedEnd)).toContain('[year_to_date, through 2025-09]');
  });

  it('degrades gracefully on monthly coverage empty and failure for current and prior candidate years', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-15T12:00:00Z'));

    fake((endpoint, url) => {
      if (endpoint === 'htf_annual') {
        return Response.json({
          count: 2,
          AnnualFloodCount: [
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2026,
              minCount: 2,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2027,
              minCount: 1,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_monthly') {
        const year = url.searchParams.get('year');
        if (year === '2026') {
          return new Response(BUFFALO_PROJECTION_500, {
            status: 500,
            headers: { 'content-type': 'text/html' },
          });
        }
        return new Response(CHARLESTON_MONTHLY_2027);
      }
      return DEFAULT_HTF_UPSTREAM(endpoint, url);
    });

    const result = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2026,
      end_year: 2027,
    });
    const structured = structuredOf(result);
    const text = textOf(result);
    expect(result.isError).toBeFalsy();
    // Prior year 2026 failed → omit both year_to_date and through_month (never guess partiality)
    expect(structured.years[0]).not.toHaveProperty('year_to_date');
    expect(structured.years[0]).not.toHaveProperty('through_month');
    // Current year 2027 empty → keep year_to_date: true, omit through_month
    expect(structured.years[1]).toMatchObject({ year: 2027, year_to_date: true });
    expect(structured.years[1]).not.toHaveProperty('through_month');
    for (const surface of [structured.notice ?? '', text]) {
      expect(surface).toContain('2026 monthly high-tide flooding coverage read');
      expect(surface).toContain('may still exclude recent unprocessed months');
      expect(surface).toContain('no monthly high-tide flooding rows for station 9447130 in 2027');
      expect(surface).toContain('processed months');
    }
    expect(text).toContain(
      '2027: minor 1 · moderate 0 · major 0 · missing 0 d · completeness 100% [year_to_date]',
    );
    expect(text).not.toContain('through 2027-');

    // Inverse: prior year empty + current year failed (HTTP 500)
    http?.restore();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
    fake((endpoint, url) => {
      if (endpoint === 'htf_annual') {
        return Response.json({
          count: 2,
          AnnualFloodCount: [
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2026,
              minCount: 2,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
            {
              stnId: '9447130',
              stnName: 'Seattle, WA',
              year: 2027,
              minCount: 1,
              modCount: 0,
              majCount: 0,
              nanCount: 0,
              percent_completeness: 100,
            },
          ],
        });
      }
      if (endpoint === 'htf_monthly') {
        const year = url.searchParams.get('year');
        if (year === '2026') return new Response(CHARLESTON_MONTHLY_2027);
        return new Response(BUFFALO_PROJECTION_500, {
          status: 500,
          headers: { 'content-type': 'text/html' },
        });
      }
      return DEFAULT_HTF_UPSTREAM(endpoint, url);
    });

    const inverse = await runToolContract(noaaMarineGetFloodDays, {
      station_id: '9447130',
      begin_year: 2026,
      end_year: 2027,
    });
    const invStruct = structuredOf(inverse);
    const invText = textOf(inverse);
    expect(inverse.isError).toBeFalsy();
    expect(invStruct.years[0]).not.toHaveProperty('year_to_date');
    expect(invStruct.years[0]).not.toHaveProperty('through_month');
    expect(invStruct.years[1]).toMatchObject({ year: 2027, year_to_date: true });
    expect(invStruct.years[1]).not.toHaveProperty('through_month');
    for (const surface of [invStruct.notice ?? '', invText]) {
      expect(surface).toContain('no monthly high-tide flooding rows for station 9447130 in 2026');
      expect(surface).toContain('may still exclude recent unprocessed months');
      expect(surface).toContain(
        '2027 monthly high-tide flooding coverage read for station 9447130 failed',
      );
      expect(surface).toContain('Retry to obtain the monthly cutoff.');
    }
  });

  it('runs htf_monthly in parallel with outlook and projections and propagates caller abort', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-28T12:00:00Z'));

    const optionalRequests: Request[] = [];
    const customHttp = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) !== undefined,
        respond: (request) => {
          const ep = coopsEndpoint(request.url);
          if (ep === 'htf_annual') return new Response(SEATTLE_ANNUAL);
          optionalRequests.push(request);
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    customHttp.install();
    try {
      const controller = new AbortController();
      const ctx = createMockContext({
        signal: controller.signal,
        errors: noaaMarineGetFloodDays.errors,
      });
      const pending = noaaMarineGetFloodDays.handler(
        noaaMarineGetFloodDays.input.parse({
          station_id: '9447130',
          begin_year: 2026,
          end_year: 2026,
          include_projections: true,
        }),
        ctx,
      );
      // All 3 optional reads (outlook, projections, monthly for 2026) fire concurrently
      await vi.waitFor(() => expect(optionalRequests).toHaveLength(3));
      const endpoints = optionalRequests.map((r) => coopsEndpoint(r.url)).sort();
      expect(endpoints).toEqual(['htf_monthly', 'htf_outlook', 'htf_projections']);

      const reason = new DOMException('Client cancelled', 'AbortError');
      controller.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(optionalRequests.every((r) => r.signal.aborted)).toBe(true);
    } finally {
      customHttp.restore();
    }
  });
});
