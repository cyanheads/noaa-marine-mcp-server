/**
 * @fileoverview Unit tests for CO-OPS DPAPI `toptenwaterlevels` parsing and mismatch validation.
 * @module tests/services/coops/top-ten-water-levels.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it } from 'vitest';
import { parseTopTenWaterLevels } from '@/services/coops/top-ten-water-levels.js';

function readFixture(name: string): string {
  return readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');
}

describe('parseTopTenWaterLevels', () => {
  it('parses Grand Isle metric MLLW capture preserving rank order and NOAA wording verbatim', () => {
    const outcome = parseTopTenWaterLevels(readFixture('topten-8761724-metric-MLLW.json'), {
      stationId: '8761724',
      datum: 'MLLW',
      units: 'metric',
    });

    expect(outcome.kind).toBe('ok');
    if (outcome.kind !== 'ok') return;
    expect(outcome.entries).toHaveLength(10);
    expect(outcome.entries[0]).toEqual({
      date: '1965-09-09',
      time: '00:00',
      value: 1.874,
      event: 'Hurricane Betsy',
      source: 'Inferred Water Level',
    });
    expect(outcome.entries[1]).toEqual({
      date: '2021-08-29',
      time: '18:42',
      value: 1.812,
      event: 'Hurricane Ida',
      source: 'Observed Peak Water Level',
    });
  });

  it.each([
    ['topten-9447130-english-MLLW.json', '9447130', 'MLLW', '2022-12-27', '16:42', 15.12],
    ['topten-9447130-english-NAVD.json', '9447130', 'NAVD', '2022-12-27', '16:42', 12.77],
    ['topten-9447130-english-STND.json', '9447130', 'STND', '2022-12-27', '16:42', 23.06],
    ['topten-9063020-english-IGLD.json', '9063020', 'IGLD', '2020-11-15', '23:00', 580.35],
    ['topten-9063020-english-LWD.json', '9063020', 'LWD', '2020-11-15', '23:00', 11.12],
  ] as const)(
    'parses %s (%s %s) with matching datum and top entry',
    (fixture, stationId, datum, date, time, value) => {
      const outcome = parseTopTenWaterLevels(readFixture(fixture), {
        stationId,
        datum,
        units: 'english',
      });

      expect(outcome.kind).toBe('ok');
      if (outcome.kind !== 'ok') return;
      expect(outcome.entries[0]).toMatchObject({ date, time, value });
    },
  );

  it('preserves Charleston High Water Mark and Seattle To Be Determined wording verbatim', () => {
    const charleston = parseTopTenWaterLevels(readFixture('topten-8665530-english-MLLW.json'), {
      stationId: '8665530',
      datum: 'MLLW',
      units: 'english',
    });
    expect(charleston.kind).toBe('ok');
    if (charleston.kind === 'ok') {
      expect(charleston.entries[1]).toEqual({
        date: '1940-08-11',
        time: '00:00',
        value: 10.23,
        event: '1940 South Carolina Hurricane',
        source: 'High Water Mark',
      });
    }

    const seattle = parseTopTenWaterLevels(readFixture('topten-9447130-english-MLLW.json'), {
      stationId: '9447130',
      datum: 'MLLW',
      units: 'english',
    });
    expect(seattle.kind).toBe('ok');
    if (seattle.kind === 'ok') {
      expect(seattle.entries[3]).toMatchObject({
        date: '1977-12-15',
        event: 'To Be Determined',
      });
    }
  });

  it('detects HTTP 200 { errorCode: 400 } captures (CRD, DTL) as unsupported_datum', () => {
    expect(
      parseTopTenWaterLevels(readFixture('topten-9439201-english-CRD.json'), {
        stationId: '9439201',
        datum: 'CRD',
        units: 'english',
      }),
    ).toEqual({ kind: 'unsupported_datum' });

    expect(
      parseTopTenWaterLevels(readFixture('topten-9447130-english-DTL.json'), {
        stationId: '9447130',
        datum: 'DTL',
        units: 'english',
      }),
    ).toEqual({ kind: 'unsupported_datum' });
  });

  it('detects silent IGLD substitution in the captured 9063020 MLLW response as datum mismatch', () => {
    expect(
      parseTopTenWaterLevels(readFixture('topten-9063020-english-MLLW.json'), {
        stationId: '9063020',
        datum: 'MLLW',
        units: 'english',
      }),
    ).toEqual({
      kind: 'mismatch',
      field: 'datum',
      expected: 'MLLW',
      received: 'IGLD',
    });
  });

  it('detects empty captures (9410678 and 9999999) as empty', () => {
    expect(
      parseTopTenWaterLevels(readFixture('topten-9410678-english-MLLW.json'), {
        stationId: '9410678',
        datum: 'MLLW',
        units: 'english',
      }),
    ).toEqual({ kind: 'empty' });

    expect(
      parseTopTenWaterLevels(readFixture('topten-9999999-english-MLLW.json'), {
        stationId: '9999999',
        datum: 'MLLW',
        units: 'english',
      }),
    ).toEqual({ kind: 'empty' });
  });

  it('keeps shorter lists intact and omits only null or blank optional fields', () => {
    const body = JSON.stringify({
      units: 'meters',
      topTenWaterLevels: [
        {
          stationId: '9447130',
          peakDate: '2022-12-27',
          peakTime: null,
          height: 4.609,
          datum: 'MLLW',
          event: '',
          source: '   ',
        },
        {
          stationId: '9447130',
          peakDate: '2022-01-07',
          peakTime: '17:00',
          height: 4.426,
          datum: 'MLLW',
          event: 'Winter Storm',
          source: null,
        },
      ],
      self: null,
    });

    expect(
      parseTopTenWaterLevels(body, { stationId: '9447130', datum: 'MLLW', units: 'metric' }),
    ).toEqual({
      kind: 'ok',
      entries: [
        { date: '2022-12-27', value: 4.609 },
        { date: '2022-01-07', time: '17:00', value: 4.426, event: 'Winter Storm' },
      ],
    });
  });

  it('detects unit, stationId, and later-row datum mismatches', () => {
    expect(
      parseTopTenWaterLevels(readFixture('topten-9447130-english-MLLW.json'), {
        stationId: '9447130',
        datum: 'MLLW',
        units: 'metric',
      }),
    ).toEqual({
      kind: 'mismatch',
      field: 'units',
      expected: 'meters',
      received: 'feet',
    });

    expect(
      parseTopTenWaterLevels(readFixture('topten-9410678-english-MLLW.json'), {
        stationId: '9410678',
        datum: 'MLLW',
        units: 'metric',
      }),
    ).toEqual({
      kind: 'mismatch',
      field: 'units',
      expected: 'meters',
      received: 'feet',
    });

    expect(
      parseTopTenWaterLevels(
        JSON.stringify({
          units: 'feet',
          topTenWaterLevels: [
            { stationId: '9447130', peakDate: '2022-12-27', height: 15.12, datum: 'MLLW' },
            { stationId: '8761724', peakDate: '2021-08-29', height: 5.94, datum: 'MLLW' },
          ],
        }),
        { stationId: '9447130', datum: 'MLLW', units: 'english' },
      ),
    ).toEqual({
      kind: 'mismatch',
      field: 'station',
      expected: '9447130',
      received: '8761724',
    });

    expect(
      parseTopTenWaterLevels(
        JSON.stringify({
          units: 'feet',
          topTenWaterLevels: [
            { stationId: '9447130', peakDate: '2022-12-27', height: 15.12, datum: 'MLLW' },
            { stationId: '9447130', peakDate: '2022-01-07', height: 12.1, datum: 'NAVD' },
          ],
        }),
        { stationId: '9447130', datum: 'MLLW', units: 'english' },
      ),
    ).toEqual({
      kind: 'mismatch',
      field: 'datum',
      expected: 'MLLW',
      received: 'NAVD',
    });
  });

  it.each([
    ['invalid JSON', '<<not json>>'],
    ['non-400 DPAPI error code', JSON.stringify({ errorCode: 500, errorMsg: 'Internal error' })],
    ['unexpected object shape', JSON.stringify({ foo: 'bar' })],
    [
      'non-numeric height',
      JSON.stringify({
        units: 'feet',
        topTenWaterLevels: [
          { stationId: '9447130', peakDate: '2022-12-27', height: '15.12', datum: 'MLLW' },
        ],
      }),
    ],
    [
      'blank peakDate',
      JSON.stringify({
        units: 'feet',
        topTenWaterLevels: [
          { stationId: '9447130', peakDate: '   ', height: 15.12, datum: 'MLLW' },
        ],
      }),
    ],
  ])('throws ServiceUnavailable on %s so failures stay uncached', (_label, payload) => {
    let thrown: unknown;
    try {
      parseTopTenWaterLevels(payload, { stationId: '9447130', datum: 'MLLW', units: 'english' });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(McpError);
    expect((thrown as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
  });
});
