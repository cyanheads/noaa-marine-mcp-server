/**
 * @fileoverview Unit tests for CO-OPS DPAPI High Tide Flooding (HTF) year-range resolution,
 * annual count parsing, outlook selection, and decadal projection flattening.
 * @module tests/services/coops/flood-days.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseAnnualFloodCounts,
  parseHtfAnnualOutlook,
  parseHtfDecadalProjections,
  resolveFloodYearRange,
  selectAnnualFloodYears,
} from '@/services/coops/flood-days.js';

function readFixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');
}

describe('resolveFloodYearRange', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults both omitted to a 10-year UTC window ending in currentUtcYear', () => {
    expect(resolveFloodYearRange(undefined, undefined, 2026)).toEqual({
      ok: true,
      beginYear: 2017,
      endYear: 2026,
      currentUtcYear: 2026,
    });
  });

  it('reads UTC current year from Date when clock parameter is omitted', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-31T23:59:59Z'));
    expect(resolveFloodYearRange(undefined, undefined)).toEqual({
      ok: true,
      beginYear: 2017,
      endYear: 2026,
      currentUtcYear: 2026,
    });

    vi.setSystemTime(new Date('2027-01-01T00:00:00Z'));
    expect(resolveFloodYearRange(undefined, undefined)).toEqual({
      ok: true,
      beginYear: 2018,
      endYear: 2027,
      currentUtcYear: 2027,
    });
  });

  it('defaults omitted end_year to currentUtcYear when only begin_year is given', () => {
    expect(resolveFloodYearRange(2020, undefined, 2026)).toEqual({
      ok: true,
      beginYear: 2020,
      endYear: 2026,
      currentUtcYear: 2026,
    });
  });

  it('defaults omitted begin_year to end_year - 9 so historical single-sided queries do not reverse', () => {
    expect(resolveFloodYearRange(undefined, 1950, 2026)).toEqual({
      ok: true,
      beginYear: 1941,
      endYear: 1950,
      currentUtcYear: 2026,
    });
    expect(resolveFloodYearRange(undefined, 2035, 2026)).toEqual({
      ok: true,
      beginYear: 2026,
      endYear: 2035,
      currentUtcYear: 2026,
    });
  });

  it('accepts explicit equal, historical, and future ranges without capping end_year', () => {
    expect(resolveFloodYearRange(2022, 2022, 2026)).toEqual({
      ok: true,
      beginYear: 2022,
      endYear: 2022,
      currentUtcYear: 2026,
    });
    expect(resolveFloodYearRange(2030, 2040, 2026)).toEqual({
      ok: true,
      beginYear: 2030,
      endYear: 2040,
      currentUtcYear: 2026,
    });
  });

  it('rejects reversed ranges including a future begin_year with omitted end_year', () => {
    const explicit = resolveFloodYearRange(2025, 2020, 2026);
    expect(explicit.ok).toBe(false);
    if (!explicit.ok) {
      expect(explicit.error).toContain('2025');
      expect(explicit.error).toContain('2020');
    }

    const defaulted = resolveFloodYearRange(2030, undefined, 2026);
    expect(defaulted.ok).toBe(false);
    if (!defaulted.ok) {
      expect(defaulted.error).toContain('2030');
      expect(defaulted.error).toContain('2026');
    }
  });
});

describe('parseAnnualFloodCounts & selectAnnualFloodYears', () => {
  it('parses Seattle 9447130 live capture and maps 2022 and current-year year_to_date accurately', () => {
    const parsed = parseAnnualFloodCounts(readFixture('htf-annual-9447130.json'), '9447130');
    expect(parsed.stationName).toBe('Seattle, WA');
    expect(parsed.rows).toHaveLength(107);
    expect(parsed.publishedStartYear).toBe(1920);
    expect(parsed.publishedEndYear).toBe(2026);

    const year2022 = selectAnnualFloodYears(parsed, 2022, 2022, 2026);
    expect(year2022).toEqual([
      {
        year: 2022,
        minor_days: 10,
        moderate_days: 2,
        major_days: 0,
        missing_days: 0,
        percent_complete: 100,
      },
    ]);
    expect(year2022[0]).not.toHaveProperty('year_to_date');

    // year_to_date is set ONLY when year === currentUtcYear
    const recent2026 = selectAnnualFloodYears(parsed, 2025, 2026, 2026);
    expect(recent2026).toEqual([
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
        minor_days: 2,
        moderate_days: 0,
        major_days: 0,
        missing_days: 0,
        percent_complete: 100,
        year_to_date: true,
      },
    ]);

    // When currentUtcYear is 2025, 2026 (future relative to clock) omits year_to_date
    const asOf2025 = selectAnnualFloodYears(parsed, 2025, 2026, 2025);
    expect(asOf2025[0]).toHaveProperty('year_to_date', true);
    expect(asOf2025[1]).not.toHaveProperty('year_to_date');
  });

  it('parses Charleston 8665530 live capture preserving 1920 nulls, 1921 zeros/25.2, and 1989 1/1/1 overlap', () => {
    const parsed = parseAnnualFloodCounts(readFixture('htf-annual-8665530.json'), '8665530');
    expect(parsed.stationName).toBe('Charleston, SC');
    expect(parsed.publishedStartYear).toBe(1920);
    expect(parsed.publishedEndYear).toBe(2026);

    expect(selectAnnualFloodYears(parsed, 1920, 1921, 2026)).toEqual([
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

    expect(selectAnnualFloodYears(parsed, 1989, 1989, 2026)).toEqual([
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

  it('parses empty Buffalo 9063020 and negative control 9999999 live captures as empty rows', () => {
    for (const [fixture, id] of [
      ['htf-annual-9063020.json', '9063020'],
      ['htf-annual-9999999.json', '9999999'],
    ] as const) {
      expect(parseAnnualFloodCounts(readFixture(fixture), id)).toEqual({
        stationId: id,
        rows: [],
        publishedStartYear: null,
        publishedEndYear: null,
      });
    }
  });

  it('sorts unsorted rows ascending, matches station IDs case-insensitively, and handles sparse rows', () => {
    const body = JSON.stringify({
      count: 2,
      AnnualFloodCount: [
        { stnId: 'ACT4176', stnName: '  ', year: 2024 },
        {
          stnId: 'ACT4176',
          stnName: 'Sparse Station',
          year: 2020,
          minCount: 3,
          modCount: null,
          majCount: 0,
          nanCount: null,
          percent_completeness: 88.5,
        },
      ],
    });
    const parsed = parseAnnualFloodCounts(body, 'act4176');
    expect(parsed).toEqual({
      stationId: 'act4176',
      stationName: 'Sparse Station',
      publishedStartYear: 2020,
      publishedEndYear: 2024,
      rows: [
        {
          year: 2020,
          minor_days: 3,
          moderate_days: null,
          major_days: 0,
          missing_days: null,
          percent_complete: 88.5,
        },
        {
          year: 2024,
          minor_days: null,
          moderate_days: null,
          major_days: null,
          missing_days: null,
          percent_complete: null,
        },
      ],
    });
  });

  it.each([
    ['invalid JSON', '<<not json>>', false],
    ['wrong envelope shape', JSON.stringify({ foo: [] }), true],
    [
      'malformed row',
      JSON.stringify({ AnnualFloodCount: [{ stnId: '9447130', year: '2022' }] }),
      true,
    ],
    [
      'mismatched station ID',
      JSON.stringify({ AnnualFloodCount: [{ stnId: '8665530', year: 2022 }] }),
      true,
    ],
  ])('throws ServiceUnavailable on %s (non-retryable=%s)', (_label, body, nonRetryable) => {
    try {
      parseAnnualFloodCounts(body, '9447130');
      expect.unreachable('Expected parseAnnualFloodCounts to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(McpError);
      const mcp = err as McpError;
      expect(mcp.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      if (nonRetryable) {
        expect(mcp.data?.retryable).toBe(false);
      }
    }
  });
});

describe('parseHtfAnnualOutlook', () => {
  it('selects latest metYear from Seattle 9447130 live capture (8 historical rows)', () => {
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-9447130.json'), '9447130')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2026,
        low_days: 3,
        high_days: 8,
        issued_date: '2026-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
  });

  it('returns empty for Buffalo 9063020 live capture', () => {
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-9063020.json'), '9063020')).toEqual({
      kind: 'empty',
    });
  });

  it('handles out-of-order rows, tie-breaks same metYear by later projectDate, and omits blank method', () => {
    const body = JSON.stringify({
      count: 3,
      MetYearAnnualOutlook: [
        {
          stnId: '9447130',
          metYear: 2026,
          lowConf: 2,
          highConf: 6,
          projectDate: '2026-05-01',
          projectMethod: 'Initial',
        },
        {
          stnId: '9447130',
          metYear: 2025,
          lowConf: 1,
          highConf: 5,
          projectDate: '2025-06-24',
          projectMethod: 'Prior',
        },
        {
          stnId: '9447130',
          metYear: 2026,
          lowConf: 4,
          highConf: 9,
          projectDate: '2026-07-15',
          projectMethod: '   ',
        },
      ],
    });

    const outcome = parseHtfAnnualOutlook(body, '9447130');
    expect(outcome).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2026,
        low_days: 4,
        high_days: 9,
        issued_date: '2026-07-15',
      },
    });
    if (outcome.kind === 'ok') {
      expect(outcome.outlook).not.toHaveProperty('method');
    }
  });

  it.each([
    ['invalid JSON', '<<bad>>'],
    ['wrong envelope', JSON.stringify({ other: [] })],
    [
      'blank projectDate',
      JSON.stringify({
        MetYearAnnualOutlook: [
          { stnId: '9447130', metYear: 2026, lowConf: 1, highConf: 2, projectDate: '  ' },
        ],
      }),
    ],
    [
      'mismatched station',
      JSON.stringify({
        MetYearAnnualOutlook: [
          { stnId: '8665530', metYear: 2026, lowConf: 1, highConf: 2, projectDate: '2026-06-24' },
        ],
      }),
    ],
  ])('throws ServiceUnavailable on %s', (_label, body) => {
    expect(() => parseHtfAnnualOutlook(body, '9447130')).toThrow(McpError);
  });
});

describe('parseHtfDecadalProjections', () => {
  it('flattens Seattle 9447130 1-element DecadalProjection live capture into 27 ordered rows', () => {
    const outcome = parseHtfDecadalProjections(
      readFixture('htf-projection-9447130.json'),
      '9447130',
    );
    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;

    expect(outcome.projections).toHaveLength(27);
    expect(outcome.projections.slice(0, 9).map((r) => r.severity)).toEqual(Array(9).fill('minor'));
    expect(outcome.projections.slice(9, 18).map((r) => r.severity)).toEqual(
      Array(9).fill('moderate'),
    );
    expect(outcome.projections.slice(18, 27).map((r) => r.severity)).toEqual(
      Array(9).fill('major'),
    );
    expect(outcome.projections.slice(0, 9).map((r) => r.decade)).toEqual([
      2020, 2030, 2040, 2050, 2060, 2070, 2080, 2090, 2100,
    ]);

    expect(outcome.projections[0]).toEqual({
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
    expect(outcome.projections[8]).toMatchObject({
      severity: 'minor',
      decade: 2100,
      low: 25,
      int_low: 75,
      intermediate: 275,
      int_high: 360,
      high: 365,
    });
    expect(outcome.projections[26]).toMatchObject({
      severity: 'major',
      decade: 2100,
      low: 0,
      int_low: 0,
      intermediate: 8,
      int_high: 125,
      high: 340,
    });
  });

  it('returns empty on empty DecadalProjection wrapper or empty severity buckets', () => {
    expect(
      parseHtfDecadalProjections(JSON.stringify({ count: 0, DecadalProjection: [] }), '9447130'),
    ).toEqual({ kind: 'empty' });
    expect(
      parseHtfDecadalProjections(
        JSON.stringify({
          count: 0,
          stnId: '9447130',
          DecadalProjection: [{ minor: [], moderate: [], major: [] }],
        }),
        '9447130',
      ),
    ).toEqual({ kind: 'empty' });
  });

  it('sorts decades ascending, preserves null scenario values, and omits blank/missing source', () => {
    const body = JSON.stringify({
      count: 2,
      stnId: '9447130',
      DecadalProjection: [
        {
          minor: [
            {
              decade: 2050,
              low: null,
              intLow: 9,
              intermediate: 10,
              intHigh: null,
              high: 25,
              source: '  ',
            },
            { decade: 2020, low: 3, intLow: 3, intermediate: 3, intHigh: 3, high: 3 },
          ],
          moderate: null,
        },
      ],
    });
    const outcome = parseHtfDecadalProjections(body, '9447130');
    expect(outcome).toEqual({
      kind: 'ok',
      projections: [
        {
          severity: 'minor',
          decade: 2020,
          low: 3,
          int_low: 3,
          intermediate: 3,
          int_high: 3,
          high: 3,
        },
        {
          severity: 'minor',
          decade: 2050,
          low: null,
          int_low: 9,
          intermediate: 10,
          int_high: null,
          high: 25,
        },
      ],
    });
  });

  it.each([
    ['HTML 500 capture (9063020)', readFixture('htf-projection-9063020.html')],
    ['invalid JSON', '<<bad>>'],
    ['wrong envelope', JSON.stringify({ rows: [] })],
    ['mismatched station', JSON.stringify({ stnId: '8665530', DecadalProjection: [] })],
    [
      'malformed row',
      JSON.stringify({ stnId: '9447130', DecadalProjection: [{ minor: [{ decade: '2020' }] }] }),
    ],
  ])('throws ServiceUnavailable on %s', (_label, body) => {
    expect(() => parseHtfDecadalProjections(body, '9447130')).toThrow(McpError);
  });
});
