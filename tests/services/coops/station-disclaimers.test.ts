/**
 * @fileoverview Unit and linear-time scaling tests for CO-OPS station disclaimer normalization
 * and tidal datum epoch filtering.
 * @module tests/services/coops/station-disclaimers.test
 */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  extractDatumEpoch,
  normalizeDisclaimerHtml,
  normalizeStationDisclaimers,
  TIDAL_DATUMS,
} from '@/services/coops/station-disclaimers.js';

function loadStationFixture(name: string): {
  stations: {
    datums?: { epoch?: string | null };
    disclaimers?: { disclaimers?: { name?: string | null; text?: string | null }[] };
  }[];
} {
  return JSON.parse(
    readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
  ) as {
    stations: {
      datums?: { epoch?: string | null };
      disclaimers?: { disclaimers?: { name?: string | null; text?: string | null }[] };
    }[];
  };
}

describe('TIDAL_DATUMS and extractDatumEpoch', () => {
  it('contains exactly the six tidal datums accepted by water-level and monthly-means tools', () => {
    expect([...TIDAL_DATUMS].sort()).toEqual(['MHHW', 'MHW', 'MLLW', 'MLW', 'MSL', 'MTL']);
  });

  it.each(['MLLW', 'MLW', 'MSL', 'MTL', 'MHW', 'MHHW'])(
    'returns trimmed epoch for tidal datum %s',
    (datum) => {
      expect(extractDatumEpoch(' 1983-2001 ', datum)).toBe('1983-2001');
      expect(extractDatumEpoch('2012-2016', datum)).toBe('2012-2016');
    },
  );

  it.each(['NAVD', 'STND', 'IGLD', 'LWD', 'CRD', 'DTL'])(
    'omits datum epoch for non-tidal or unaccepted datum %s even when station metadata has one',
    (datum) => {
      expect(extractDatumEpoch('1983-2001', datum)).toBeUndefined();
    },
  );

  it.each([null, undefined, '', '   ', '\t\n'])(
    'omits datum epoch when metadata value is %j',
    (epoch) => {
      expect(extractDatumEpoch(epoch, 'MLLW')).toBeUndefined();
    },
  );
});

describe('normalizeDisclaimerHtml and normalizeStationDisclaimers', () => {
  it('normalizes live CO-OPS station captures faithfully', () => {
    const niagara = loadStationFixture('mdapi-station-9063007.json').stations[0]!;
    expect(normalizeStationDisclaimers(niagara.disclaimers?.disclaimers)).toEqual([
      'Water Level data from this station not to be used for navigation. For more information please contact CO-OPS User Services (mailto:tide.predictions@noaa.gov).',
    ]);
    expect(extractDatumEpoch(niagara.datums?.epoch, 'IGLD')).toBeUndefined();

    const stHelens = loadStationFixture('mdapi-station-9439201.json').stations[0]!;
    const crdDisclaimers = normalizeStationDisclaimers(stHelens.disclaimers?.disclaimers);
    expect(crdDisclaimers).toHaveLength(1);
    expect(crdDisclaimers[0]).toContain(
      'Columbia River Datum (CRD) (https://tidesandcurrents.noaa.gov/crd.html) is the adopted fixed low water reference plane for this area.',
    );
    expect(extractDatumEpoch(stHelens.datums?.epoch, 'MLLW')).toBe('1983-2001');
    expect(extractDatumEpoch(stHelens.datums?.epoch, 'CRD')).toBeUndefined();

    const aransas = loadStationFixture('mdapi-station-8775241.json').stations[0]!;
    expect(normalizeStationDisclaimers(aransas.disclaimers?.disclaimers)).toEqual([
      'These data and associated tidal datums are derived from the Texas Coastal Ocean Observation Network (TCOON), a state-wide coastal observing system. Leveling information used to verify vertical positioning for navigational purposes may not meet NOS standards. Subsequent review of these data based upon field inspections may result in revisions. Data users are cautioned before using these data for critical decisions such as those that concern physical or public safety.',
    ]);

    const seattle = loadStationFixture('mdapi-station-9447130.json').stations[0]!;
    expect(normalizeStationDisclaimers(seattle.disclaimers?.disclaimers)).toEqual([]);
    expect(extractDatumEpoch(seattle.datums?.epoch, 'MLLW')).toBe('1983-2001');

    const grandIsle = loadStationFixture('mdapi-station-8761724.json').stations[0]!;
    expect(normalizeStationDisclaimers(grandIsle.disclaimers?.disclaimers)).toEqual([]);
    expect(extractDatumEpoch(grandIsle.datums?.epoch, 'MLLW')).toBe('2012-2016');
  });

  it('resolves relative anchor hrefs against tidesandcurrents.noaa.gov, keeps mailto verbatim, and avoids URL (URL)', () => {
    expect(normalizeDisclaimerHtml('See <a href="/crd.html">CRD</a>.')).toBe(
      'See CRD (https://tidesandcurrents.noaa.gov/crd.html).',
    );
    expect(normalizeDisclaimerHtml('See <a href="datum-updates/ntde/">NTDE</a>.')).toBe(
      'See NTDE (https://tidesandcurrents.noaa.gov/datum-updates/ntde/).',
    );
    expect(
      normalizeDisclaimerHtml(
        'Link <a href="https://tidesandcurrents.noaa.gov/crd.html">https://tidesandcurrents.noaa.gov/crd.html</a>.',
      ),
    ).toBe('Link https://tidesandcurrents.noaa.gov/crd.html.');
    expect(
      normalizeDisclaimerHtml(
        'Link <a href="/crd.html">https://tidesandcurrents.noaa.gov/crd.html</a>.',
      ),
    ).toBe('Link https://tidesandcurrents.noaa.gov/crd.html.');
    expect(normalizeDisclaimerHtml('Link <a href="/crd.html">/crd.html</a>.')).toBe(
      'Link https://tidesandcurrents.noaa.gov/crd.html.',
    );
    expect(
      normalizeDisclaimerHtml(
        'Email <a href="mailto:tide.predictions@noaa.gov">mailto:tide.predictions@noaa.gov</a>.',
      ),
    ).toBe('Email mailto:tide.predictions@noaa.gov.');
    expect(
      normalizeDisclaimerHtml(
        'Query <a href="https://tidesandcurrents.noaa.gov/page?a=1&amp;b=2">Info</a>.',
      ),
    ).toBe('Query Info (https://tidesandcurrents.noaa.gov/page?a=1&b=2).');
    expect(
      normalizeDisclaimerHtml("Single <a class='x' href='/faq.html'><b>FAQ</b></a> here."),
    ).toBe('Single FAQ (https://tidesandcurrents.noaa.gov/faq.html) here.');
    expect(normalizeDisclaimerHtml('Empty <a href="/crd.html"></a> link.')).toBe(
      'Empty https://tidesandcurrents.noaa.gov/crd.html link.',
    );
    expect(normalizeDisclaimerHtml('Drop <a href="javascript:alert(1)">label</a>.')).toBe(
      'Drop label.',
    );
    expect(normalizeDisclaimerHtml('No href <a>plain</a> and <a href="/x">open')).toBe(
      'No href plain and open (https://tidesandcurrents.noaa.gov/x)',
    );
  });

  it('converts break/block tags to spaces, strips inline tags, and preserves non-tag angle brackets', () => {
    expect(normalizeDisclaimerHtml('<p>Line 1</p><p>Line 2<br/>Line 3<br>Line 4</p>')).toBe(
      'Line 1 Line 2 Line 3 Line 4',
    );
    expect(normalizeDisclaimerHtml('<b>non</b>-tidal <em>datum</em> <!-- hidden --> text')).toBe(
      'non-tidal datum text',
    );
    expect(normalizeDisclaimerHtml('Depth < 5 m and contact <tide.predictions@noaa.gov>')).toBe(
      'Depth < 5 m and contact <tide.predictions@noaa.gov>',
    );
  });

  it('decodes named and numeric entities in a single pass without double-unescaping or prototype lookups', () => {
    expect(
      normalizeDisclaimerHtml(
        'A &amp; B &lt;3&gt; &quot;quoted&quot; &#39;ok&#x27; 2012&ndash;2016&nbsp;&nbsp;end',
      ),
    ).toBe('A & B <3> "quoted" \'ok\' 2012\u20132016 end');
    expect(normalizeDisclaimerHtml('&amp;lt;b&amp;gt; and &lt;script&gt;')).toBe(
      '&lt;b&gt; and <script>',
    );
    expect(normalizeDisclaimerHtml('&constructor; &toString; &__proto__; &#0; &#xD800;')).toBe(
      '&constructor; &toString; &__proto__; &#0; &#xD800;',
    );
  });

  it('drops empty entries and deduplicates while preserving first-seen order', () => {
    expect(
      normalizeStationDisclaimers([
        { text: null },
        { text: '   <br>  ' },
        { text: 'First  notice.' },
        { text: 'First notice.' },
        { text: 'Second\r\n\tnotice.' },
      ]),
    ).toEqual(['First notice.', 'Second notice.']);
    expect(normalizeStationDisclaimers(null)).toEqual([]);
    expect(normalizeStationDisclaimers(undefined)).toEqual([]);
  });

  it('maintains linear thread CPU scaling up to 320,000 characters across structural edge shapes', () => {
    const shapes: readonly (readonly [string, (n: number) => string])[] = [
      [
        'unclosed anchor attribute prefix',
        (n) => `${'<a href="'.repeat(Math.ceil(n / 9)).slice(0, n)}>`,
      ],
      [
        'repeated anchor open/close pairs',
        (n) =>
          `${'<a href="/crd.html">'.repeat(Math.ceil(n / 24))}x${'</a>'.repeat(Math.ceil(n / 24))}`.slice(
            0,
            n,
          ),
      ],
      [
        'dense entity references',
        (n) => '&amp;&lt;&#39;&#x27;&unknown;'.repeat(Math.ceil(n / 29)).slice(0, n),
      ],
      ['long single line ending in newline', (n) => `${'a'.repeat(n - 1)}\n`],
      ['repeated CRLF lines', (n) => 'a\r\n'.repeat(Math.ceil(n / 3)).slice(0, n)],
    ];

    const measureCpuUs = (input: string, reps: number, trials: number): number => {
      // Warm up JIT once before sampling.
      normalizeDisclaimerHtml(input);
      let best = Number.POSITIVE_INFINITY;
      for (let t = 0; t < trials; t += 1) {
        const before = process.threadCpuUsage();
        for (let r = 0; r < reps; r += 1) {
          normalizeDisclaimerHtml(input);
        }
        const delta = process.threadCpuUsage(before);
        const total = delta.user + delta.system;
        if (total < best) best = total;
      }
      return best;
    };

    const baseSize = 5_000;
    const reps = 4;
    const trials = 5;
    const maxPerCallUs = 500_000; // 500 ms thread CPU ceiling per call at 320k

    for (const [_name, build] of shapes) {
      const baseInput = build(baseSize);
      let finalRatio = 0;
      for (let size = baseSize * 2; size <= baseSize * 64; size *= 2) {
        const sizedInput = build(size);
        const baseUs = measureCpuUs(baseInput, reps, trials);
        const sizedUs = measureCpuUs(sizedInput, reps, trials);
        expect(sizedUs / reps).toBeLessThan(maxPerCallUs);
        if (size === baseSize * 64) {
          finalRatio = sizedUs / Math.max(baseUs, 100);
        }
      }
      expect(finalRatio).toBeLessThan(256);
    }
  }, 0);
});
