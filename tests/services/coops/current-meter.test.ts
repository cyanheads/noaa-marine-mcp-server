/**
 * @fileoverview Unit tests for CO-OPS current-meter metadata parsing, deployment-window depth
 * resolution, station-name sanitization, and observed current row parsing.
 * @module tests/services/coops/current-meter.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  cleanStationName,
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
    expect(resolveCurrentMeterDepth(meta!, 4, '20250126', '20250128', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, 999, '20261226', '20261226', 'english')).toBeNull();
    expect(resolveCurrentMeterDepth(meta!, null, '20261226', '20261226', 'english')).toBeNull();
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
