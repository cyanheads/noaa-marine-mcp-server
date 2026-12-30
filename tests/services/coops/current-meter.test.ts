/**
 * @fileoverview Unit tests for CO-OPS current-meter metadata parsing, deployment-window depth
 * resolution, station-name sanitization, and observed current row parsing.
 * @module tests/services/coops/current-meter.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  cleanStationName,
  observedNoDataRecovery,
  parseCurrentMeterMetadata,
  parseObservedCurrentRows,
  resolveCurrentMeterDepth,
} from '@/services/coops/current-meter.js';
import type { CoopsObservedCurrentRow } from '@/services/coops/types.js';

function loadFixtureText(name: string): string {
  return readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');
}

describe('cleanStationName', () => {
  it('returns trimmed real names and rejects blank or literal "null" values', () => {
    expect(cleanStationName('Cape Henry LB 2CH')).toBe('Cape Henry LB 2CH');
    expect(cleanStationName('  Deception Pass (Narrows)  ')).toBe('Deception Pass (Narrows)');
    expect(cleanStationName('null')).toBeUndefined();
    expect(cleanStationName('NULL')).toBeUndefined();
    expect(cleanStationName(' Null ')).toBeUndefined();
    expect(cleanStationName('')).toBeUndefined();
    expect(cleanStationName('   ')).toBeUndefined();
    expect(cleanStationName(null)).toBeUndefined();
    expect(cleanStationName(undefined)).toBeUndefined();
  });
});

describe('parseCurrentMeterMetadata and resolveCurrentMeterDepth', () => {
  const CB0102 = loadFixtureText('mdapi-cb0102-expanded.json');
  const PUG1701 = loadFixtureText('mdapi-PUG1701-expanded.json');
  const SFB1201 = loadFixtureText('mdapi-SFB1201-expanded.json');
  const ACT4176 = loadFixtureText('mdapi-ACT4176-expanded.json');

  it('parses active PORTS meter cb0102 and resolves bin 4 depth within top-level deployment only', () => {
    const meta = parseCurrentMeterMetadata(CB0102, 'cb0102');
    expect(meta).not.toBeNull();
    expect(meta!).toMatchObject({
      id: 'cb0102',
      name: 'Cape Henry LB 2CH',
      hasCurrentMeter: true,
      deployedDate: '2025-01-27',
      retrievedDate: null,
      deploymentActive: true,
      observedst: true,
      binsUnits: 'meters',
      realTimeBin: 4,
    });
    expect(meta!.bins).toHaveLength(15);
    expect(meta!.bins.find((b) => b.num === 4)).toEqual({ num: 4, depth: 6.52 });

    // Within active deployment (2025-01-27..): 6.52 m = 21.39 ft.
    expect(resolveCurrentMeterDepth(meta!, 4, '20261226', '20261226', 'english')).toBe(21.39);
    expect(resolveCurrentMeterDepth(meta!, 4, '20261226', '20261226', 'metric')).toBe(6.52);
    expect(resolveCurrentMeterDepth(meta!, 4, '2025-01-27', '2025-01-27', 'metric')).toBe(6.52);

    // Prior deployment (2020-08-01) or straddling deployment start returns null.
    expect(resolveCurrentMeterDepth(meta!, 4, '20200801', '20200801', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, 4, '20240101', '20240101', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, 4, '20250126', '20250128', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, 999, '20261226', '20261226', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, null, '20261226', '20261226', 'english')).toBeNull();

    // Multi-deployment history is parsed chronologically without changing resolveCurrentMeterDepth.
    expect(meta!.deployments).toHaveLength(47);
    expect(meta!.deployments[0]).toEqual({
      deployedDate: '2004-05-14',
      retrievedDate: '2005-02-08',
      active: false,
    });
    expect(meta!.deployments.at(-1)).toEqual({
      deployedDate: '2025-01-27',
      retrievedDate: null,
      active: true,
    });
  });

  it('parses retired Survey meter SFB1201 ignoring last_good_data for depth and deployments', () => {
    const meta = parseCurrentMeterMetadata(SFB1201, 'SFB1201');
    expect(meta).not.toBeNull();
    expect(meta!).toMatchObject({
      id: 'SFB1201',
      name: 'San Francisco Bay Entrance',
      hasCurrentMeter: true,
      deployedDate: '2012-05-19',
      retrievedDate: '2012-09-11',
      deploymentActive: false,
      observedst: true,
      binsUnits: 'meters',
      realTimeBin: null,
      deployments: [{ deployedDate: '2012-05-19', retrievedDate: '2012-09-11', active: false }],
    });
    // 2012-08-15 is past last_good_data (2012-07-19) yet inside [2012-05-19, 2012-09-11].
    expect(resolveCurrentMeterDepth(meta!, 10, '20120815', '20120815', 'metric')).toBe(37.8);
    expect(resolveCurrentMeterDepth(meta!, 10, '20261226', '20261226', 'metric')).toBeNull();
  });

  it('parses retired Survey meter PUG1701 and enforces both deployed and retrieved bounds', () => {
    const meta = parseCurrentMeterMetadata(PUG1701, 'pug1701');
    expect(meta).not.toBeNull();
    expect(meta!).toMatchObject({
      id: 'PUG1701',
      name: 'Deception Pass (Narrows)',
      hasCurrentMeter: true,
      deployedDate: '2017-04-20',
      retrievedDate: '2017-09-07',
      deploymentActive: false,
      observedst: true,
      binsUnits: 'meters',
      realTimeBin: null,
    });
    expect(meta!.bins).toHaveLength(34);

    // Within [2017-04-20, 2017-09-07]: bin 33 = 5.36 m = 17.59 ft.
    expect(resolveCurrentMeterDepth(meta!, 33, '20170501', '20170501', 'english')).toBe(17.59);
    expect(resolveCurrentMeterDepth(meta!, 33, '20170501', '20170501', 'metric')).toBe(5.36);

    // Outside retrieved or deployed boundary returns null.
    expect(resolveCurrentMeterDepth(meta!, 33, '20170419', '20170501', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, 33, '20170901', '20170908', 'english')).toBeNull();
  });

  it('confirms prediction-only station ACT4176 has no current meter', () => {
    const meta = parseCurrentMeterMetadata(ACT4176, 'ACT4176');
    expect(meta).not.toBeNull();
    expect(meta!).toMatchObject({
      id: 'ACT4176',
      name: 'Maurice River entrance',
      hasCurrentMeter: false,
      deployedDate: null,
      retrievedDate: null,
      deploymentActive: false,
      observedst: null,
      bins: [],
    });
    expect(resolveCurrentMeterDepth(meta!, 1, '20261226', '20261226', 'english')).toBeNull();
  });

  it('handles sparse records, unknown bin units, 0 depth, and mismatched station IDs safely', () => {
    // Mismatched station ID returns null.
    expect(parseCurrentMeterMetadata(CB0102, 'OTHER01')).toBeNull();

    // Missing `retrieved` field does not assume active; zero depth is preserved when active.
    const omittedRetrieved = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'TEST01',
            deployed: '2025-01-01 00:00:00',
            bins: { units: 'meters', bins: [{ num: 1, depth: 0 }] },
          },
        ],
      }),
      'TEST01',
    )!;
    expect(omittedRetrieved.hasCurrentMeter).toBe(true);
    expect(omittedRetrieved.deploymentActive).toBe(false);
    expect(
      resolveCurrentMeterDepth(omittedRetrieved, 1, '20250601', '20250601', 'metric'),
    ).toBeNull();

    const zeroDepthActive = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'TEST02',
            name: 'null',
            deployed: '2025-01-01 00:00:00',
            retrieved: '',
            bins: {
              units: 'meters',
              bins: [
                { num: 1, depth: 0 },
                { num: 2, depth: null },
              ],
            },
          },
        ],
      }),
      'TEST02',
    )!;
    expect(zeroDepthActive.name).toBeNull();
    expect(resolveCurrentMeterDepth(zeroDepthActive, 1, '20250601', '20250601', 'english')).toBe(0);
    expect(
      resolveCurrentMeterDepth(zeroDepthActive, 2, '20250601', '20250601', 'english'),
    ).toBeNull();

    // Non-meter bin units return null rather than misconverting.
    const unknownUnits = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'TEST03',
            deployed: '2025-01-01 00:00:00',
            retrieved: '',
            bins: { units: 'fathoms', bins: [{ num: 1, depth: 5 }] },
          },
        ],
      }),
      'TEST03',
    )!;
    expect(resolveCurrentMeterDepth(unknownUnits, 1, '20250601', '20250601', 'english')).toBeNull();

    // Empty deployments[] and bins[] do not claim a current meter.
    const emptyLists = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [{ id: 'EMPTY1', deployments: { deployments: [] }, bins: { bins: [] } }],
      }),
      'EMPTY1',
    )!;
    expect(emptyLists.hasCurrentMeter).toBe(false);
    expect(emptyLists.deployments).toEqual([]);

    // Falls back to top-level deployed/retrieved when deployments.deployments[] has no valid dates.
    expect(zeroDepthActive.deployments).toEqual([
      { deployedDate: '2025-01-01', retrievedDate: null, active: true },
    ]);
    const unparseableArray = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'TEST04',
            deployed: '2020-03-01 00:00:00',
            retrieved: '2020-09-01 00:00:00',
            deployments: { deployments: [null, { deployed: 'not-a-date', retrieved: '' }] },
          },
        ],
      }),
      'TEST04',
    )!;
    expect(unparseableArray.deployments).toEqual([
      { deployedDate: '2020-03-01', retrievedDate: '2020-09-01', active: false },
    ]);

    // Unbounded deployments.deployments[] entry (omitted/corrupt/inverted retrieved) falls back to valid top-level span.
    const unboundedArray = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'TEST05',
            deployed: '2024-01-01 00:00:00',
            retrieved: '',
            deployments: {
              deployments: [
                { deployed: '2024-01-01 00:00:00' },
                { deployed: '2024-01-01 00:00:00', retrieved: '2023-06-01 00:00:00' },
              ],
            },
          },
        ],
      }),
      'TEST05',
    )!;
    expect(unboundedArray.deployments).toEqual([
      { deployedDate: '2024-01-01', retrievedDate: null, active: true },
    ]);
    expect(observedNoDataRecovery('TEST05', unboundedArray, '20230601', '20230605')).toContain(
      'since 2024-01-01',
    );
  });
});

describe('observedNoDataRecovery', () => {
  const CB0102 = parseCurrentMeterMetadata(
    loadFixtureText('mdapi-cb0102-expanded.json'),
    'cb0102',
  )!;
  const PUG1701 = parseCurrentMeterMetadata(
    loadFixtureText('mdapi-PUG1701-expanded.json'),
    'PUG1701',
  )!;
  const SFB1201 = parseCurrentMeterMetadata(
    loadFixtureText('mdapi-SFB1201-expanded.json'),
    'SFB1201',
  )!;
  const ACT4176 = parseCurrentMeterMetadata(
    loadFixtureText('mdapi-ACT4176-expanded.json'),
    'ACT4176',
  )!;

  it('returns undefined when metadata is missing, undated, or lacks active/retrieved bounds', () => {
    expect(observedNoDataRecovery('SFB1201', undefined, '20261226', '20261226')).toBeUndefined();
    expect(observedNoDataRecovery('ACT4176', ACT4176, '20261226', '20261226')).toBeUndefined();

    const omittedRetrieved = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'SPARSE1',
            deployed: '2025-01-01 00:00:00',
            bins: { units: 'meters', bins: [{ num: 1, depth: 5 }] },
          },
        ],
      }),
      'SPARSE1',
    )!;
    expect(
      observedNoDataRecovery('SPARSE1', omittedRetrieved, '20261226', '20261226'),
    ).toBeUndefined();

    const invertedDates = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'INVERT1',
            deployed: '2025-05-01 00:00:00',
            retrieved: '2025-01-01 00:00:00',
          },
        ],
      }),
      'INVERT1',
    )!;
    expect(
      observedNoDataRecovery('INVERT1', invertedDates, '20261226', '20261226'),
    ).toBeUndefined();
  });

  it('names exact retired single-deployment bounds for SFB1201 and PUG1701, distinguishing outside vs overlapping', () => {
    const sfbAfter = observedNoDataRecovery('SFB1201', SFB1201, '20261226', '20261226')!;
    expect(sfbAfter).toContain('2012-05-19 through 2012-09-11');
    expect(sfbAfter).toContain('outside the requested dates');
    expect(sfbAfter).not.toContain('2012-07-19');

    const sfbBefore = observedNoDataRecovery('SFB1201', SFB1201, '20120501', '20120518')!;
    expect(sfbBefore).toContain('outside the requested dates');

    const sfbInside = observedNoDataRecovery('SFB1201', SFB1201, '20120815', '20120815')!;
    expect(sfbInside).toContain('2012-05-19 through 2012-09-11');
    expect(sfbInside).toContain('overlap');
    expect(sfbInside).not.toContain('outside the requested dates');

    const pugOutside = observedNoDataRecovery('PUG1701', PUG1701, '20261226', '20261226')!;
    expect(pugOutside).toContain('2017-04-20 through 2017-09-07');
    expect(pugOutside).toContain('outside the requested dates');
    expect(pugOutside).not.toContain('2017-05-27');

    const pugOverlap = observedNoDataRecovery('PUG1701', PUG1701, '20170905', '20170910')!;
    expect(pugOverlap).toContain('2017-04-20 through 2017-09-07');
    expect(pugOverlap).toContain('overlap');
  });

  it('names since deployed for active single-deployment meters, distinguishing pre-deployment vs on/after start', () => {
    const activeSingle = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'mi0101',
            deployed: '2024-03-01 12:00:00',
            retrieved: '',
            deployments: {
              deployments: [{ deployed: '2024-03-01 12:00:00', retrieved: '' }],
            },
          },
        ],
      }),
      'mi0101',
    )!;

    const preStart = observedNoDataRecovery('mi0101', activeSingle, '20240201', '20240228')!;
    expect(preStart).toContain('since 2024-03-01');
    expect(preStart).toContain('after the requested dates');

    const onStart = observedNoDataRecovery('mi0101', activeSingle, '20240301', '20240302')!;
    expect(onStart).toContain('since 2024-03-01');
    expect(onStart).toContain('on or after its start');
    expect(onStart).not.toContain('after the requested dates');
  });

  it('handles multi-deployment active (cb0102) and retired meters across before, gap, inside, and after windows', () => {
    const before = observedNoDataRecovery('cb0102', CB0102, '20040501', '20040513')!;
    expect(before).toContain('2004-05-14 to present');
    expect(before).toContain('latest deployment since 2025-01-27');
    expect(before).toContain('after the requested dates');

    const gap = observedNoDataRecovery('cb0102', CB0102, '20230415', '20230415')!;
    expect(gap).toContain('2004-05-14 to present');
    expect(gap).toContain('2025-01-27');
    expect(gap).toContain('inter-deployment gap');

    const olderSpan = observedNoDataRecovery('cb0102', CB0102, '20240101', '20240101')!;
    expect(olderSpan).toContain('2004-05-14 to present');
    expect(olderSpan).toContain('2025-01-27');
    expect(olderSpan).toContain('overlap a recorded deployment');

    const latestSpan = observedNoDataRecovery('cb0102', CB0102, '20261226', '20261226')!;
    expect(latestSpan).toContain('2004-05-14 to present');
    expect(latestSpan).toContain('overlap a recorded deployment');

    const retiredMulti = parseCurrentMeterMetadata(
      JSON.stringify({
        stations: [
          {
            id: 'MULTI1',
            deployed: '2016-01-01 00:00:00',
            retrieved: '2016-06-01 00:00:00',
            deployments: {
              deployments: [
                { deployed: '2016-01-01 00:00:00', retrieved: '2016-06-01 00:00:00' },
                { deployed: '2015-01-01 00:00:00', retrieved: '2015-06-01 00:00:00' },
              ],
            },
          },
        ],
      }),
      'MULTI1',
    )!;
    expect(observedNoDataRecovery('MULTI1', retiredMulti, '20140101', '20140105')).toContain(
      '2015-01-01 through 2016-06-01',
    );
    expect(observedNoDataRecovery('MULTI1', retiredMulti, '20150901', '20150905')).toContain(
      'inter-deployment gap',
    );
    expect(observedNoDataRecovery('MULTI1', retiredMulti, '20150301', '20150305')).toContain(
      'overlap a recorded deployment',
    );
    expect(observedNoDataRecovery('MULTI1', retiredMulti, '20170101', '20170105')).toContain(
      'before the requested dates',
    );
  });
});

describe('parseObservedCurrentRows', () => {
  it('parses live cb0102 and PUG1701 captures oldest first and extracts answered bin', () => {
    const cbRaw = JSON.parse(loadFixtureText('currents-cb0102-bin4-english-gmt.json')) as {
      data: CoopsObservedCurrentRow[];
    };
    const cb = parseObservedCurrentRows(cbRaw.data);
    expect(cb.bin).toBe(4);
    expect(cb.observations).toHaveLength(239);
    expect(cb.observations[0]).toEqual({ time: '2026-12-26 00:02', speed: 0.125, direction: 284 });
    expect(cb.observations.at(-1)).toEqual({
      time: '2026-12-26 23:56',
      speed: 0.58,
      direction: 84,
    });

    const pugRaw = JSON.parse(loadFixtureText('currents-PUG1701-bin33-20170501.json')) as {
      data: CoopsObservedCurrentRow[];
    };
    const pug = parseObservedCurrentRows(pugRaw.data);
    expect(pug.bin).toBe(33);
    expect(pug.observations).toHaveLength(240);
    expect(pug.observations[0]).toEqual({ time: '2017-05-01 00:00', speed: 5.585, direction: 113 });
  });

  it('drops non-finite and missing slots while preserving zero speed and zero direction', () => {
    const parsed = parseObservedCurrentRows([
      { t: '2026-12-26 00:00', s: '', d: '90', b: '4' },
      { t: '2026-12-26 00:06', s: 'NaN', d: '90', b: '4' },
      { t: '2026-12-26 00:12', s: '0', d: '0', b: '4' },
      { t: '2026-12-26 00:18', s: '1.2', d: 'Infinity', b: '4' },
      { t: '', s: '1.2', d: '90', b: '4' },
      { s: '1.2', d: '90', b: '4' },
    ]);
    expect(parsed.bin).toBe(4);
    expect(parsed.observations).toEqual([{ time: '2026-12-26 00:12', speed: 0, direction: 0 }]);
  });
});
