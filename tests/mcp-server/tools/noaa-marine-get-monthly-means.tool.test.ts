/**
 * @fileoverview Tests for noaa_marine_get_monthly_means, driven end to end through the real
 * `CoopsService` against a fake CO-OPS upstream — the seam is HTTP, never a service method.
 * @module tests/mcp-server/tools/noaa-marine-get-monthly-means.tool.test
 */

import { readFileSync } from 'node:fs';
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { noaaMarineGetMonthlyMeans } from '@/mcp-server/tools/definitions/noaa-marine-get-monthly-means.tool.js';
import { initCoopsService } from '@/services/coops/coops-service.js';
import {
  type CoopsResponder,
  callsTo,
  coopsEndpoint,
  installCoopsFake,
} from '../../support/coops-http.js';
import { SEATTLE_9447130 } from '../../support/coops-station-records.js';
import {
  healthyTrends,
  TRENDS_ENGLISH,
  TRENDS_SINGLE,
  trendList,
  trendRow,
} from '../../support/sea-level-trends.js';

type Result = Awaited<ReturnType<typeof runToolContract>>;
type ErrorEnvelope = { code: number; data?: Record<string, unknown>; message: string };
type Month = Record<string, number | string>;
type Structured = Record<string, unknown> & { months: Month[] };

/** "Today" for every case — the prior month starts 2026-08-01. */
const TODAY = new Date('2026-09-22T12:00:00Z');

const NOT_OFFERED =
  'No data was found. This product may not be offered at this station at the requested time.';

/** A coastal station-month with every one of the 15 value columns populated, each distinct. */
function coastalRow(year: number, month: number, inferred = '0'): Record<string, string> {
  return {
    year: String(year),
    month: String(month),
    highest: '12.512',
    MHHW: '9.012',
    MHW: '8.201',
    MSL: '6.643',
    MTL: '6.617',
    MLW: '5.033',
    MLLW: '2.349',
    DTL: '5.681',
    GT: '6.663',
    MN: '3.168',
    DHQ: '0.811',
    DLQ: '2.684',
    HWI: '4.52',
    LWI: '10.83',
    lowest: '-1.918',
    inferred,
  };
}

/** A Great Lakes station-month at IGLD, as CO-OPS sends it: only three values populated. */
function greatLakesRow(year: number, month: number): Record<string, string> {
  return {
    year: String(year),
    month: String(month),
    highest: '579.117',
    MHHW: '',
    MHW: '',
    MSL: '578.061',
    MTL: '',
    MLW: '',
    MLLW: '',
    DTL: '',
    GT: '',
    MN: '',
    DHQ: '',
    DLQ: '',
    HWI: '',
    LWI: '',
    lowest: '576.978',
    inferred: '0',
  };
}

/** `count` consecutive coastal months starting at `year`-`month`. */
function coastalSeries(year: number, month: number, count: number): Record<string, string>[] {
  return Array.from({ length: count }, (_, i) => {
    const index = year * 12 + (month - 1) + i;
    return coastalRow(Math.floor(index / 12), (index % 12) + 1);
  });
}

/** Default mdapi station record answering any station ID in monthly-means tests. */
function defaultStationRecord(url: URL): Response {
  const id =
    url.pathname
      .split('/')
      .pop()
      ?.replace(/\.json$/i, '') ?? '9447130';
  if (id === '9447130') return Response.json(SEATTLE_9447130);
  return Response.json({
    count: 1,
    units: null,
    stations: [
      {
        id,
        name: 'Station',
        greatlakes: id === '9087044',
        floodlevels: null,
        datums: { epoch: id === '9087044' ? null : '1983-2001', units: 'meters', datums: [] },
        disclaimers: { disclaimers: [] },
      },
    ],
    self: null,
  });
}

/**
 * CO-OPS answering `monthly_mean` with these rows, the sea-level trend list with `trends`, and
 * the mdapi station record with `station`. Any other request fails the test.
 */
function monthlyCoops(
  rows: readonly Record<string, string>[],
  name = 'Seattle',
  trends: (url: URL) => Response = healthyTrends,
  station: (url: URL) => Response = defaultStationRecord,
): CoopsResponder {
  return (endpoint, url) => {
    if (endpoint === 'trends') return trends(url);
    if (endpoint === 'station') return station(url);
    if (endpoint !== 'data' || url.searchParams.get('product') !== 'monthly_mean') {
      throw new Error(`Unexpected CO-OPS ${endpoint} request: ${url}`);
    }
    return Response.json({ metadata: { id: '9447130', name }, data: rows });
  };
}

/** CO-OPS answering every data request with this status and error message. */
function coopsError(message: string, status = 200): CoopsResponder {
  return () => new Response(JSON.stringify({ error: { message } }), { status });
}

/** Live catalog rows, trimmed to the fields a datum rejection's lookup reads. */
const SEATTLE_GAUGE = {
  id: '9447130',
  name: 'Seattle',
  lat: 47.60264,
  lng: -122.3393,
  greatlakes: false,
};
const CALUMET_GAUGE = {
  id: '9087044',
  name: 'Calumet Harbor',
  lat: 41.72972,
  lng: -87.53833,
  greatlakes: true,
};
/** Port Allen: a retired gauge (1988–1997), in `historicwl` but not `waterlevels`. */
const PORT_ALLEN_GAUGE = {
  id: '1611347',
  name: 'PORT ALLEN, HANAPEPE BAY, KAUAI ISLAND',
  lat: 21.9033,
  lng: -159.592,
  greatlakes: false,
};
/** Waimea Bay: a subordinate tide-prediction station that has never had a gauge. */
const WAIMEA_TIDE = { id: '1611401', name: 'Waimea Bay', lat: 21.9567, lng: -159.673, type: 'S' };

/** The catalog answered per type from `catalogs`; every data request goes to `data`. */
function withCatalogs(
  data: CoopsResponder,
  catalogs: Record<string, readonly Record<string, unknown>[]>,
): CoopsResponder {
  return (endpoint, url) => {
    if (endpoint !== 'catalog') return data(endpoint, url);
    const list = catalogs[url.searchParams.get('type') ?? ''];
    if (!list) throw new Error(`Unexpected catalog read: ${url}`);
    return Response.json({ stations: list });
  };
}

/** The retry clause of a datum hint — where a rejected datum must never reappear. */
const retryClause = (hint: string) => hint.slice(hint.indexOf('Retry with'));

const errorOf = (r: Result) => (r.structuredContent as { error: ErrorEnvelope }).error;
const textOf = (r: Result) => r.content.map((b) => (b as { text?: string }).text ?? '').join('\n');
const hintOf = (r: Result) =>
  (errorOf(r).data?.recovery as { hint?: string } | undefined)?.hint ?? '';
const declared = (reason: string) =>
  noaaMarineGetMonthlyMeans.errors?.find((e) => e.reason === reason)?.recovery ?? '';

/** The failure envelope on both surfaces: code, reason, and the declared recovery. */
function expectFailure(result: Result, code: number, reason: string): void {
  expect(result.isError).toBe(true);
  expect(errorOf(result).code).toBe(code);
  expect(errorOf(result).data?.reason).toBe(reason);
  expect(hintOf(result)).toBe(declared(reason));
  const text = textOf(result);
  const recoveryText =
    reason === 'station_not_found'
      ? 'Use noaa_marine_find_stations with types=\\["water_level"\\] to obtain a valid station ID.'
      : declared(reason);
  expect(text).toContain(`Recovery: ${recoveryText}`);
  expect(text).toContain(`(reason ${reason}`);
}

let http: ReturnType<typeof installCoopsFake> | undefined;

function fake(respond: CoopsResponder): NonNullable<typeof http> {
  http = installCoopsFake(respond);
  return http;
}

beforeEach(() => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initCoopsService(null as any, null as any, { applicationId: 'test' });
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(TODAY);
});

afterEach(() => {
  vi.useRealTimers();
  http?.restore();
  http = undefined;
});

describe('noaa_marine_get_monthly_means', () => {
  describe('the monthly series', () => {
    it('returns one row per month in range and drops the month CO-OPS overruns end_date with', async () => {
      // 2025-01-01 → 2025-12-31 at 9447130 answers 13 rows, the last one 2026-01.
      const upstream = fake(monthlyCoops(coastalSeries(2025, 1, 13)));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '2025-01-01',
        end_date: '2025-12-31',
      });
      const structured = result.structuredContent as Structured;

      expect(result.isError).toBeFalsy();
      expect(structured.months.map((m) => `${m.year}-${m.month}`)).toEqual(
        Array.from({ length: 12 }, (_, i) => `2025-${i + 1}`),
      );
      const text = textOf(result);
      expect(text).toContain('**Months** (12 records)');
      expect(text).toContain('2025-12:');
      expect(text).not.toContain('2026-01');
      // A range of at most limit months comes back whole, with no paging disclosure.
      expect(structured).not.toHaveProperty('truncated');
      expect(structured).not.toHaveProperty('notice');

      const [request] = callsTo(upstream, 'data');
      expect(callsTo(upstream, 'data')).toHaveLength(1);
      expect(Object.fromEntries(request?.searchParams ?? [])).toMatchObject({
        station: '9447130',
        product: 'monthly_mean',
        begin_date: '20250101',
        end_date: '20251231',
        datum: 'MLLW',
        time_zone: 'lst',
        units: 'english',
        format: 'json',
      });
    });

    it('keeps the partial months at both ends of a mid-month range', async () => {
      fake(monthlyCoops(coastalSeries(2025, 1, 4)));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250115',
        end_date: '20250310',
      });
      const structured = result.structuredContent as Structured;

      expect(structured.months.map((m) => m.month)).toEqual([1, 2, 3]);
    });

    it('maps all 18 CO-OPS keys onto the row, on both surfaces', async () => {
      fake(monthlyCoops([coastalRow(2025, 3)]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250301',
        end_date: '20250331',
      });
      const structured = result.structuredContent as Structured;

      expect(structured).toMatchObject({
        station_id: '9447130',
        station_name: 'Seattle',
        datum: 'MLLW',
        units: 'english',
        begin_date: '20250301',
        end_date: '20250331',
      });
      expect(structured.months).toEqual([
        {
          year: 2025,
          month: 3,
          highest: 12.512,
          mhhw: 9.012,
          mhw: 8.201,
          msl: 6.643,
          mtl: 6.617,
          mlw: 5.033,
          mllw: 2.349,
          dtl: 5.681,
          gt: 6.663,
          mn: 3.168,
          dhq: 0.811,
          dlq: 2.684,
          hwi: 4.52,
          lwi: 10.83,
          lowest: -1.918,
          inferred: '0',
        },
      ]);

      const text = textOf(result);
      expect(text).toContain('## Monthly Means — Seattle (9447130)');
      expect(text).toContain('**Datum:** MLLW · **Units:** english · **Range:** 20250301–20250331');
      expect(text).toBe(
        [
          '## Monthly Means — Seattle (9447130)',
          '**Datum:** MLLW · **Units:** english · **Range:** 20250301–20250331',
          '**Datum epoch:** 1983-2001',
          '**NOAA sea-level trend:** 0.82 ± 0.03 inches/decade, 1899-01-15 to 2025-12-15',
          '',
          '**Months** (1 records):',
          '2025-03: highest 12.512 ft · MHHW 9.012 ft · MHW 8.201 ft · MSL 6.643 ft · MTL 6.617 ft · MLW 5.033 ft · MLLW 2.349 ft · DTL 5.681 ft · GT 6.663 ft · MN 3.168 ft · DHQ 0.811 ft · DLQ 2.684 ft · HWI 4.52 h · LWI 10.83 h · lowest -1.918 ft · inferred 0',
        ].join('\n'),
      );
    });

    it('labels heights in meters under metric and keeps the intervals in hours', async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 3)]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250301',
        end_date: '20250331',
        units: 'metric',
      });

      expect(callsTo(upstream, 'data')[0]?.searchParams.get('units')).toBe('metric');
      const text = textOf(result);
      expect(text).toContain('MSL 6.643 m ·');
      expect(text).toContain('HWI 4.52 h');
    });

    it('omits every value sent as an empty string — a Great Lakes station at IGLD', async () => {
      const upstream = fake(
        monthlyCoops([greatLakesRow(2025, 1), greatLakesRow(2025, 2)], 'Calumet Harbor'),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9087044',
        begin_date: '20250101',
        end_date: '20250228',
        datum: 'IGLD',
      });
      const structured = result.structuredContent as Structured;

      expect(callsTo(upstream, 'data')[0]?.searchParams.get('datum')).toBe('IGLD');
      for (const month of structured.months) {
        expect(Object.keys(month).sort()).toEqual(
          ['highest', 'inferred', 'lowest', 'month', 'msl', 'year'].sort(),
        );
      }
      expect(structured.months[0]).toEqual({
        year: 2025,
        month: 1,
        highest: 579.117,
        msl: 578.061,
        lowest: 576.978,
        inferred: '0',
      });

      const text = textOf(result);
      expect(text).toContain('2025-01: highest 579.117 ft · MSL 578.061 ft · lowest 576.978 ft');
      expect(text).not.toContain('NaN');
      expect(text).not.toContain('MHHW');
    });

    it('omits a value per field, never zeroing it', async () => {
      const sparse = { ...coastalRow(2025, 5), GT: '', HWI: '', lowest: '' };
      fake(monthlyCoops([sparse]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250501',
        end_date: '20250531',
      });
      const month = (result.structuredContent as Structured).months[0] ?? {};

      expect(month).not.toHaveProperty('gt');
      expect(month).not.toHaveProperty('hwi');
      expect(month).not.toHaveProperty('lowest');
      expect(month.mn).toBe(3.168);
      expect(textOf(result)).not.toContain('GT ');
    });

    it('passes the inferred code through verbatim', async () => {
      fake(
        monthlyCoops([
          coastalRow(2025, 1, '0'),
          coastalRow(2025, 2, '1'),
          coastalRow(2025, 3, '11'),
        ]),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250101',
        end_date: '20250331',
      });
      const structured = result.structuredContent as Structured;

      expect(structured.months.map((m) => m.inferred)).toEqual(['0', '1', '11']);
      const text = textOf(result);
      expect(text).toContain('2025-02:');
      expect(text).toMatch(/2025-03: .* · inferred 11$/m);
    });
  });

  describe('paging', () => {
    // 1975–2025 at 9447130 answers 613 rows: 612 in range plus the overrun month.
    const FIFTY_ONE_YEARS = coastalSeries(1975, 1, 613);
    const RANGE = { station_id: '9447130', begin_date: '19750101', end_date: '20251231' };

    it('describes paging by count, with no response-size budget anywhere on the surface', () => {
      const surface = JSON.stringify([
        noaaMarineGetMonthlyMeans.description,
        z.toJSONSchema(noaaMarineGetMonthlyMeans.input, { io: 'input' }),
        z.toJSONSchema(noaaMarineGetMonthlyMeans.output),
        z.toJSONSchema(z.object(noaaMarineGetMonthlyMeans.enrichment ?? {})),
      ]);

      expect(surface).not.toMatch(/budget|response size|fits? one response|largest page|byte/i);
    });

    it('returns the default 24 months with rows_matched and next_offset, on both surfaces', async () => {
      fake(monthlyCoops(FIFTY_ONE_YEARS));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, RANGE);
      const structured = result.structuredContent as Structured;

      expect(result.isError).toBeFalsy();
      expect(structured.rows_matched).toBe(612);
      expect(structured.months.map((m) => `${m.year}-${m.month}`)).toEqual(
        Array.from({ length: 24 }, (_, i) => `${1975 + Math.floor(i / 12)}-${(i % 12) + 1}`),
      );
      expect(structured.rows_returned).toBe(24);
      expect(structured.page_offset).toBe(0);
      expect(structured.next_offset).toBe(24);
      expect(structured.truncated).toBe(true);

      const text = textOf(result);
      expect(text).toContain('612');
      expect(text).toContain('offset=24');
      expect(String(structured.notice)).toContain('months 1–24 of 612');

      // tools/list advertises the default and no ceiling on either count input.
      const schema = z.toJSONSchema(noaaMarineGetMonthlyMeans.input, { io: 'input' }) as {
        properties: Record<string, Record<string, unknown>>;
      };
      expect(schema.properties.limit).toMatchObject({ default: 24, minimum: 1 });
      expect(schema.properties.limit).not.toHaveProperty('maximum');
      expect(schema.properties.offset).toMatchObject({ default: 0, minimum: 0 });
      expect(schema.properties.offset).not.toHaveProperty('maximum');
    });

    it('walks every page to the end and reassembles the 612 months in order', async () => {
      fake(monthlyCoops(FIFTY_ONE_YEARS));
      const seen: string[] = [];
      let offset: number | null = 0;
      let pages = 0;

      while (offset !== null) {
        const result = await runToolContract(noaaMarineGetMonthlyMeans, { ...RANGE, offset });
        const structured = result.structuredContent as Structured & { next_offset?: number | null };
        seen.push(...structured.months.map((m) => `${m.year}-${m.month}`));
        // Each page steps the offset by exactly the months it carried, 24 until the last.
        const next = structured.next_offset ?? null;
        if (next !== null) expect(next).toBe(offset + 24);
        offset = next;
        pages += 1;
        expect(pages).toBeLessThan(40);
      }

      expect(pages).toBe(26);
      expect(seen).toHaveLength(612);
      expect(seen[0]).toBe('1975-1');
      expect(seen.at(-1)).toBe('2025-12');
      expect(new Set(seen).size).toBe(612);
    });

    it('returns an empty page, not an error, for an offset past the end', async () => {
      fake(monthlyCoops(FIFTY_ONE_YEARS));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, { ...RANGE, offset: 612 });
      const structured = result.structuredContent as Structured;

      expect(result.isError).toBeFalsy();
      expect(structured.months).toEqual([]);
      expect(structured.rows_matched).toBe(612);
      expect(structured.rows_returned).toBe(0);
      expect(structured.next_offset).toBeNull();
      expect(structured.truncated).toBe(false);
      expect(textOf(result)).toContain('past the last of 612 months');
    });

    it('lets limit lower the page', async () => {
      fake(monthlyCoops(FIFTY_ONE_YEARS));
      const small = await runToolContract(noaaMarineGetMonthlyMeans, { ...RANGE, limit: 3 });

      expect((small.structuredContent as Structured).months).toHaveLength(3);
      expect((small.structuredContent as Structured).next_offset).toBe(3);
    });

    it('returns a range under the cap whole on limit 1001, and still says it clamped', async () => {
      fake(monthlyCoops(FIFTY_ONE_YEARS));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, { ...RANGE, limit: 1001 });
      const structured = result.structuredContent as Structured;

      expect(structured.months).toHaveLength(612);
      expect(structured).not.toHaveProperty('next_offset');
      expect(structured).not.toHaveProperty('rows_matched');
      const clamp = 'Requested limit 1001; applied limit 1000, the per-call cap.';
      expect(structured.notice).toBe(clamp);
      expect(textOf(result)).toContain(clamp);
    });

    it('clamps limit 1001 to 1,000 months and leads the page notice with it, on both surfaces', async () => {
      // 1900-01 → 1991-08 is 1,100 months, past the cap.
      fake(monthlyCoops(coastalSeries(1900, 1, 1100)));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '19000101',
        end_date: '19910831',
        limit: 1001,
      });
      const structured = result.structuredContent as Structured;

      expect(result.isError).toBeFalsy();
      expect(structured.months).toHaveLength(1000);
      expect(structured.rows_matched).toBe(1100);
      expect(structured.next_offset).toBe(1000);
      const clamp = 'Requested limit 1001; applied limit 1000, the per-call cap.';
      expect(String(structured.notice).startsWith(`${clamp} `)).toBe(true);
      expect(String(structured.notice)).toContain('months 1–1000 of 1100');
      const text = textOf(result);
      expect(text).toContain(clamp);
      expect(text).toContain('offset=1000');
    });
  });

  describe('local validation', () => {
    it.each(['HWI', 'LWI'])(
      'rejects datum %s at the schema — a lunitidal interval is not a reference plane',
      async (datum) => {
        const upstream = fake(monthlyCoops([coastalRow(2025, 1)]));
        const result = await runToolContract(noaaMarineGetMonthlyMeans, {
          station_id: '9447130',
          begin_date: '20250101',
          end_date: '20250131',
          datum,
        } as never);

        expect(result.isError).toBe(true);
        expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
        expect(textOf(result)).toContain('datum');
        expect(
          noaaMarineGetMonthlyMeans.input.safeParse({
            station_id: '9447130',
            begin_date: '20250101',
            end_date: '20250131',
            datum,
          }).success,
        ).toBe(false);
        expect(callsTo(upstream, 'data')).toHaveLength(0);
      },
    );

    it('accepts every reference plane the schema advertises', () => {
      const datum = noaaMarineGetMonthlyMeans.input.shape.datum.unwrap();
      expect(datum.options).toEqual([
        'MLLW',
        'MHHW',
        'MHW',
        'MTL',
        'MSL',
        'MLW',
        'NAVD',
        'STND',
        'IGLD',
        'LWD',
        'CRD',
      ]);
    });

    it('describes the four ranges as datum-independent differences, not datum-relative heights', () => {
      const month = noaaMarineGetMonthlyMeans.output.shape.months.element.shape;
      for (const key of ['gt', 'mn', 'dhq', 'dlq'] as const) {
        const description = month[key].description ?? '';
        expect(description).toContain('in the requested units');
        expect(description).toContain('difference between two tidal planes');
        expect(description).toContain('same under every datum');
        expect(description).toContain('Omitted when CO-OPS publishes no value for the month');
        expect(description).not.toContain('relative to the requested datum');
      }
      expect(month.msl.description).toContain('relative to the requested datum');
    });

    it('rejects an impossible calendar date without calling CO-OPS', async () => {
      const upstream = fake(monthlyCoops([]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250231',
        end_date: '20250331',
      });

      expectFailure(result, JsonRpcErrorCode.ValidationError, 'invalid_date_range');
      expect(errorOf(result).message).toContain('"20250231"');
      expect(callsTo(upstream, 'data')).toHaveLength(0);
    });

    it('rejects a reversed range without calling CO-OPS', async () => {
      const upstream = fake(monthlyCoops([]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250401',
        end_date: '20250301',
      });

      expectFailure(result, JsonRpcErrorCode.ValidationError, 'invalid_date_range');
      expect(callsTo(upstream, 'data')).toHaveLength(0);
    });

    it('rejects a span over 73,000 days, naming the limit, without calling CO-OPS', async () => {
      const upstream = fake(monthlyCoops([]));
      // 1826-01-01 + 73,001 days = 2025-11-14.
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '18260101',
        end_date: '20251114',
      });

      expectFailure(result, JsonRpcErrorCode.ValidationError, 'date_range_exceeded');
      expect(errorOf(result).message).toContain('73,000');
      expect(errorOf(result).message).toContain('73001');
      expect(callsTo(upstream, 'data')).toHaveLength(0);
    });

    it.each(['start_date', 'startDate'])(
      'reads %s as begin_date and sends CO-OPS that start',
      async (alias) => {
        const upstream = fake(monthlyCoops(coastalSeries(2025, 1, 3)));
        const result = await runToolContract(noaaMarineGetMonthlyMeans, {
          station_id: '9447130',
          [alias]: '2025-01-01',
          end_date: '2025-03-31',
        } as never);

        expect(result.isError).toBeFalsy();
        expect((result.structuredContent as Structured).months).toHaveLength(3);
        expect(callsTo(upstream, 'data')[0]?.searchParams.get('begin_date')).toBe('20250101');
      },
    );

    it('rejects start_date beside begin_date, naming it as the alias it is', async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 1)]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '2025-01-01',
        start_date: '2025-01-02',
        end_date: '2025-01-31',
      } as never);
      const sentence = 'start_date is an alias of begin_date; send one of them, not both.';

      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(errorOf(result).data?.reason).toBe('invalid_arguments');
      expect(hintOf(result)).toContain(sentence);
      expect(textOf(result)).toContain(sentence);
      expect(upstream.calls).toHaveLength(0);
    });

    it('still advertises begin_date alone, and required', () => {
      const schema = z.toJSONSchema(noaaMarineGetMonthlyMeans.input, { io: 'input' }) as {
        properties: Record<string, unknown>;
        required: string[];
      };

      expect(schema.required).toContain('begin_date');
      expect(schema.properties).not.toHaveProperty('start_date');
      expect(schema.properties).not.toHaveProperty('startDate');
    });

    it('accepts a span of exactly 73,000 days', async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 11)]));
      // 1826-01-01 + 73,000 days = 2025-11-13.
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '18260101',
        end_date: '20251113',
      });

      expect(result.isError).toBeFalsy();
      expect(callsTo(upstream, 'data')).toHaveLength(1);
    });
  });

  it.each([
    [
      '20260905',
      [
        [2026, 7],
        [2026, 8],
        [2026, 10],
      ],
      true,
    ],
    [
      '20260905',
      [
        [2026, 7],
        [2026, 8],
        [2026, 9],
        [2026, 10],
      ],
      false,
    ],
    ['20250731', [[2025, 6]], false],
  ] as const)(
    'checks monthly coverage through %s after filtering overruns',
    async (end, bins, partial) => {
      const rows = bins.map(([year, month]) => coastalRow(year, month));
      fake(monthlyCoops(rows));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250601',
        end_date: end,
        limit: 1,
        offset: 4,
      });
      expect(result.structuredContent).toMatchObject({ months: [] });
      const { notice } = result.structuredContent as Structured;
      if (partial) {
        expect(notice).toContain(
          'Last available month: 2026-08. Later data may still await verification.',
        );
        expect(textOf(result)).toContain('Last available month: 2026-08.');
      } else {
        expect(notice).not.toContain('await verification');
        expect(textOf(result)).not.toContain('await verification');
      }
    },
  );

  describe('upstream failures', () => {
    it.each([
      ['20260101', 'no_data'],
      ['19950531', 'datum_unavailable'],
      ['19740601', 'datum_unavailable'],
    ])('uses retirement and the first requested month for %s', async (begin_date, reason) => {
      const station = { id: '9448794', name: 'Anacortes', lat: 48.51, lng: -122.61 };
      const upstream = fake((endpoint, url) => {
        if (endpoint === 'details')
          return Response.json({ id: station.id, removed: '1995-05-17 23:00:00' });
        if (endpoint === 'catalog') {
          return Response.json({
            stations: url.searchParams.get('type') === 'historicwl' ? [station] : [],
          });
        }
        return coopsError('There is no MLLW for the station: 9448794', 400)(endpoint, url);
      });
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: station.id,
        begin_date,
        end_date: begin_date,
      });
      expect(errorOf(result).data?.reason).toBe(reason);
      expect(errorOf(result).message).toContain('1995-05-17');
      expect(textOf(result)).toContain('1995-05-17');
      expect(callsTo(upstream, 'details')).toHaveLength(1);
      if (reason === 'no_data') {
        expect(hintOf(result)).toContain('latitude 48.51, longitude -122.61');
        expect(hintOf(result)).toContain('types=["water_level"]');
      } else {
        expect(hintOf(result)).toContain('Retry with datum STND');
      }
    });
    it('maps the CO-OPS invalid-station 400 to station_not_found', async () => {
      // The body CO-OPS sends, leading space included.
      fake(coopsError(' The station is not a valid station or there is system error.', 400));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '0000000',
        begin_date: '20250101',
        end_date: '20250131',
      });

      expectFailure(result, JsonRpcErrorCode.NotFound, 'station_not_found');
      expect(errorOf(result).message).toContain('0000000');
    });

    it('maps a datum the station does not carry to datum_unavailable, naming planes that read it', async () => {
      const upstream = fake(
        withCatalogs(coopsError('There is no IGLD for the station: 9447130', 400), {
          waterlevels: [SEATTLE_GAUGE],
        }),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20250101',
        end_date: '20250131',
        datum: 'IGLD',
      });
      const retry = retryClause(hintOf(result));

      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(errorOf(result).data?.reason).toBe('datum_unavailable');
      expect(errorOf(result).message).toContain('IGLD');
      expect(retry).toContain('MLLW');
      expect(retry).toContain('STND');
      expect(retry).not.toContain('IGLD');
      expect(textOf(result)).toContain(retry);
      expect(textOf(result)).toContain('(reason datum_unavailable');
      expect(callsTo(upstream, 'catalog').map((u) => u.searchParams.get('type'))).toEqual([
        'waterlevels',
      ]);
    });

    it('names the Great Lakes planes, never the rejected one, at a Great Lakes gauge', async () => {
      fake(
        withCatalogs(coopsError('There is no MLLW for the station: 9087044', 400), {
          waterlevels: [CALUMET_GAUGE],
        }),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9087044',
        begin_date: '20250101',
        end_date: '20250131',
      });
      const retry = retryClause(hintOf(result));

      expect(errorOf(result).data?.reason).toBe('datum_unavailable');
      for (const datum of ['STND', 'IGLD', 'LWD']) expect(retry).toContain(datum);
      expect(retry).not.toContain('MLLW');
    });

    it('fails no_gauge at a station in neither water-level catalog, on both surfaces', async () => {
      const upstream = fake(
        withCatalogs(coopsError('There is no MLLW for the station: 1611401', 400), {
          waterlevels: [SEATTLE_GAUGE],
          historicwl: [SEATTLE_GAUGE],
          tidepredictions: [WAIMEA_TIDE],
        }),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '1611401',
        begin_date: '20250101',
        end_date: '20250331',
      });
      const hint = hintOf(result);

      expect(result.isError).toBe(true);
      expect(errorOf(result).code).toBe(JsonRpcErrorCode.NotFound);
      expect(errorOf(result).data?.reason).toBe('no_gauge');
      expect(hint).toContain('noaa_marine_find_stations');
      expect(hint).toContain('latitude 21.9567, longitude -159.673');
      expect(hint).toContain('noaa_marine_get_tide_predictions');
      const text = textOf(result);
      expect(text).toContain('no water-level gauge');
      expect(text).toContain('noaa_marine_get_tide_predictions');
      expect(text).toContain('(reason no_gauge');
      expect(callsTo(upstream, 'catalog').map((u) => u.searchParams.get('type'))).toEqual([
        'waterlevels',
        'historicwl',
        'tidepredictions',
      ]);
    });

    it('keeps datum_unavailable at a retired gauge listed only in historicwl', async () => {
      fake(
        withCatalogs(
          coopsError(
            ' The supported Datum values are: MHHW, MHW, MTL, MSL, MLW, MLLW, LWI, HWI',
            400,
          ),
          { waterlevels: [SEATTLE_GAUGE], historicwl: [PORT_ALLEN_GAUGE] },
        ),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '1611347',
        begin_date: '19960101',
        end_date: '19961231',
        datum: 'NAVD',
      });

      expect(errorOf(result).data?.reason).toBe('datum_unavailable');
      expect(hintOf(result)).toContain('NAVD88');
    });

    it.each([
      ['ending on the first day of the prior month', '20260701', '20260801'],
      ['reaching into the current month', '20260801', '20260930'],
    ])('reports verified_data_lag for a window %s', async (_label, begin, end) => {
      fake(coopsError(NOT_OFFERED));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: begin,
        end_date: end,
      });

      expectFailure(result, JsonRpcErrorCode.NotFound, 'verified_data_lag');
    });

    it.each([
      ['in 1850, before the station record', '18500101', '18501231'],
      ['ending the day before the prior month', '20260101', '20260731'],
    ])('reports no_data for a window %s', async (_label, begin, end) => {
      fake(coopsError(NOT_OFFERED));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: begin,
        end_date: end,
      });

      expectFailure(result, JsonRpcErrorCode.NotFound, 'no_data');
      expect(hintOf(result)).not.toContain('verif');
    });

    it('applies the same window rule when CO-OPS returns only the overrun month', async () => {
      fake(withCatalogs(monthlyCoops([coastalRow(2026, 10)]), { waterlevels: [SEATTLE_GAUGE] }));
      const lag = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20260901',
        end_date: '20260930',
      });
      expectFailure(lag, JsonRpcErrorCode.NotFound, 'verified_data_lag');

      http?.restore();
      fake(withCatalogs(monthlyCoops([]), { waterlevels: [SEATTLE_GAUGE] }));
      const early = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '19000101',
        end_date: '19001231',
      });
      expectFailure(early, JsonRpcErrorCode.NotFound, 'no_data');
    });
  });

  describe("NOAA's sea-level trend", () => {
    const MARCH = { station_id: '9447130', begin_date: '20250301', end_date: '20250331' };
    const TREND_FAILED =
      "NOAA's sea-level trend list could not be read in full, so noaa_trend is omitted; the months are unaffected. Calling again retries the trend read.";
    const TREND_THROTTLED =
      "CO-OPS answered the read of NOAA's sea-level trend list with HTTP 403, which it returns while it throttles a burst of requests from one address, so noaa_trend is omitted; the months are unaffected. Wait a couple of minutes before calling again for the trend.";

    /** A trend request that stays open until its signal aborts, then rejects as fetch does. */
    const hangingTrends = (request: Request) =>
      new Promise<Response>((_, reject) => {
        request.signal.addEventListener('abort', () => reject(request.signal.reason), {
          once: true,
        });
      });

    it("attaches NOAA's english trend on both surfaces, read once after the months", async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 3)]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, MARCH);
      const structured = result.structuredContent as Structured;

      expect(structured.noaa_trend).toEqual({
        trend: 0.82,
        trend_error: 0.03,
        trend_units: 'inches/decade',
        start_date: '1899-01-15',
        end_date: '2025-12-15',
      });
      expect(structured).not.toHaveProperty('notice');
      expect(textOf(result)).toContain(
        '**NOAA sea-level trend:** 0.82 ± 0.03 inches/decade, 1899-01-15 to 2025-12-15',
      );
      expect(upstream.calls.map((call) => coopsEndpoint(call.request.url))).toEqual([
        'data',
        'trends',
        'station',
      ]);
      expect(callsTo(upstream, 'trends')[0]?.searchParams.has('units')).toBe(false);
    });

    it("attaches NOAA's metric figures under metric, read with units=metric", async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 3)]));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        ...MARCH,
        units: 'metric',
      });

      expect((result.structuredContent as Structured).noaa_trend).toEqual({
        trend: 2.09,
        trend_error: 0.07,
        trend_units: 'mm/yr',
        start_date: '1899-01-15',
        end_date: '2025-12-15',
      });
      expect(textOf(result)).toContain(
        '**NOAA sea-level trend:** 2.09 ± 0.07 mm/yr, 1899-01-15 to 2025-12-15',
      );
      expect(callsTo(upstream, 'trends')[0]?.searchParams.get('units')).toBe('metric');
    });

    it.each([
      ['english', -0.22, '-0.22 ± 0.36 inches/decade'],
      ['metric', -0.56, '-0.56 ± 0.91 mm/yr'],
    ] as const)(
      'carries the segment before the split at 1630000 under %s',
      async (units, trend, line) => {
        fake(monthlyCoops([coastalRow(2025, 3)], 'Kodiak Island'));
        const result = await runToolContract(noaaMarineGetMonthlyMeans, {
          ...MARCH,
          station_id: '1630000',
          units,
        });
        const noaaTrend = (result.structuredContent as Structured).noaa_trend as Record<
          string,
          unknown
        >;

        expect(noaaTrend.prior_segment).toMatchObject({
          trend,
          start_date: '1948-01-15',
          end_date: '1993-08-08',
        });
        expect(noaaTrend.start_date).toBe('1993-09-08');
        expect(textOf(result)).toContain(`**Prior segment:** ${line}, 1948-01-15 to 1993-08-08`);
      },
    );

    it("relays NOAA's annotation raw in structuredContent and escaped in content", async () => {
      const annotated = {
        ...trendRow(TRENDS_ENGLISH, '9447130'),
        annotation: 'Datum *shift* [see] <b>',
      };
      fake(
        monthlyCoops([coastalRow(2025, 3)], 'Seattle', () =>
          Response.json(trendList([annotated, trendRow(TRENDS_ENGLISH, '1630000')])),
        ),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, MARCH);

      expect((result.structuredContent as Structured).noaa_trend).toMatchObject({
        annotation: 'Datum *shift* [see] <b>',
      });
      expect(textOf(result)).toContain('**Trend annotation:** Datum \\*shift\\* \\[see\\] \\<b>');
    });

    it('renders only the trend fields NOAA published', () => {
      const render = (noaa_trend: Record<string, unknown>) =>
        noaaMarineGetMonthlyMeans
          .format?.({
            station_id: '9447130',
            station_name: 'Seattle',
            datum: 'MLLW',
            units: 'english',
            begin_date: '20250301',
            end_date: '20250331',
            months: [],
            noaa_trend: noaa_trend as never,
          })
          .map((block) => (block.type === 'text' ? block.text : ''))
          .join('\n') ?? '';

      expect(render({ trend: 0.82, trend_units: 'inches/decade' })).toContain(
        '**NOAA sea-level trend:** 0.82 inches/decade\n',
      );
      expect(
        render({ trend: 0.82, trend_units: 'inches/decade', start_date: '1899-01-15' }),
      ).toContain('**NOAA sea-level trend:** 0.82 inches/decade, from 1899-01-15\n');
      expect(
        render({
          trend: 2.12,
          trend_units: 'inches/decade',
          end_date: '2025-12-15',
          prior_segment: { trend: -0.22, end_date: '1993-08-08' },
        }),
      ).toContain(
        '**NOAA sea-level trend:** 2.12 inches/decade, through 2025-12-15\n**Prior segment:** -0.22 inches/decade, through 1993-08-08\n',
      );
    });

    it('returns the 11 months of 9448794 at STND in 1974 with no noaa_trend and the notice, on both surfaces', async () => {
      // CO-OPS answers 1974-02 through the 1975-01 overrun month; NOAA lists no trend for 9448794.
      fake(monthlyCoops(coastalSeries(1974, 2, 12), 'Anacortes'));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9448794',
        begin_date: '19740101',
        end_date: '19741231',
        datum: 'STND',
      });
      const structured = result.structuredContent as Structured;
      const notice =
        'NOAA publishes no sea-level trend for station 9448794, so noaa_trend is omitted.';

      expect(result.isError).toBeFalsy();
      expect(structured.months).toHaveLength(11);
      expect(structured).not.toHaveProperty('noaa_trend');
      expect(structured.notice).toBe(notice);
      const text = textOf(result);
      expect(text).toContain(notice);
      expect(text).not.toContain('NOAA sea-level trend:');
    });

    it("gives another station the failed-read notice when NOAA answers with one station's row, and caches nothing", async () => {
      const upstream = fake(
        monthlyCoops([coastalRow(2025, 3)], 'Seattle', () => Response.json(TRENDS_SINGLE)),
      );
      const seattle = await runToolContract(noaaMarineGetMonthlyMeans, MARCH);
      const structured = seattle.structuredContent as Structured;

      expect(structured.months).toHaveLength(1);
      expect(structured).not.toHaveProperty('noaa_trend');
      expect(structured.notice).toBe(TREND_FAILED);
      expect(textOf(seattle)).toContain(TREND_FAILED);

      const boston = await runToolContract(noaaMarineGetMonthlyMeans, {
        ...MARCH,
        station_id: '8516945',
      });
      expect((boston.structuredContent as Structured).noaa_trend).toMatchObject({
        trend: 1.08,
        trend_units: 'inches/decade',
      });
      expect(boston.structuredContent).not.toHaveProperty('notice');
      expect(callsTo(upstream, 'trends')).toHaveLength(2);
    });

    it.each([
      ['an HTTP 503', () => new Response('upstream down', { status: 503 }), TREND_FAILED],
      ['an HTTP 404', () => new Response('not found', { status: 404 }), TREND_FAILED],
      ['a body that is not JSON', () => new Response('<<not json>>'), TREND_FAILED],
      [
        'an HTTP 403',
        () => new Response('{"message":"Forbidden"}', { status: 403 }),
        TREND_THROTTLED,
      ],
    ])(
      'returns the months with the notice when the trend read meets %s',
      async (_label, respond, notice) => {
        const upstream = fake(monthlyCoops(coastalSeries(2025, 1, 3), 'Seattle', respond));
        const result = await runToolContract(noaaMarineGetMonthlyMeans, {
          ...MARCH,
          begin_date: '20250101',
        });
        const structured = result.structuredContent as Structured;

        expect(result.isError).toBeFalsy();
        expect(structured.months.map((m) => m.month)).toEqual([1, 2, 3]);
        expect(structured).not.toHaveProperty('noaa_trend');
        expect(structured.notice).toBe(notice);
        expect(textOf(result)).toContain(notice);
        expect(textOf(result)).not.toContain('NOAA sea-level trend:');
        expect(callsTo(upstream, 'trends')).toHaveLength(1);
      },
    );

    it('returns the months with the failed-read notice when the trend read has not answered in 5 seconds', async () => {
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      vi.setSystemTime(TODAY);
      const upstream = createFetchMock([
        {
          match: (request) => coopsEndpoint(request.url) === 'data',
          respond: () =>
            Response.json({ metadata: { name: 'Seattle' }, data: [coastalRow(2025, 3)] }),
        },
        {
          match: (request) => coopsEndpoint(request.url) === 'station',
          respond: () => Response.json(SEATTLE_9447130),
        },
        { match: (request) => coopsEndpoint(request.url) === 'trends', respond: hangingTrends },
      ]);
      upstream.install();
      onTestFinished(() => upstream.restore());

      const pending = runToolContract(noaaMarineGetMonthlyMeans, MARCH);
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      const structured = result.structuredContent as Structured;

      expect(structured.months).toHaveLength(1);
      expect(structured).not.toHaveProperty('noaa_trend');
      expect(structured.notice).toBe(TREND_FAILED);
    });

    it('lets a cancellation during the trend read propagate instead of returning the months with a notice', async () => {
      const caller = new AbortController();
      const trendRequests: Request[] = [];
      const upstream = createFetchMock([
        {
          match: (request) => coopsEndpoint(request.url) === 'data',
          respond: () =>
            Response.json({ metadata: { name: 'Seattle' }, data: [coastalRow(2025, 3)] }),
        },
        {
          match: (request) => coopsEndpoint(request.url) === 'station',
          respond: () => Response.json(SEATTLE_9447130),
        },
        {
          match: (request) => coopsEndpoint(request.url) === 'trends',
          respond: (request) => {
            trendRequests.push(request);
            return hangingTrends(request);
          },
        },
      ]);
      upstream.install();
      onTestFinished(() => upstream.restore());
      const ctx = createMockContext({
        errors: noaaMarineGetMonthlyMeans.errors,
        signal: caller.signal,
      });

      // The handler itself, not runToolContract, which settles any aborted call as RequestCancelled.
      const run = noaaMarineGetMonthlyMeans.handler(
        noaaMarineGetMonthlyMeans.input.parse(MARCH),
        ctx,
      );
      await vi.waitFor(() => expect(trendRequests).toHaveLength(1));
      const reason = new DOMException('Client cancelled', 'AbortError');
      caller.abort(reason);

      await expect(run).rejects.toBe(reason);
      expect(trendRequests[0]?.signal.aborted).toBe(true);
    });

    it('attaches the trend to a page past the last month too', async () => {
      fake(monthlyCoops(coastalSeries(2025, 1, 3)));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        ...MARCH,
        begin_date: '20250101',
        offset: 3,
      });
      const structured = result.structuredContent as Structured;

      expect(structured.months).toEqual([]);
      expect(structured.next_offset).toBeNull();
      expect(structured.noaa_trend).toMatchObject({ trend: 0.82 });
      expect(textOf(result)).toContain('**NOAA sea-level trend:** 0.82 ± 0.03 inches/decade');
    });

    it('composes the trend notice after the clamp notice, in one string', async () => {
      fake(
        monthlyCoops(
          coastalSeries(2025, 1, 3),
          'Seattle',
          () => new Response('down', { status: 503 }),
        ),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        ...MARCH,
        begin_date: '20250101',
        limit: 1001,
      });

      expect((result.structuredContent as Structured).notice).toBe(
        `Requested limit 1001; applied limit 1000, the per-call cap. ${TREND_FAILED}`,
      );
    });

    it('reads no trend when the months fail', async () => {
      const upstream = fake(coopsError(NOT_OFFERED));
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        begin_date: '20260101',
        end_date: '20260731',
      });

      expectFailure(result, JsonRpcErrorCode.NotFound, 'no_data');
      expect(callsTo(upstream, 'trends')).toHaveLength(0);
    });

    it('reads the trend list once per unit system across calls', async () => {
      const upstream = fake(monthlyCoops([coastalRow(2025, 3)]));
      await runToolContract(noaaMarineGetMonthlyMeans, MARCH);
      await runToolContract(noaaMarineGetMonthlyMeans, { ...MARCH, station_id: '1630000' });
      await runToolContract(noaaMarineGetMonthlyMeans, { ...MARCH, units: 'metric' });
      await runToolContract(noaaMarineGetMonthlyMeans, { ...MARCH, units: 'metric' });

      expect(callsTo(upstream, 'trends').map((url) => url.searchParams.get('units'))).toEqual([
        null,
        'metric',
      ]);
    });

    it('advertises noaa_trend as an optional output field, in the description and the notice', () => {
      const output = z.toJSONSchema(noaaMarineGetMonthlyMeans.output) as {
        properties: Record<string, { type?: string }>;
        required?: string[];
      };

      expect(output.properties.noaa_trend?.type).toBe('object');
      expect(output.required).not.toContain('noaa_trend');
      expect(noaaMarineGetMonthlyMeans.description).toContain('noaa_trend');
      expect(noaaMarineGetMonthlyMeans.enrichment?.notice?.description).toContain('noaa_trend');
    });
  });

  describe('station disclaimers and datum_epoch (#76)', () => {
    const loadFixture = (name: string) =>
      JSON.parse(
        readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
      ) as object;

    const NIAGARA_9063007 = loadFixture('mdapi-station-9063007.json');
    const ARANSAS_8775241 = loadFixture('mdapi-station-8775241.json');
    const GRAND_ISLE_8761724 = loadFixture('mdapi-station-8761724.json');
    const ST_HELENS_9439201_LIVE = loadFixture('mdapi-station-9439201.json');
    const MARCH = { begin_date: '20250301', end_date: '20250331' };

    it('returns TCOON caution and datum_epoch on 8775241 MLLW, on both surfaces', async () => {
      const upstream = fake(
        monthlyCoops([coastalRow(2025, 3)], 'Aransas, Aransas Pass', healthyTrends, () =>
          Response.json(ARANSAS_8775241),
        ),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '8775241',
        ...MARCH,
      });
      const structured = result.structuredContent as Structured & {
        datum_epoch?: string;
        station_disclaimers?: string[];
      };

      expect(result.isError).toBeFalsy();
      expect(structured.datum_epoch).toBe('1983-2001');
      expect(structured.station_disclaimers).toHaveLength(1);
      expect(structured.station_disclaimers?.[0]).toContain(
        'Texas Coastal Ocean Observation Network (TCOON)',
      );
      const text = textOf(result);
      expect(text).toContain('**Datum epoch:** 1983-2001');
      expect(text).toContain('**Station disclaimers:**');
      expect(text).toContain('Texas Coastal Ocean Observation Network (TCOON)');
      expect(callsTo(upstream, 'station')).toHaveLength(1);
      expect(callsTo(upstream, 'station')[0]!.searchParams.get('expand')).toBe(
        'floodlevels,datums,disclaimers',
      );
    });

    it('returns Niagara caution with mailto link and omits datum_epoch on 9063007 IGLD', async () => {
      fake(
        monthlyCoops([greatLakesRow(2025, 3)], 'Ashland Ave', healthyTrends, () =>
          Response.json(NIAGARA_9063007),
        ),
      );
      const result = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9063007',
        datum: 'IGLD',
        ...MARCH,
      });
      const structured = result.structuredContent as Structured & {
        datum_epoch?: string;
        station_disclaimers?: string[];
      };

      expect(structured).not.toHaveProperty('datum_epoch');
      expect(structured.station_disclaimers).toEqual([
        'Water Level data from this station not to be used for navigation. For more information please contact CO-OPS User Services (mailto:tide.predictions@noaa.gov).',
      ]);
      expect(textOf(result)).toContain('CO-OPS User Services (mailto:tide.predictions@noaa.gov)');
      expect(textOf(result)).not.toContain('**Datum epoch:**');
    });

    it('returns 2012-2016 epoch on 8761724 MLLW, omits epoch on NAVD/STND/CRD, and preserves CRD disclaimer', async () => {
      const upstream = fake(
        monthlyCoops([coastalRow(2025, 3)], 'Station', healthyTrends, (url) => {
          const id = url.pathname.split('/').pop()!.replace('.json', '');
          if (id === '8761724') return Response.json(GRAND_ISLE_8761724);
          if (id === '9439201') return Response.json(ST_HELENS_9439201_LIVE);
          return Response.json(SEATTLE_9447130);
        }),
      );

      const grandIsle = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '8761724',
        datum: 'MLLW',
        ...MARCH,
      });
      expect(grandIsle.structuredContent).toMatchObject({ datum_epoch: '2012-2016' });
      expect(grandIsle.structuredContent).not.toHaveProperty('station_disclaimers');

      for (const datum of ['NAVD', 'STND'] as const) {
        const res = await runToolContract(noaaMarineGetMonthlyMeans, {
          station_id: '9447130',
          datum,
          ...MARCH,
        });
        expect(res.structuredContent).not.toHaveProperty('datum_epoch');
      }

      const stHelensMllw = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9439201',
        datum: 'MLLW',
        ...MARCH,
      });
      expect(stHelensMllw.structuredContent).toMatchObject({ datum_epoch: '1983-2001' });
      expect(
        (stHelensMllw.structuredContent as { station_disclaimers?: string[] })
          .station_disclaimers?.[0],
      ).toContain('Columbia River Datum (CRD) (https://tidesandcurrents.noaa.gov/crd.html)');

      const stHelensCrd = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9439201',
        datum: 'CRD',
        ...MARCH,
      });
      expect(stHelensCrd.structuredContent).not.toHaveProperty('datum_epoch');
      expect(
        (stHelensCrd.structuredContent as { station_disclaimers?: string[] })
          .station_disclaimers?.[0],
      ).toContain('Columbia River Datum (CRD) (https://tidesandcurrents.noaa.gov/crd.html)');

      // One cached station read per unique station across multiple datums
      expect(callsTo(upstream, 'station')).toHaveLength(3);
    });

    it('makes zero station metadata requests when monthly_mean fails (invalid station, datum, no_data, or 403)', async () => {
      for (const respond of [
        coopsError(' The station is not a valid station or there is system error.', 400),
        coopsError('There is no IGLD for the station: 9447130', 400),
        coopsError(NOT_OFFERED),
        () => new Response('{"message":"Forbidden"}', { status: 403 }),
      ]) {
        http?.restore();
        const upstream = fake(respond);
        const result = await runToolContract(noaaMarineGetMonthlyMeans, {
          station_id: '9447130',
          ...MARCH,
        });
        expect(result.isError).toBe(true);
        expect(callsTo(upstream, 'station')).toHaveLength(0);
      }
    });

    it('keeps months intact with one failure notice when station metadata fails or is throttled, and propagates caller abort', async () => {
      const failedHttp = fake(
        monthlyCoops(
          [coastalRow(2025, 3)],
          'Seattle',
          healthyTrends,
          () => new Response('down', { status: 503 }),
        ),
      );
      const failed = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        ...MARCH,
      });
      const failedStructured = failed.structuredContent as Structured & { notice?: string };
      expect(failed.isError).toBeFalsy();
      expect(failedStructured.months).toHaveLength(1);
      expect(failedStructured).not.toHaveProperty('datum_epoch');
      expect(failedStructured).not.toHaveProperty('station_disclaimers');
      expect(failedStructured.notice).toContain('The station metadata read failed');
      expect(callsTo(failedHttp, 'station')).toHaveLength(1);

      http?.restore();
      fake(
        monthlyCoops(
          [coastalRow(2025, 3)],
          'Seattle',
          healthyTrends,
          () => new Response('{"message":"Forbidden"}', { status: 403 }),
        ),
      );
      const throttled = await runToolContract(noaaMarineGetMonthlyMeans, {
        station_id: '9447130',
        ...MARCH,
      });
      const throttleNotice = String((throttled.structuredContent as { notice?: string }).notice);
      expect(throttleNotice).toContain('HTTP 403');
      expect(throttleNotice).toContain('couple of minutes');

      // Caller cancellation during station metadata read propagates
      http?.restore();
      const caller = new AbortController();
      const stationRequests: Request[] = [];
      const abortHttp = createFetchMock([
        {
          match: (r) => coopsEndpoint(r.url) === 'data',
          respond: () =>
            Response.json({ metadata: { name: 'Seattle' }, data: [coastalRow(2025, 3)] }),
        },
        {
          match: (r) => coopsEndpoint(r.url) === 'trends',
          respond: (r) => healthyTrends(new URL(r.url)),
        },
        {
          match: (r) => coopsEndpoint(r.url) === 'station',
          respond: (request) => {
            stationRequests.push(request);
            return new Promise<Response>((_, reject) => {
              request.signal.addEventListener('abort', () => reject(request.signal.reason), {
                once: true,
              });
            });
          },
        },
      ]);
      abortHttp.install();
      onTestFinished(() => abortHttp.restore());

      const ctx = createMockContext({
        errors: noaaMarineGetMonthlyMeans.errors,
        signal: caller.signal,
      });
      const run = noaaMarineGetMonthlyMeans.handler(
        noaaMarineGetMonthlyMeans.input.parse({ station_id: '9447130', ...MARCH }),
        ctx,
      );
      await vi.waitFor(() => expect(stationRequests).toHaveLength(1));
      const reason = new DOMException('Client cancelled', 'AbortError');
      caller.abort(reason);
      await expect(run).rejects.toBe(reason);
      expect(stationRequests[0]?.signal.aborted).toBe(true);
    });
  });
});
