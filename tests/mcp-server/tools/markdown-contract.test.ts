/**
 * @fileoverview Regression coverage for literal upstream text in tool renderers.
 * @module tests/mcp-server/tools/markdown-contract.test
 */
import { describe, expect, it } from 'vitest';
import { noaaMarineFindStations } from '@/mcp-server/tools/definitions/noaa-marine-find-stations.tool.js';
import { noaaMarineGetConditions } from '@/mcp-server/tools/definitions/noaa-marine-get-conditions.tool.js';
import { noaaMarineGetCurrentProfile } from '@/mcp-server/tools/definitions/noaa-marine-get-current-profile.tool.js';
import { noaaMarineGetCurrents } from '@/mcp-server/tools/definitions/noaa-marine-get-currents.tool.js';
import { noaaMarineGetFloodDays } from '@/mcp-server/tools/definitions/noaa-marine-get-flood-days.tool.js';
import { noaaMarineGetMonthlyMeans } from '@/mcp-server/tools/definitions/noaa-marine-get-monthly-means.tool.js';
import { noaaMarineGetOceanObservations } from '@/mcp-server/tools/definitions/noaa-marine-get-ocean-observations.tool.js';
import { noaaMarineGetTidePredictions } from '@/mcp-server/tools/definitions/noaa-marine-get-tide-predictions.tool.js';
import { noaaMarineGetWaterLevel } from '@/mcp-server/tools/definitions/noaa-marine-get-water-level.tool.js';

const name = 'Buoy *West* [dock] <b>';
const identity = { station_id: '44033', station_name: name, units: 'metric', datum: 'MLLW' };
const observations = {
  ...identity,
  latitude: 44,
  longitude: -68,
  observed_at: '2026-10-24T00:00:00Z',
  observation_age_minutes: 0,
  source: 'ndbc',
};

describe('literal station names in Markdown', () => {
  const cases = [
    [
      'stations',
      () =>
        noaaMarineFindStations.format!({
          total_found: 1,
          stations: [
            {
              station_id: '44033',
              name,
              source: 'ndbc',
              latitude: 44,
              longitude: -68,
              capabilities: [],
            },
          ],
        }),
    ],
    ['tides', () => noaaMarineGetTidePredictions.format!({ ...identity, predictions: [] })],
    [
      'water levels',
      () =>
        noaaMarineGetWaterLevel.format!({
          ...identity,
          interval: '6min',
          observed_extremes: {
            max: { time: '2026-10-24 00:00', value: 1 },
            min: { time: '2026-10-24 00:00', value: 1 },
          },
          observations: [],
          predictions: [],
        }),
    ],
    [
      'monthly means',
      () =>
        noaaMarineGetMonthlyMeans.format!({
          ...identity,
          begin_date: '20260101',
          end_date: '20260131',
          months: [],
        }),
    ],
    [
      'flood days',
      () =>
        noaaMarineGetFloodDays.format!({
          station_id: identity.station_id,
          station_name: identity.station_name,
          begin_year: 2022,
          end_year: 2022,
          years: [],
        }),
    ],
    [
      'currents',
      () => noaaMarineGetCurrents.format!({ ...identity, bin: null, depth: null, events: [] }),
    ],
    [
      'observed currents',
      () =>
        noaaMarineGetCurrents.format!({
          ...identity,
          bin: 4,
          depth: 6.52,
          observations: [{ time: '2026-12-26 00:02', speed: 6.4, direction: 284 }],
        }),
    ],
    [
      'conditions',
      () =>
        noaaMarineGetConditions.format!({
          ...observations,
          wind_direction_deg: null,
          wind_speed_ms: null,
          gust_speed_ms: null,
          wave_height_m: null,
          dominant_period_sec: null,
          average_period_sec: null,
          mean_wave_direction_deg: null,
          waves_observed_at: null,
          pressure_hpa: null,
          air_temp_c: null,
          water_temp_c: null,
          dew_point_c: null,
          visibility_nmi: null,
          tide_ft: null,
        }),
    ],
    [
      'current profile',
      () => noaaMarineGetCurrentProfile.format!({ ...observations, bin_count: 0, bins: [] }),
    ],
    [
      'ocean observations',
      () =>
        noaaMarineGetOceanObservations.format!({ ...observations, reading_count: 0, readings: [] }),
    ],
  ] as const;
  it.each(cases)('%s escapes upstream Markdown syntax', (_, render) => {
    const text = render()
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');
    expect(text).toContain('Buoy \\*West\\* \\[dock\\] \\<b>');
    expect(text).toContain('44033');
  });
});

describe('literal enrichment text in Markdown', () => {
  it('escapes caller queries in the applied-search trailer', () => {
    const query = '*west* [dock] <b>';
    const applied = { source: 'ndbc', catalogs_read: ['ndbc'], query };
    const rendered = noaaMarineFindStations.enrichmentTrailer!.applied_search!.render!(applied);
    expect(rendered).toContain('query="\\*west\\* \\[dock\\] \\<b>"');
    expect(applied.query).toBe('*west* [dock] <b>');
  });

  it.each([
    ['station search', noaaMarineFindStations.enrichmentTrailer!.notice!.render!],
    ['current statement', noaaMarineGetCurrents.enrichmentTrailer!.notice!.render!],
  ] as const)('%s preserves the notice blockquote and escapes data once', (_, render) => {
    expect(render('NOAA says *weak* [flow] <b>')).toBe('> NOAA says \\*weak\\* \\[flow\\] \\<b>');
  });
});

describe('station disclaimers, datum_epoch, and highest_water_levels Markdown escaping', () => {
  const upstreamText = 'Caution *nav* [see] <b>';

  it('escapes station_disclaimers, datum_epoch, and highest_water_levels in water_level format()', () => {
    const text = noaaMarineGetWaterLevel.format!({
      ...identity,
      interval: '6min',
      datum_epoch: '1983-*2001*',
      observed_extremes: {
        max: { time: '2026-10-24 00:00', value: 1 },
        min: { time: '2026-10-24 00:00', value: 1 },
      },
      observations: [],
      predictions: [],
      station_disclaimers: [upstreamText],
      highest_water_levels: [
        {
          date: '1965-09-09',
          time: '00:00',
          value: 1.874,
          event: 'Storm *Alpha* [x]',
          source: 'Source <b>[raw]</b>',
        },
      ],
    })
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    expect(text).toContain('**Datum epoch:** 1983-\\*2001\\*');
    expect(text).toContain('- Caution \\*nav\\* \\[see\\] \\<b>');
    expect(text).toContain('Storm \\*Alpha\\* \\[x\\]');
    expect(text).toContain('Source \\<b>\\[raw\\]\\</b>');
  });

  it('escapes station_disclaimers and datum_epoch in monthly_means format()', () => {
    const text = noaaMarineGetMonthlyMeans.format!({
      ...identity,
      begin_date: '20260101',
      end_date: '20260131',
      datum_epoch: '2012-*2016*',
      months: [],
      station_disclaimers: [upstreamText],
    })
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    expect(text).toContain('**Datum epoch:** 2012-\\*2016\\*');
    expect(text).toContain('- Caution \\*nav\\* \\[see\\] \\<b>');
  });

  it('escapes outlook text and renders projection source via markdownLink in flood_days format()', () => {
    const text = noaaMarineGetFloodDays.format!({
      station_id: '9447130',
      station_name: name,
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
        issued_date: '2026-*06*-24',
        method: 'Linear *ENSO* [ref] <b>',
      },
      projections: [
        {
          severity: 'minor',
          decade: 2020,
          low: 3,
          int_low: 3,
          intermediate: 3,
          int_high: 3,
          high: 3,
          source: 'https://example.com/report?x=<1>&y=2',
        },
        {
          severity: 'moderate',
          decade: 2030,
          low: 0,
          int_low: 0,
          intermediate: 1,
          int_high: 2,
          high: 3,
          source: 'javascript:alert(1)',
        },
      ],
    })
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    expect(text).toContain('Buoy \\*West\\* \\[dock\\] \\<b>');
    expect(text).toContain('issued 2026-\\*06\\*-24; method: Linear \\*ENSO\\* \\[ref\\] \\<b>');
    // Valid web URL renders as a CommonMark <...> link destination preserving exact URL
    expect(text).toContain('[source](<https://example.com/report?x=\\<1\\>&y=2>)');
    // Non-web scheme renders as literal escaped text, never a live link
    expect(text).toContain('source (javascript:alert(1))');
    expect(text).not.toContain('](javascript:');
  });
});
