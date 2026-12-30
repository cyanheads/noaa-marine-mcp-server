/**
 * @fileoverview Unit tests for CO-OPS DPAPI High Tide Flooding (HTF) year-range resolution,
 * annual count parsing, outlook selection, and decadal projection flattening.
 * @module tests/services/coops/flood-days.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getCoopsService, initCoopsService } from '@/services/coops/coops-service.js';
import {
  type HtfMonthlyCoverageRead,
  parseAnnualFloodCounts,
  parseHtfAnnualOutlook,
  parseHtfDecadalProjections,
  parseHtfMonthlyCoverage,
  resolveFloodYearRange,
  selectAnnualFloodYears,
  selectPartialCoverageCandidateYears,
} from '@/services/coops/flood-days.js';
import { callsTo, coopsEndpoint, installCoopsFake } from '../../support/coops-http.js';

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

  it('applies monthlyCoverage outcomes to year_to_date and through_month across partial, complete, and fallback cases', () => {
    const parsed = parseAnnualFloodCounts(readFixture('htf-annual-8665530.json'), '8665530');

    // Partial prior year (maxMonth: 11) + partial current year (maxMonth: 2)
    const bothPartial = selectAnnualFloodYears(
      parsed,
      2025,
      2026,
      2026,
      new Map<number, HtfMonthlyCoverageRead>([
        [2025, { kind: 'ok', maxMonth: 11 }],
        [2026, { kind: 'ok', maxMonth: 2 }],
      ]),
    );
    expect(bothPartial[0]).toMatchObject({ year: 2025, year_to_date: true, through_month: 11 });
    expect(bothPartial[1]).toMatchObject({ year: 2026, year_to_date: true, through_month: 2 });

    // Verified 12-month years (including all-missing 1920 and finalized current year) omit both flags
    const allComplete = selectAnnualFloodYears(
      parsed,
      1920,
      2026,
      2026,
      new Map<number, HtfMonthlyCoverageRead>([
        [1920, { kind: 'ok', maxMonth: 12 }],
        [2025, { kind: 'ok', maxMonth: 12 }],
        [2026, { kind: 'ok', maxMonth: 12 }],
      ]),
    );
    const row1920 = allComplete.find((r) => r.year === 1920);
    const row2025 = allComplete.find((r) => r.year === 2025);
    const row2026 = allComplete.find((r) => r.year === 2026);
    for (const row of [row1920, row2025, row2026]) {
      expect(row).toBeDefined();
      expect(row).not.toHaveProperty('year_to_date');
      expect(row).not.toHaveProperty('through_month');
    }

    // Failed / empty monthly coverage: currentUtcYear keeps year_to_date (no through_month); prior year omits both
    const failedReads = selectAnnualFloodYears(
      parsed,
      2025,
      2026,
      2026,
      new Map<number, HtfMonthlyCoverageRead>([
        [2025, { kind: 'failed', throttled: false }],
        [2026, { kind: 'empty' }],
      ]),
    );
    expect(failedReads[0]).not.toHaveProperty('year_to_date');
    expect(failedReads[0]).not.toHaveProperty('through_month');
    expect(failedReads[1]).toMatchObject({ year: 2026, year_to_date: true });
    expect(failedReads[1]).not.toHaveProperty('through_month');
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

  it('preserves zero lowConf and highConf bounds on populated outlook rows', () => {
    const body = JSON.stringify({
      count: 1,
      MetYearAnnualOutlook: [
        {
          stnId: '9443090',
          metYear: 2025,
          lowConf: 0,
          highConf: 0,
          projectDate: '2025-06-24',
          projectMethod: 'Linear with ENSO Sensitivity',
        },
      ],
    });

    expect(parseHtfAnnualOutlook(body, '9443090')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2025,
        low_days: 0,
        high_days: 0,
        issued_date: '2025-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
  });

  it('skips blank older placeholder rows in live captures for 9439040, 9443090, and 9419750', () => {
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-9439040.json'), '9439040')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2026,
        low_days: 16,
        high_days: 24,
        issued_date: '2026-06-24',
        method: 'No temporal trend with ENSO Sensitivity',
      },
    });
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-9443090.json'), '9443090')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2026,
        low_days: 7,
        high_days: 18,
        issued_date: '2026-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-9419750.json'), '9419750')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2026,
        low_days: 3,
        high_days: 10,
        issued_date: '2026-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
  });

  it('returns empty when every outlook row is a blank placeholder (8770822 live capture and explicit nulls)', () => {
    expect(parseHtfAnnualOutlook(readFixture('htf-outlook-8770822.json'), '8770822')).toEqual({
      kind: 'empty',
    });

    const explicitNulls = JSON.stringify({
      count: 2,
      MetYearAnnualOutlook: [
        {
          stnId: '8770822',
          metYear: 2020,
          lowConf: null,
          highConf: null,
          projectDate: null,
          projectMethod: null,
        },
        {
          stnId: '8770822',
          metYear: 2021,
          lowConf: null,
          highConf: null,
          projectDate: '   ',
        },
      ],
    });
    expect(parseHtfAnnualOutlook(explicitNulls, '8770822')).toEqual({ kind: 'empty' });
  });

  it('skips a blank newer placeholder row without shadowing a valid older row with lowConf: 0', () => {
    const body = JSON.stringify({
      count: 2,
      MetYearAnnualOutlook: [
        {
          stnId: '9443090',
          metYear: 2025,
          lowConf: 0,
          highConf: 10,
          projectDate: '2025-06-24',
          projectMethod: 'Linear with ENSO Sensitivity',
        },
        {
          stnId: '9443090',
          metYear: 2026,
        },
      ],
    });

    expect(parseHtfAnnualOutlook(body, '9443090')).toEqual({
      kind: 'ok',
      outlook: {
        met_year: 2025,
        low_days: 0,
        high_days: 10,
        issued_date: '2025-06-24',
        method: 'Linear with ENSO Sensitivity',
      },
    });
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
    [
      'mismatched station on blank row',
      JSON.stringify({
        MetYearAnnualOutlook: [{ stnId: '8665530', metYear: 2021 }],
      }),
    ],
    [
      'non-integer metYear on blank row',
      JSON.stringify({
        MetYearAnnualOutlook: [{ stnId: '9447130', metYear: 2021.5 }],
      }),
    ],
    [
      'partially populated row missing highConf',
      JSON.stringify({
        MetYearAnnualOutlook: [
          { stnId: '9447130', metYear: 2026, lowConf: 1, projectDate: '2026-06-24' },
        ],
      }),
    ],
    [
      'partially populated row missing lowConf',
      JSON.stringify({
        MetYearAnnualOutlook: [
          { stnId: '9447130', metYear: 2026, highConf: 5, projectDate: '2026-06-24' },
        ],
      }),
    ],
    [
      'partially populated row with projectDate only',
      JSON.stringify({
        MetYearAnnualOutlook: [{ stnId: '9447130', metYear: 2026, projectDate: '2026-06-24' }],
      }),
    ],
    [
      'partially populated row with lowConf only',
      JSON.stringify({
        MetYearAnnualOutlook: [{ stnId: '9447130', metYear: 2026, lowConf: 0 }],
      }),
    ],
    [
      'wrong type on lowConf',
      JSON.stringify({
        MetYearAnnualOutlook: [
          { stnId: '9447130', metYear: 2026, lowConf: '3', highConf: 8, projectDate: '2026-06-24' },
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

describe('selectPartialCoverageCandidateYears', () => {
  const row = (year: number) => ({
    year,
    minor_days: 0,
    moderate_days: 0,
    major_days: 0,
    missing_days: 0,
    percent_complete: 100,
  });

  it('returns [] for historical-only windows and empty row lists', () => {
    expect(selectPartialCoverageCandidateYears([row(2020), row(2022)], 2026, 2026, 12)).toEqual([]);
    expect(selectPartialCoverageCandidateYears([row(2025)], 2026, 2026, 12)).toEqual([]);
    expect(selectPartialCoverageCandidateYears([], 2026, 2026, 1)).toEqual([]);
  });

  it('selects currentUtcYear in mid/late year and adds prior year when currentUtcMonth <= 4', () => {
    const rows = [row(2024), row(2025), row(2026), row(2027)];
    expect(selectPartialCoverageCandidateYears(rows, 2027, 2027, 1)).toEqual([2026, 2027]);
    expect(selectPartialCoverageCandidateYears(rows, 2027, 2027, 4)).toEqual([2026, 2027]);
    expect(selectPartialCoverageCandidateYears(rows, 2027, 2027, 5)).toEqual([2027]);
    expect(selectPartialCoverageCandidateYears(rows, 2027, 2027, 12)).toEqual([2027]);
  });

  it('selects currentUtcYear - 1 past April when it is still the station publishedEndYear', () => {
    const rows = [row(2024), row(2025)];
    expect(selectPartialCoverageCandidateYears(rows, 2025, 2026, 8)).toEqual([2025]);
    expect(selectPartialCoverageCandidateYears(rows, 2026, 2026, 8)).toEqual([]);
  });
});

describe('parseHtfMonthlyCoverage', () => {
  it('parses live captures for partial 2026 (10 months), complete 2025 (12 months), and empty 2027', () => {
    expect(
      parseHtfMonthlyCoverage(readFixture('htf-monthly-8665530-2026.json'), '8665530', 2026),
    ).toEqual({ kind: 'ok', maxMonth: 10 });
    expect(
      parseHtfMonthlyCoverage(readFixture('htf-monthly-8447386-2026.json'), '8447386', 2026),
    ).toEqual({ kind: 'ok', maxMonth: 10 });
    expect(
      parseHtfMonthlyCoverage(readFixture('htf-monthly-9447130-2026.json'), '9447130', 2026),
    ).toEqual({ kind: 'ok', maxMonth: 10 });
    expect(
      parseHtfMonthlyCoverage(readFixture('htf-monthly-8665530-2025.json'), '8665530', 2025),
    ).toEqual({ kind: 'ok', maxMonth: 12 });
    expect(
      parseHtfMonthlyCoverage(readFixture('htf-monthly-8665530-2027.json'), '8665530', 2027),
    ).toEqual({ kind: 'empty' });
  });

  it('computes maxMonth across unsorted rows, case-insensitive station IDs, and all-null 12-month years', () => {
    const unsorted = JSON.stringify({
      count: 3,
      MonthlyFloodCount: [
        { stnId: 'ACT4176', year: 2026, month: 7 },
        { stnId: 'ACT4176', year: 2026, month: 2 },
        { stnId: 'ACT4176', year: 2026, month: 4 },
      ],
    });
    expect(parseHtfMonthlyCoverage(unsorted, 'act4176', 2026)).toEqual({ kind: 'ok', maxMonth: 7 });

    const allMissing1920 = JSON.stringify({
      count: 12,
      MonthlyFloodCount: Array.from({ length: 12 }, (_, idx) => ({
        stnId: '8665530',
        year: 1920,
        month: idx + 1,
        majCount: null,
        modCount: null,
        minCount: null,
        nanCount: 30,
        percent_completeness: null,
      })),
    });
    expect(parseHtfMonthlyCoverage(allMissing1920, '8665530', 1920)).toEqual({
      kind: 'ok',
      maxMonth: 12,
    });
  });

  it.each([
    ['invalid JSON', '<<bad>>'],
    ['HTML 500 capture', readFixture('htf-projection-9063020.html')],
    ['wrong envelope', JSON.stringify({ other: [] })],
    [
      'mismatched station ID',
      JSON.stringify({ MonthlyFloodCount: [{ stnId: '9447130', year: 2026, month: 1 }] }),
    ],
    [
      'mismatched year (e.g. multi-year response)',
      JSON.stringify({
        MonthlyFloodCount: [
          { stnId: '8665530', year: 2025, month: 12 },
          { stnId: '8665530', year: 2026, month: 1 },
        ],
      }),
    ],
    [
      'month below 1',
      JSON.stringify({ MonthlyFloodCount: [{ stnId: '8665530', year: 2026, month: 0 }] }),
    ],
    [
      'month above 12',
      JSON.stringify({ MonthlyFloodCount: [{ stnId: '8665530', year: 2026, month: 13 }] }),
    ],
    [
      'non-integer month',
      JSON.stringify({ MonthlyFloodCount: [{ stnId: '8665530', year: 2026, month: 5.5 }] }),
    ],
    [
      'string month',
      JSON.stringify({ MonthlyFloodCount: [{ stnId: '8665530', year: 2026, month: '10' }] }),
    ],
  ])('throws ServiceUnavailable on %s', (_label, body) => {
    expect(() => parseHtfMonthlyCoverage(body, '8665530', 2026)).toThrow(McpError);
  });
});

describe('CoopsService.readHtfMonthlyCoverage', () => {
  it('caches ok and empty outcomes per (station, year) for 6h and leaves 403/500/corrupt uncached without retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint !== 'htf_monthly') throw new Error(`Unexpected ${endpoint}: ${url}`);
      const station = url.searchParams.get('station')?.toUpperCase();
      const year = url.searchParams.get('year');
      if (station === '8665530' && year === '2026') {
        return new Response(readFixture('htf-monthly-8665530-2026.json'));
      }
      if (station === '8665530' && year === '2025') {
        return new Response(readFixture('htf-monthly-8665530-2025.json'));
      }
      if (station === '8665530' && year === '2027') {
        return new Response(readFixture('htf-monthly-8665530-2027.json'));
      }
      if (station === '4030001') {
        return new Response('{"message":"Forbidden"}', { status: 403 });
      }
      if (station === '5000001') {
        return new Response(readFixture('htf-projection-9063020.html'), {
          status: 500,
          headers: { 'content-type': 'text/html' },
        });
      }
      return new Response('<<corrupt>>');
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const ok2026 = await svc.readHtfMonthlyCoverage('8665530', 2026, createMockContext());
    expect(ok2026).toEqual({ kind: 'ok', maxMonth: 10 });
    expect(Object.fromEntries(callsTo(http, 'htf_monthly')[0]!.searchParams)).toEqual({
      station: '8665530',
      year: '2026',
      application: 'test',
    });

    // Warm cache hit (case-insensitive)
    await svc.readHtfMonthlyCoverage(' 8665530 ', 2026, createMockContext());
    expect(callsTo(http, 'htf_monthly')).toHaveLength(1);

    // Distinct year for same station gets its own cache key
    const ok2025 = await svc.readHtfMonthlyCoverage('8665530', 2025, createMockContext());
    expect(ok2025).toEqual({ kind: 'ok', maxMonth: 12 });
    expect(callsTo(http, 'htf_monthly')).toHaveLength(2);

    // Empty outcome is cached for 6h
    const empty2027 = await svc.readHtfMonthlyCoverage('8665530', 2027, createMockContext());
    expect(empty2027).toEqual({ kind: 'empty' });
    await svc.readHtfMonthlyCoverage('8665530', 2027, createMockContext());
    expect(callsTo(http, 'htf_monthly')).toHaveLength(3);

    // Cache expires after 6h
    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.readHtfMonthlyCoverage('8665530', 2026, createMockContext());
    expect(callsTo(http, 'htf_monthly')).toHaveLength(4);

    // 403 throttle is uncached and never retried
    const before403 = callsTo(http, 'htf_monthly').length;
    expect(await svc.readHtfMonthlyCoverage('4030001', 2026, createMockContext())).toEqual({
      kind: 'failed',
      throttled: true,
    });
    expect(await svc.readHtfMonthlyCoverage('4030001', 2026, createMockContext())).toEqual({
      kind: 'failed',
      throttled: true,
    });
    expect(callsTo(http, 'htf_monthly')).toHaveLength(before403 + 2);

    // 500 HTML and corrupt JSON are uncached and never retried
    const before500 = callsTo(http, 'htf_monthly').length;
    expect(await svc.readHtfMonthlyCoverage('5000001', 2026, createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.readHtfMonthlyCoverage('9990001', 2026, createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.readHtfMonthlyCoverage('9990001', 2026, createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(callsTo(http, 'htf_monthly')).toHaveLength(before500 + 3);
  });

  it('deduplicates concurrent reads and propagates caller abort cleanly', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'test' });
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'htf_monthly',
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((resolve, reject) => {
            release = resolve;
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const leaving = new AbortController();
    const p1 = svc.readHtfMonthlyCoverage(
      '8665530',
      2026,
      createMockContext({ signal: leaving.signal }),
    );
    const p2 = svc.readHtfMonthlyCoverage('8665530', 2026, createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Client cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(requests[0]?.signal.aborted).toBe(false);

    release(new Response(readFixture('htf-monthly-8665530-2026.json')));
    await expect(p2).resolves.toEqual({ kind: 'ok', maxMonth: 10 });
    expect(requests).toHaveLength(1);

    // Pre-aborted caller rejects immediately even when cache is warm
    const preAborted = new AbortController();
    preAborted.abort(abortReason);
    await expect(
      svc.readHtfMonthlyCoverage('8665530', 2026, createMockContext({ signal: preAborted.signal })),
    ).rejects.toBe(abortReason);

    // Sole caller cancelling aborts upstream fetch
    const solo = new AbortController();
    const p3 = svc.readHtfMonthlyCoverage(
      '8447386',
      2026,
      createMockContext({ signal: solo.signal }),
    );
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });
});
