/**
 * @fileoverview CO-OPS mdapi station records as `stations/{id}.json?expand=floodlevels,datums,disclaimers&units=metric`
 * returns them, trimmed to the fields around flood levels, datums, epoch, and disclaimers. Values
 * are copied from live responses; each record keeps CO-OPS's nulls and non-height datums entries.
 * @module tests/support/coops-station-records
 */

type DatumEntry = { name: string; description: string; value: number | null };
type DisclaimerEntry = { name: string; text: string };

function stationResponse(record: {
  datums: DatumEntry[];
  disclaimers?: DisclaimerEntry[];
  epoch?: string | null;
  floodlevels: Record<string, number | null> | null;
  greatlakes: boolean;
  id: string;
  name: string;
  observedst?: boolean;
}): object {
  const self = `https://api.tidesandcurrents.noaa.gov/mdapi/prod/webapi/stations/${record.id}`;
  return {
    count: 1,
    units: null,
    stations: [
      {
        tidal: !record.greatlakes,
        greatlakes: record.greatlakes,
        ...(record.observedst !== undefined ? { observedst: record.observedst } : {}),
        floodlevels: record.floodlevels && {
          ...record.floodlevels,
          self: `${self}/floodlevels.json`,
        },
        datums: {
          epoch: record.epoch ?? null,
          units: 'meters',
          datums: record.datums,
          self: `${self}/datums.json`,
        },
        disclaimers: {
          disclaimers: record.disclaimers ?? [],
          self: `${self}/disclaimers.json`,
        },
        id: record.id,
        name: record.name,
        self: `${self}.json`,
      },
    ],
    self: null,
  };
}

const TIDAL_EXTRAS: DatumEntry[] = [
  { name: 'GT', description: 'Great Diurnal Range', value: 1.757 },
  { name: 'MN', description: 'Mean Range of Tide', value: 1.591 },
  { name: 'DHQ', description: 'Mean Diurnal High Water Inequality', value: 0.109 },
  { name: 'DLQ', description: 'Mean Diurnal Low Water Inequality', value: 0.057 },
  { name: 'HWI', description: 'Greenwich High Water Interval (in hours)', value: 0.406 },
  { name: 'LWI', description: 'Greenwich Low Water Interval (in hours)', value: 6.628 },
];

/** Charleston: NWS levels and NOS levels, no action stage, every tidal plane plus NAVD88. */
export const CHARLESTON_8665530 = stationResponse({
  id: '8665530',
  name: 'Charleston',
  greatlakes: false,
  epoch: '1983-2001',
  floodlevels: {
    nos_minor: 3.17,
    nos_moderate: 3.453,
    nos_major: 3.84,
    nws_minor: 2.977,
    nws_moderate: 3.129,
    nws_major: 3.282,
    action: null,
  },
  datums: [
    { name: 'STND', description: 'Station Datum', value: 0 },
    { name: 'MHHW', description: 'Mean Higher-High Water', value: 2.6 },
    { name: 'MHW', description: 'Mean High Water', value: 2.491 },
    { name: 'DTL', description: 'Mean Diurnal Tide Level', value: 1.721 },
    { name: 'MTL', description: 'Mean Tide Level', value: 1.695 },
    { name: 'MSL', description: 'Mean Sea Level', value: 1.733 },
    { name: 'MLW', description: 'Mean Low Water', value: 0.9 },
    { name: 'MLLW', description: 'Mean Lower-Low Water', value: 0.843 },
    ...TIDAL_EXTRAS,
    { name: 'NAVD88', description: 'North American Vertical Datum of 1988', value: 1.8 },
  ],
});

/** Duluth: a Great Lakes station — NWS levels and action only, and a datums list of GL_LWD alone. */
export const DULUTH_9099064 = stationResponse({
  id: '9099064',
  name: 'Duluth',
  greatlakes: true,
  floodlevels: {
    nos_minor: null,
    nos_moderate: null,
    nos_major: null,
    nws_minor: 183.779,
    nws_moderate: 183.962,
    nws_major: 184.084,
    action: 183.627,
  },
  datums: [{ name: 'GL_LWD', description: 'Great Lakes Lower Water Datum', value: 183.2 }],
});

/** Long Beach Fire Boat Pier: an active gauge for which CO-OPS publishes no flood levels. */
export const LONG_BEACH_9410678 = stationResponse({
  id: '9410678',
  name: 'Long Beach Fire Boat Pier',
  greatlakes: false,
  floodlevels: null,
  datums: [
    { name: 'STND', description: 'Station Datum', value: 0 },
    { name: 'MHHW', description: 'Mean Higher-High Water', value: 7.972 },
    { name: 'MLLW', description: 'Mean Lower-Low Water', value: 6.296 },
    { name: 'NAVD88', description: 'North American Vertical Datum of 1988', value: 6.411 },
  ],
});

/** St Helens: a Columbia River station whose NAVD88 sits below its station datum. */
export const ST_HELENS_9439201 = stationResponse({
  id: '9439201',
  name: 'St Helens',
  greatlakes: false,
  epoch: '1983-2001',
  observedst: true,
  disclaimers: [
    {
      name: 'columbiariver',
      text: '<a href="https://tidesandcurrents.noaa.gov/crd.html">Columbia River Datum (CRD)</a> is the adopted fixed low water reference plane for this area. CRD is a U.S. Army Corps of Engineers non-tidal datum defined at distinct river miles relative to NAVD88, and is used as chart datum above river mile 23 on the Columbia River. Datums are computed using observations from the low river stages of the year, generally August through October due to the masking of the tidal signal from strong seasonal river runoff during other portions of the year. Depending on river flow, water levels can be significantly higher than Columbia River Datum. As of 2014, the U.S. Army Corps of Engineers provided updated offsets for CRD that have been applied to this station. Station Datum (STND) is no longer set equal to CRD.',
    },
  ],
  floodlevels: {
    nos_minor: null,
    nos_moderate: null,
    nos_major: null,
    nws_minor: 4.72,
    nws_moderate: 5.482,
    nws_major: 6.396,
    action: null,
  },
  datums: [
    { name: 'STND', description: 'Station Datum', value: 0 },
    { name: 'MLLW', description: 'Mean Lower-Low Water', value: 0.548 },
    { name: 'NAVD88', description: 'North American Vertical Datum of 1988', value: -1.297 },
    { name: 'CRD_OFFSET', description: 'Columbia River Datum offset', value: 0.006 },
  ],
});

/** Longview: a Columbia River station with no NAVD88 tie in its datums list. */
export const LONGVIEW_9440422 = stationResponse({
  id: '9440422',
  name: 'Longview',
  greatlakes: false,
  floodlevels: {
    nos_minor: null,
    nos_moderate: null,
    nos_major: null,
    nws_minor: 4.201,
    nws_moderate: 4.658,
    nws_major: 5.573,
    action: null,
  },
  datums: [
    { name: 'STND', description: 'Station Datum', value: 0 },
    { name: 'MLLW', description: 'Mean Lower-Low Water', value: 0.711 },
    { name: 'CRD_OFFSET', description: 'Columbia River Datum offset', value: 0.082 },
  ],
});

/** Seattle: the station the healthy fake answers for. */
export const SEATTLE_9447130 = stationResponse({
  id: '9447130',
  name: 'Seattle',
  greatlakes: false,
  epoch: '1983-2001',
  observedst: true,
  floodlevels: {
    nos_minor: 6.521,
    nos_moderate: 6.786,
    nos_major: 7.191,
    nws_minor: 6.522,
    nws_moderate: 6.796,
    nws_major: 6.918,
    action: null,
  },
  datums: [
    { name: 'STND', description: 'Station Datum', value: 0 },
    { name: 'MHHW', description: 'Mean Higher-High Water', value: 5.882 },
    { name: 'MLLW', description: 'Mean Lower-Low Water', value: 2.419 },
    { name: 'NAVD88', description: 'North American Vertical Datum of 1988', value: 3.134 },
  ],
});
