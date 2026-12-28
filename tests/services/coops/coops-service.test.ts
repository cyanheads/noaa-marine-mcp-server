/**
 * @fileoverview Tests for the CO-OPS service's upstream boundary — the message
 * classifier that turns CO-OPS wording into a typed reason, and the current-prediction
 * fetch's handling of the shapes CO-OPS actually returns.
 * @module tests/services/coops/coops-service.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createFetchMock, createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  datumRetryHint,
  getCoopsService,
  initCoopsService,
} from '@/services/coops/coops-service.js';
import {
  type CoopsEndpoint,
  callsTo,
  coopsEndpoint,
  installCoopsFake,
} from '../../support/coops-http.js';
import {
  healthyTrends,
  TRENDS_ENGLISH,
  TRENDS_SINGLE,
  trendList,
  trendRow,
} from '../../support/sea-level-trends.js';

/** A live `MAX_SLACK` envelope: `Velocity_Major` and the mean bearings are JSON numbers, `Bin` and `Depth` strings. */
const MAX_SLACK_BODY = {
  current_predictions: {
    units: 'feet, knots',
    cp: [
      {
        Type: 'slack',
        meanFloodDir: 234,
        Bin: '15',
        meanEbbDir: 341,
        Time: '2026-09-18 02:47',
        Depth: '16',
        Velocity_Major: 0,
      },
      {
        Type: 'flood',
        meanFloodDir: 234,
        Bin: '15',
        meanEbbDir: 341,
        Time: '2026-09-18 07:12',
        Depth: '16',
        Velocity_Major: 0.89,
      },
    ],
  },
};

/** CO-OPS answers a weak-and-variable station with a string where the event array belongs. */
const WEAK_AND_VARIABLE_BODY = {
  current_predictions: { units: 'feet, knots', cp: 'Currents are weak and variable' },
};

function setup(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  initCoopsService(null as any, null as any, { applicationId: 'test' });
}

/** Installs one datagetter response and returns the harness so the request can be inspected. */
function mockDatagetter(respond: Response | (() => Response)) {
  return createFetchMock([
    {
      match: (request) => request.url.includes('/api/prod/datagetter'),
      respond: typeof respond === 'function' ? () => respond() : respond,
    },
  ]);
}

const CURRENT_PARAMS = {
  station: 'PUG1515',
  begin_date: '20260918',
  end_date: '20260918',
  time_zone: 'lst_ldt',
  units: 'english',
  interval: 'MAX_SLACK',
};

describe('CoopsService.fetchTidePredictions', () => {
  it.each([
    ['hilo', 'hilo'],
    ['6min', '6'],
    ['hourly', 'h'],
  ] as const)('sends %s to the predictions endpoint as %s', async (interval, expected) => {
    setup();
    const http = mockDatagetter(Response.json({ predictions: [] }));
    http.install();
    onTestFinished(() => http.restore());
    await getCoopsService().fetchTidePredictions(
      {
        station: '9447130',
        begin_date: '20261216',
        end_date: '20261216',
        datum: 'MLLW',
        time_zone: 'lst_ldt',
        units: 'english',
        interval,
      },
      createMockContext(),
    );
    const [request] = callsTo(http, 'data');
    expect(request?.searchParams.get('product')).toBe('predictions');
    expect(request?.searchParams.get('interval')).toBe(expected);
  });
});

describe('CoopsService.fetchCurrentPredictions', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('returns MAX_SLACK rows with the JSON types CO-OPS sends', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(Response.json(MAX_SLACK_BODY));
    http.install();
    try {
      const result = await getCoopsService().fetchCurrentPredictions(CURRENT_PARAMS, ctx);
      expect(result.events).toHaveLength(2);
      expect(result.events?.[1]).toMatchObject({
        Type: 'flood',
        Velocity_Major: 0.89,
        meanFloodDir: 234,
        meanEbbDir: 341,
        Bin: '15',
        Depth: '16',
      });
      expect(result.statement).toBeUndefined();
    } finally {
      http.restore();
    }
  });

  it('forwards an explicit bin as the CO-OPS bin parameter, and omits it otherwise', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(() => Response.json(MAX_SLACK_BODY));
    http.install();
    try {
      await getCoopsService().fetchCurrentPredictions({ ...CURRENT_PARAMS, bin: 10 }, ctx);
      await getCoopsService().fetchCurrentPredictions(CURRENT_PARAMS, ctx);

      const [withBin, withoutBin] = http.calls;
      expect(new URL(withBin!.request.url).searchParams.get('bin')).toBe('10');
      expect(new URL(withoutBin!.request.url).searchParams.has('bin')).toBe(false);
    } finally {
      http.restore();
    }
  });

  it('surfaces a string cp as a CO-OPS statement instead of coercing it to an empty array', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(Response.json(WEAK_AND_VARIABLE_BODY));
    http.install();
    try {
      const result = await getCoopsService().fetchCurrentPredictions(CURRENT_PARAMS, ctx);
      expect(result.statement).toBe('Currents are weak and variable');
      expect(result.events).toEqual([]);
    } finally {
      http.restore();
    }
  });

  it('surfaces the same statement on the 6-minute interval', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(Response.json(WEAK_AND_VARIABLE_BODY));
    http.install();
    try {
      const result = await getCoopsService().fetchCurrentPredictions(
        { ...CURRENT_PARAMS, interval: '6min' },
        ctx,
      );
      expect(result.statement).toBe('Currents are weak and variable');
      expect(result.predictions).toEqual([]);
    } finally {
      http.restore();
    }
  });

  it('classifies a coverage statement in a 200 body as predictions_unavailable, not a station error', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      Response.json({
        error: { message: 'Currents predictions are not available from the requested station.' },
      }),
    );
    http.install();
    try {
      const err = await getCoopsService()
        .fetchCurrentPredictions({ ...CURRENT_PARAMS, station: 'PCT1676' }, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'predictions_unavailable' });
    } finally {
      http.restore();
    }
  });

  it('classifies an HTTP 400 bin rejection as bin_unavailable and carries the bins CO-OPS named', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      new Response('{"error": {"message":"Available bin number of PUG1515: 15, 10, 1, "}}', {
        status: 400,
      }),
    );
    http.install();
    try {
      const err = await getCoopsService()
        .fetchCurrentPredictions({ ...CURRENT_PARAMS, bin: 99 }, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'bin_unavailable', availableBins: [15, 10, 1] });
    } finally {
      http.restore();
    }
  });

  it('classifies an HTTP 400 unknown-station rejection as a station error', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      new Response(
        '{"error": {"message":" Wrong Station ID: Please submit a valid station ID "}}',
        {
          status: 400,
        },
      ),
    );
    http.install();
    try {
      const err = await getCoopsService()
        .fetchCurrentPredictions({ ...CURRENT_PARAMS, station: 'BADID999' }, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'station_error' });
    } finally {
      http.restore();
    }
  });

  it('leaves an unclassifiable HTTP 400 as the upstream error, with its status intact', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(new Response('<<not json>>', { status: 400 }));
    http.install();
    try {
      const err = await getCoopsService()
        .fetchCurrentPredictions(CURRENT_PARAMS, ctx)
        .catch((e: unknown) => e);
      expect(err).not.toHaveProperty('coopsReason');
      expect((err as { data?: { status?: number } }).data?.status).toBe(400);
    } finally {
      http.restore();
    }
  });
});

/**
 * Datum rejections. CO-OPS answers them on two different transports — `water_level` with an
 * HTTP 400 whose body names the datum, `predictions` with an HTTP 200 carrying a body-level
 * error — and the bodies below are the verbatim wordings CO-OPS returned for each.
 */
describe('CoopsService datum classification', () => {
  const WL_PARAMS = {
    station: '9087044',
    begin_date: '20260916',
    end_date: '20260916',
    datum: 'MLLW',
    product: 'water_level',
    time_zone: 'lst_ldt',
    units: 'english',
  };

  const PRED_PARAMS = { ...WL_PARAMS, station: '9447130', interval: 'hilo' as const };

  const WL_ROWS = [
    { t: '2026-09-16 00:00', v: '8.23', s: '0.01', f: '0,0,0,0', q: 'p' },
    { t: '2026-09-16 00:06', v: '8.31', s: '0.01', f: '0,0,0,0', q: 'p' },
  ];

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  /** Runs a `water_level` fetch against one canned datagetter response and returns the rejection. */
  async function waterLevelError(
    respond: Response,
    params: Partial<typeof WL_PARAMS> = {},
  ): Promise<unknown> {
    const ctx = createMockContext();
    const http = mockDatagetter(respond);
    http.install();
    try {
      return await getCoopsService()
        .fetchWaterLevel({ ...WL_PARAMS, ...params }, ctx)
        .catch((e: unknown) => e);
    } finally {
      http.restore();
    }
  }

  /** Same for `predictions`, whose rejections arrive as HTTP 200 body errors. */
  async function predictionsError(
    respond: Response,
    params: Partial<typeof PRED_PARAMS> = {},
  ): Promise<unknown> {
    const ctx = createMockContext();
    const http = mockDatagetter(respond);
    http.install();
    try {
      return await getCoopsService()
        .fetchTidePredictions({ ...PRED_PARAMS, ...params }, ctx)
        .catch((e: unknown) => e);
    } finally {
      http.restore();
    }
  }

  it('classifies a water_level HTTP 400 "There is no <DATUM> for the station" as datum_unavailable', async () => {
    const err = await waterLevelError(
      new Response('{"error": {"message":" There is no MLLW for the station: 9087044"}}', {
        status: 400,
      }),
    );
    expect(err).toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('classifies the "<DATUM> Offset" variant as datum_unavailable', async () => {
    const err = await waterLevelError(
      new Response('{"error": {"message":" There is no CRD Offset for the station: 9440083"}}', {
        status: 400,
      }),
      { station: '9440083', datum: 'CRD' },
    );
    expect(err).toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('classifies the "supported Datum values" rejection as datum_unavailable', async () => {
    const err = await waterLevelError(
      new Response(
        '{"error": {"message":" The supported Datum values are: MHHW, MHW, MTL, MSL, MLW, MLLW, NAVD, LWI, HWI"}}',
        { status: 400 },
      ),
      { station: '9447130', datum: 'CRD' },
    );
    expect(err).toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('classifies the derived-datum rejection as datum_unavailable', async () => {
    const err = await waterLevelError(
      new Response('{"error": {"message":" Wrong Datum: The datum supplied is a derived datum"}}', {
        status: 400,
      }),
      { station: '9447130', datum: 'MTL' },
    );
    expect(err).toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('reads the ambiguous predictions sentence as datum_unavailable when the datum is not MLLW', async () => {
    const err = await predictionsError(
      Response.json({
        error: {
          message: 'No Predictions data was found. Please make sure the Datum input is valid.',
        },
      }),
      { station: '9439040', datum: 'NAVD' },
    );
    expect(err).toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('reads the same sentence as no_predictions when MLLW was requested', async () => {
    const err = await predictionsError(
      Response.json({
        error: {
          message: 'No Predictions data was found. Please make sure the Datum input is valid.',
        },
      }),
      { datum: 'MLLW' },
    );
    expect(err).toMatchObject({ coopsReason: 'no_predictions' });
  });

  it('classifies the Great Lakes predictions refusal as its own reason, not a station error', async () => {
    const err = await predictionsError(
      new Response('{"error": {"message":"Great Lakes stations don\'t have Predictions data."}}', {
        status: 400,
      }),
      { station: '9087044', datum: 'MLLW' },
    );
    expect(err).toMatchObject({ coopsReason: 'great_lakes_no_predictions' });
  });

  it('still classifies an unknown station ID as a station error on the water_level transport', async () => {
    const err = await waterLevelError(
      new Response(
        '{"error": {"message":" Wrong Station ID: Please submit a valid station ID "}}',
        { status: 400 },
      ),
      { station: '0000000' },
    );
    expect(err).toMatchObject({ coopsReason: 'station_error' });
  });

  it('does not read a non-datum "there is no …" sentence as a datum rejection', async () => {
    const err = await waterLevelError(
      new Response('{"error": {"message":" There is no data for the station: 9087044"}}', {
        status: 400,
      }),
    );
    expect(err).not.toMatchObject({ coopsReason: 'datum_unavailable' });
  });

  it('leaves an accepted datum at a coastal station alone', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(Response.json({ metadata: { name: 'Seattle' }, data: WL_ROWS }));
    http.install();
    try {
      const result = await getCoopsService().fetchWaterLevel(
        { ...WL_PARAMS, station: '9447130' },
        ctx,
      );
      expect(result.stationName).toBe('Seattle');
      expect(result.data).toHaveLength(2);
    } finally {
      http.restore();
    }
  });
});

// --- #30: the coarser water-level products and the messages they answer with ---

describe('CoopsService coarse water-level products', () => {
  const BASE = {
    begin_date: '20250101',
    datum: 'MLLW',
    end_date: '20250105',
    station: '9447130',
    time_zone: 'lst_ldt',
    units: 'english',
  };

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  /** Runs one water-level fetch and hands back the request the service built. */
  async function requestFor(params: Record<string, string>): Promise<URL> {
    const ctx = createMockContext();
    const http = mockDatagetter(() => Response.json({ metadata: { name: 'X' }, data: [] }));
    http.install();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await getCoopsService().fetchWaterLevel({ ...BASE, ...params } as any, ctx);
      return new URL(http.calls[0]!.request.url);
    } finally {
      http.restore();
    }
  }

  it('sends the product it was given', async () => {
    for (const product of ['water_level', 'hourly_height', 'high_low', 'daily_mean']) {
      const url = await requestFor({ product });
      expect(url.searchParams.get('product')).toBe(product);
    }
  });

  it('forces time_zone lst on daily_mean, which CO-OPS serves in LST only', async () => {
    const url = await requestFor({ product: 'daily_mean', time_zone: 'lst_ldt' });
    expect(url.searchParams.get('time_zone')).toBe('lst');
  });

  it('leaves the requested time zone alone on every other product', async () => {
    for (const product of ['water_level', 'hourly_height', 'high_low']) {
      const url = await requestFor({ product, time_zone: 'lst_ldt' });
      expect(url.searchParams.get('time_zone')).toBe('lst_ldt');
    }
  });

  it('sends the paired prediction interval it was given', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(() => Response.json({ predictions: [] }));
    http.install();
    try {
      for (const interval of ['6', 'h', 'hilo']) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        await getCoopsService().fetchWaterLevelPredictions({ ...BASE, interval } as any, ctx);
      }
      const sent = http.calls.map((c) => new URL(c.request.url).searchParams.get('interval'));
      expect(sent).toEqual(['6', 'h', 'hilo']);
    } finally {
      http.restore();
    }
  });

  it('returns the ty classification CO-OPS puts on a high_low row', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      Response.json({
        data: [{ f: '0,0', t: '2025-01-01 00:06', ty: 'H ', v: '10.956' }],
        metadata: { name: 'Seattle' },
      }),
    );
    http.install();
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = await getCoopsService().fetchWaterLevel(
        { ...BASE, product: 'high_low' } as any,
        ctx,
      );
      expect(result.data[0]?.ty).toBe('H ');
      expect(result.data[0]?.q).toBeUndefined();
    } finally {
      http.restore();
    }
  });

  it('classifies the Great Lakes daily-mean refusal as its own reason, not a station error', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      new Response(
        '{"error": {"message":"Water Level Daily Mean Data is only available for Great Lakes stations, and not for coastal stations."}}',
        { status: 400 },
      ),
    );
    http.install();
    try {
      const err = await getCoopsService()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .fetchWaterLevel({ ...BASE, product: 'daily_mean' } as any, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'great_lakes_only' });
    } finally {
      http.restore();
    }
  });

  it('classifies the verified-data-lag body as product_not_offered, not a bare no_predictions', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(
      Response.json({
        error: {
          message:
            'No data was found. This product may not be offered at this station at the requested time.',
        },
      }),
    );
    http.install();
    try {
      const err = await getCoopsService()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .fetchWaterLevel({ ...BASE, product: 'hourly_height' } as any, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'product_not_offered' });
    } finally {
      http.restore();
    }
  });

  it('still classifies a plain no-data body as no_predictions', async () => {
    const ctx = createMockContext();
    const http = mockDatagetter(Response.json({ error: { message: 'No data was found.' } }));
    http.install();
    try {
      const err = await getCoopsService()
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        .fetchWaterLevel({ ...BASE, product: 'water_level' } as any, ctx)
        .catch((e: unknown) => e);
      expect(err).toMatchObject({ coopsReason: 'no_predictions' });
    } finally {
      http.restore();
    }
  });
});

// --- #50: a station whose datum CO-OPS rejects may have never had a gauge at all ---

/** Live catalog rows, trimmed to the fields the lookups read. */
const HONOLULU = {
  id: '1612340',
  name: 'Honolulu',
  lat: 21.303333,
  lng: -157.86453,
  greatlakes: false,
  timezonecorr: -10,
  observedst: false,
};
/** Port Allen: a retired gauge (1988–1997), listed in `historicwl` but not `waterlevels`. */
const PORT_ALLEN = {
  id: '1611347',
  name: 'PORT ALLEN, HANAPEPE BAY, KAUAI ISLAND',
  lat: 21.9033,
  lng: -159.592,
  greatlakes: false,
  timezonecorr: -10,
  observedst: false,
};
/** Waimea Bay: a subordinate tide-prediction station that has never had a gauge. */
const WAIMEA_TIDE = {
  id: '1611401',
  name: 'Waimea Bay',
  lat: 21.9567,
  lng: -159.673,
  type: 'S',
  reference_id: '1611400',
};

/** One answer per catalog type: a station list, or an HTTP status that fails the read. */
type CatalogAnswers = Partial<Record<string, readonly Record<string, unknown>[] | number>>;

const LIVE_CATALOGS: CatalogAnswers = {
  waterlevels: [HONOLULU],
  historicwl: [HONOLULU, PORT_ALLEN],
  tidepredictions: [WAIMEA_TIDE, { ...PORT_ALLEN, type: 'R' }, { ...HONOLULU, type: 'R' }],
};

/** A CO-OPS upstream answering the catalog per type; the data endpoint fails the test. */
function catalogFake(answers: CatalogAnswers) {
  return installCoopsFake((endpoint, url) => {
    if (endpoint !== 'catalog') throw new Error(`Unexpected CO-OPS ${endpoint} request: ${url}`);
    const answer = answers[url.searchParams.get('type') ?? ''];
    if (answer === undefined) throw new Error(`Unexpected catalog request: ${url}`);
    return typeof answer === 'number'
      ? new Response('catalog error', { status: answer })
      : Response.json({ stations: answer });
  });
}

/** The catalog types requested, in order. */
function catalogTypes(http: ReturnType<typeof installCoopsFake>): (string | null)[] {
  return callsTo(http, 'catalog').map((url) => url.searchParams.get('type'));
}

describe('CoopsService.lookupGauge', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('answers an active gauge from waterlevels alone, reading no other catalog', async () => {
    const http = catalogFake(LIVE_CATALOGS);
    try {
      const gauge = await getCoopsService().lookupGauge('1612340', createMockContext());
      expect(gauge).toMatchObject({ kind: 'gauge', station: { id: '1612340' } });
      expect(catalogTypes(http)).toEqual(['waterlevels']);
      expect(callsTo(http, 'details')).toHaveLength(0);
    } finally {
      http.restore();
    }
  });

  it.each([
    ['1995-05-17 23:00:00', '1995-05-17'],
    ['1995-02-30 00:00:00', undefined],
    [null, undefined],
    ['unavailable', undefined],
  ])('uses station details removal %s only when valid', async (removed, expected) => {
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint === 'details') {
        return removed === 'unavailable'
          ? new Response(null, { status: 503 })
          : Response.json({ id: '1611347', removed });
      }
      const type = url.searchParams.get('type');
      return Response.json({ stations: type === 'historicwl' ? [PORT_ALLEN] : [HONOLULU] });
    });
    onTestFinished(() => http.restore());
    const gauge = await getCoopsService().lookupGauge('1611347', createMockContext());
    expect(gauge).toMatchObject(
      expected
        ? { kind: 'retired', removedDate: expected, station: PORT_ALLEN }
        : { kind: 'gauge', station: PORT_ALLEN },
    );
    expect(callsTo(http, 'details').map((url) => url.pathname)).toEqual([
      '/mdapi/prod/webapi/stations/1611347/details.json',
    ]);
    expect(callsTo(http, 'details').map((url) => url.searchParams.get('application'))).toEqual([
      'test',
    ]);
  });

  it.each(['budget', 'caller'])('honors the %s signal during station details', async (source) => {
    const budget = new AbortController();
    const caller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint === 'details') {
        if (source === 'caller') caller.abort(new DOMException('Client cancelled', 'AbortError'));
        else budget.abort(new DOMException('Lookup budget spent', 'TimeoutError'));
        return Response.json({ id: '1611347', removed: '1995-05-17 23:00:00' });
      }
      const type = url.searchParams.get('type');
      return Response.json({ stations: type === 'historicwl' ? [PORT_ALLEN] : [HONOLULU] });
    });
    onTestFinished(() => http.restore());
    const result = getCoopsService().lookupGauge(
      '1611347',
      createMockContext({ signal: caller.signal }),
    );
    if (source === 'caller') await expect(result).rejects.toBeInstanceOf(Error);
    else await expect(result).resolves.toMatchObject({ kind: 'gauge', station: PORT_ALLEN });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl']);
    expect(callsTo(http, 'details')).toHaveLength(1);
  });

  it('keeps the tide row when station details spend the remaining lookup budget', async () => {
    const budget = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(budget.signal);
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) !== undefined,
        respond: (request) => {
          request.signal.throwIfAborted();
          if (coopsEndpoint(request.url) === 'details') {
            budget.abort(new DOMException('Lookup budget spent', 'TimeoutError'));
            request.signal.throwIfAborted();
          }
          const type = new URL(request.url).searchParams.get('type');
          return Response.json({ stations: type === 'tidepredictions' ? [WAIMEA_TIDE] : [] });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    await expect(getCoopsService().lookupGauge('1611401', createMockContext())).resolves.toEqual({
      kind: 'no_gauge',
      tideStation: WAIMEA_TIDE,
    });
    expect(timeout).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl', 'tidepredictions']);
    expect(callsTo(http, 'details')).toHaveLength(1);
  });

  it('answers a retired gauge absent from waterlevels from historicwl', async () => {
    const http = catalogFake(LIVE_CATALOGS);
    try {
      const gauge = await getCoopsService().lookupGauge('1611347', createMockContext());
      expect(gauge).toMatchObject({ kind: 'gauge', station: { id: '1611347' } });
      expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl']);
    } finally {
      http.restore();
    }
  });

  it('carries the greatlakes flag of a gauge found only in historicwl', async () => {
    const retiredLakeGauge = {
      id: '9099999',
      name: 'Retired lake gauge',
      lat: 47,
      lng: -91,
      greatlakes: true,
    };
    const http = catalogFake({ waterlevels: [HONOLULU], historicwl: [retiredLakeGauge] });
    try {
      const gauge = await getCoopsService().lookupGauge('9099999', createMockContext());
      expect(gauge).toMatchObject({ kind: 'gauge', station: { greatlakes: true } });
    } finally {
      http.restore();
    }
  });

  it('reports no gauge for a station in neither water-level catalog, with its tide row', async () => {
    const http = catalogFake(LIVE_CATALOGS);
    try {
      const gauge = await getCoopsService().lookupGauge('1611401', createMockContext());
      expect(gauge).toEqual({ kind: 'no_gauge', tideStation: WAIMEA_TIDE });
      expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl', 'tidepredictions']);
    } finally {
      http.restore();
    }
  });

  it('reports no gauge without a tide row when tidepredictions does not list the station', async () => {
    const http = catalogFake({ ...LIVE_CATALOGS, tidepredictions: [] });
    try {
      expect(await getCoopsService().lookupGauge('1611401', createMockContext())).toEqual({
        kind: 'no_gauge',
      });
    } finally {
      http.restore();
    }
  });

  it('still reports no gauge when tidepredictions cannot be read, naming no tide station', async () => {
    const http = catalogFake({ ...LIVE_CATALOGS, tidepredictions: 404 });
    try {
      expect(await getCoopsService().lookupGauge('1611401', createMockContext())).toEqual({
        kind: 'no_gauge',
      });
    } finally {
      http.restore();
    }
  });

  it('is unknown when historicwl cannot be read, so the datum retry stands', async () => {
    const http = catalogFake({ ...LIVE_CATALOGS, historicwl: 404 });
    try {
      expect(await getCoopsService().lookupGauge('1611401', createMockContext())).toEqual({
        kind: 'unknown',
      });
      expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl']);
    } finally {
      http.restore();
    }
  });

  it('is unknown when waterlevels cannot be read, and reads nothing after it', async () => {
    // Six active gauges are absent from historicwl, so historicwl alone cannot rule a gauge out.
    const http = catalogFake({ ...LIVE_CATALOGS, waterlevels: 404 });
    try {
      expect(await getCoopsService().lookupGauge('1611401', createMockContext())).toEqual({
        kind: 'unknown',
      });
      expect(catalogTypes(http)).toEqual(['waterlevels']);
    } finally {
      http.restore();
    }
  });

  it('serves historicwl from the catalog cache on the next lookup', async () => {
    const http = catalogFake(LIVE_CATALOGS);
    try {
      const svc = getCoopsService();
      await svc.lookupGauge('1611401', createMockContext());
      await svc.lookupGauge('1611347', createMockContext());
      expect(catalogTypes(http)).toEqual(['waterlevels', 'historicwl', 'tidepredictions']);
    } finally {
      http.restore();
    }
  });
});

describe('CoopsService.findStation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('tells a station the catalog does not list (null) from a catalog it could not read (undefined)', async () => {
    const http = catalogFake({ waterlevels: [HONOLULU], historicwl: 404 });
    try {
      const svc = getCoopsService();
      expect(await svc.findStation('waterlevels', '1612340', createMockContext())).toEqual(
        HONOLULU,
      );
      expect(await svc.findStation('waterlevels', '1611401', createMockContext())).toBeNull();
      expect(await svc.findStation('historicwl', '1611401', createMockContext())).toBeUndefined();
    } finally {
      http.restore();
    }
  });

  it('gives up as unreadable when its own deadline fires, sending no further attempt', async () => {
    const deadline = new AbortController();
    // The first attempt fails transiently; the deadline fires before the retry would be sent.
    const http = installCoopsFake(() => {
      deadline.abort(new DOMException('Lookup budget spent', 'TimeoutError'));
      return new Response('upstream down', { status: 503 });
    });
    try {
      const ctx = createMockContext();
      const found = await getCoopsService().findStation(
        'historicwl',
        '1611401',
        ctx,
        deadline.signal,
      );
      expect(found).toBeUndefined();
      expect(ctx.signal.aborted).toBe(false);
      expect(callsTo(http, 'catalog')).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it("rethrows the caller's cancellation instead of reading it as an unreadable catalog", async () => {
    const caller = new AbortController();
    const http = installCoopsFake(() => {
      caller.abort(new DOMException('Client cancelled', 'AbortError'));
      return new Response('upstream down', { status: 503 });
    });
    try {
      const ctx = createMockContext({ signal: caller.signal });
      // A degraded lookup resolves undefined; a cancelled one must reject.
      await expect(
        getCoopsService().findStation('historicwl', '1611401', ctx),
      ).rejects.toBeInstanceOf(Error);
      expect(callsTo(http, 'catalog')).toHaveLength(1);
    } finally {
      http.restore();
    }
  });

  it('rethrows a cancellation that arrives during a gauge lookup', async () => {
    const caller = new AbortController();
    const http = installCoopsFake((_endpoint, url) => {
      if (url.searchParams.get('type') === 'waterlevels') return Response.json({ stations: [] });
      caller.abort(new DOMException('Client cancelled', 'AbortError'));
      return new Response('upstream down', { status: 503 });
    });
    try {
      const ctx = createMockContext({ signal: caller.signal });
      // Not { kind: 'unknown' } — the caller is gone, so nothing is answered.
      await expect(getCoopsService().lookupGauge('1611401', ctx)).rejects.toBeInstanceOf(Error);
    } finally {
      http.restore();
    }
  });
});

describe('datumRetryHint', () => {
  it.each([
    ['MLLW', false, ['STND'], ['MLLW']],
    ['MHHW', false, ['MLLW', 'STND'], ['MHHW']],
    ['NAVD', false, ['NAVD88', 'MLLW', 'STND'], ['NAVD']],
    ['MLLW', true, ['STND', 'IGLD', 'LWD', 'Great Lakes'], ['MLLW']],
    ['IGLD', true, ['STND', 'LWD'], ['IGLD']],
  ] as const)(
    'after %s is rejected (Great Lakes: %s) names %j and never %j',
    (rejected, greatLakes, named, absent) => {
      const hint = datumRetryHint('1612340', rejected, greatLakes);
      expect(hint).toContain('1612340');
      for (const datum of named) expect(hint).toContain(datum);
      // The rejected datum appears only in the sentence saying the station lacks it, if at all.
      const retry = hint.slice(hint.indexOf('Retry with'));
      for (const datum of absent) expect(retry).not.toContain(datum);
    },
  );
});

// --- #37: an HTTP 403 is CO-OPS throttling this address, not a bad request ---

/**
 * Every CO-OPS request site, driven through the real `withRetry` against a fake upstream, so
 * the request count below is what the retry loop actually sent.
 */
const REQUEST_SITES: {
  name: string;
  endpoint: CoopsEndpoint;
  /** Requests a transient failure costs: the first plus the site's `maxRetries`. */
  attempts: number;
  call: (ctx: ReturnType<typeof createMockContext>) => Promise<unknown>;
}[] = [
  {
    name: 'getStations',
    endpoint: 'catalog',
    attempts: 3,
    call: (ctx) => getCoopsService().getStations('tidepredictions', ctx),
  },
  {
    name: 'fetchTidePredictions',
    endpoint: 'data',
    attempts: 4,
    call: (ctx) =>
      getCoopsService().fetchTidePredictions(
        {
          station: '9447130',
          begin_date: '20260916',
          end_date: '20260916',
          datum: 'MLLW',
          time_zone: 'lst_ldt',
          units: 'english',
          interval: 'hilo',
        },
        ctx,
      ),
  },
  {
    name: 'fetchWaterLevel',
    endpoint: 'data',
    attempts: 4,
    call: (ctx) =>
      getCoopsService().fetchWaterLevel(
        {
          station: '9447130',
          begin_date: '20260916',
          end_date: '20260916',
          datum: 'MLLW',
          product: 'water_level',
          time_zone: 'lst_ldt',
          units: 'english',
        },
        ctx,
      ),
  },
  {
    name: 'fetchWaterLevelPredictions',
    endpoint: 'data',
    attempts: 3,
    call: (ctx) =>
      getCoopsService().fetchWaterLevelPredictions(
        {
          station: '9447130',
          begin_date: '20260916',
          end_date: '20260916',
          datum: 'MLLW',
          interval: '6',
          time_zone: 'lst_ldt',
          units: 'english',
        },
        ctx,
      ),
  },
  {
    name: 'fetchCurrentPredictions',
    endpoint: 'data',
    attempts: 4,
    call: (ctx) => getCoopsService().fetchCurrentPredictions(CURRENT_PARAMS, ctx),
  },
];

/** Settles a call that must reject and hands back what it rejected with. */
async function rejectionOf(call: Promise<unknown>): Promise<McpError> {
  try {
    await call;
  } catch (error) {
    return error as McpError;
  }
  throw new Error('Expected the call to reject, but it resolved.');
}

describe.each(REQUEST_SITES)(
  'CoopsService.$name upstream failures',
  ({ attempts, call, endpoint }) => {
    beforeEach(() => {
      vi.restoreAllMocks();
      setup();
    });

    it('maps an HTTP 403 to upstream_throttled after one request, with no upstream body', async () => {
      const ctx = createMockContext();
      const http = installCoopsFake(() => new Response('{"message":"Forbidden"}', { status: 403 }));
      try {
        const err = await rejectionOf(call(ctx));

        expect(err).toBeInstanceOf(McpError);
        expect(err.code).toBe(JsonRpcErrorCode.RateLimited);
        expect(err.data).toMatchObject({
          reason: 'upstream_throttled',
          retryable: true,
          status: 403,
        });
        // The calling tool's declared recovery is filled at the handler boundary from the
        // reason alone, so the service error carries none of its own.
        expect(err.data).not.toHaveProperty('recovery');
        expect(err.data).not.toHaveProperty('body');
        expect(err.data).not.toHaveProperty('responseBody');
        // RateLimited is transient to withRetry, so a mapping inside the retry closure would
        // re-send into the block. One request means the mapping sits after it.
        expect(callsTo(http, endpoint)).toHaveLength(1);
      } finally {
        http.restore();
      }
    });

    it('reads the status before the body, so a 403 carrying a CO-OPS phrase is still the throttle', async () => {
      const ctx = createMockContext();
      const http = installCoopsFake(
        () =>
          new Response(
            '{"error": {"message":" Wrong Station ID: Please submit a valid station ID "}}',
            { status: 403 },
          ),
      );
      try {
        const err = await rejectionOf(call(ctx));

        expect(err.data).toMatchObject({ reason: 'upstream_throttled' });
        expect(err).not.toHaveProperty('coopsReason');
      } finally {
        http.restore();
      }
    });

    it('still retries a 5xx under its withRetry settings and surfaces ServiceUnavailable', async () => {
      vi.useFakeTimers();
      const ctx = createMockContext();
      const http = installCoopsFake(() => new Response('upstream down', { status: 503 }));
      try {
        const assertion = expect(call(ctx)).rejects.toMatchObject({
          code: JsonRpcErrorCode.ServiceUnavailable,
        });
        await vi.runAllTimersAsync();
        await assertion;
        expect(callsTo(http, endpoint)).toHaveLength(attempts);
      } finally {
        http.restore();
        vi.useRealTimers();
      }
    });
  },
);

describe('CoopsService.getSeaLevelTrend', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  const SEATTLE_ENGLISH = {
    trend: 0.82,
    trend_error: 0.03,
    trend_units: 'inches/decade',
    start_date: '1899-01-15',
    end_date: '2025-12-15',
  };
  const BOSTON_NOTE =
    'Combined with station 8516990 from 08/15/1931 to 10/15/1998 with an adjustment of 2.365 m.';

  /** Serves the trend list with `respond`; any other CO-OPS request fails the test. */
  function trendsFake(respond: (url: URL) => Response) {
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint !== 'trends') throw new Error(`Unexpected CO-OPS ${endpoint} request: ${url}`);
      return respond(url);
    });
    onTestFinished(() => http.restore());
    return http;
  }

  /**
   * Trend requests the test answers by hand. Each stays open until `release` answers the latest
   * one, and rejects as fetch does when its signal aborts, so `requests[i].signal` shows whether
   * the service withdrew it.
   */
  function heldTrends() {
    const requests: Request[] = [];
    let answer: (response: Response) => void = () => {
      throw new Error('No trend request is open.');
    };
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'trends',
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((resolve, reject) => {
            answer = resolve;
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());
    return { requests, release: (response: Response) => answer(response) };
  }

  it('reads the english list with no units parameter, the station as NOAA publishes it', async () => {
    const http = trendsFake(healthyTrends);
    const lookup = await getCoopsService().getSeaLevelTrend(
      '9447130',
      'english',
      createMockContext(),
    );

    expect(lookup).toEqual({ kind: 'trend', trend: SEATTLE_ENGLISH });
    expect(callsTo(http, 'trends')).toHaveLength(1);
    // `units=english` would come back in mm/yr, so the english read sends no units — only the
    // `application` identifier every CO-OPS read carries.
    expect(callsTo(http, 'trends')[0]?.search).toBe('?application=test');
  });

  it("reads the metric list with units=metric, NOAA's own figures rather than a conversion", async () => {
    const http = trendsFake(healthyTrends);
    const lookup = await getCoopsService().getSeaLevelTrend(
      '9447130',
      'metric',
      createMockContext(),
    );

    // 0.82 inches/decade × 2.54 would read 2.08 ± 0.08.
    expect(lookup).toEqual({
      kind: 'trend',
      trend: { ...SEATTLE_ENGLISH, trend: 2.09, trend_error: 0.07, trend_units: 'mm/yr' },
    });
    expect(callsTo(http, 'trends')[0]?.search).toBe('?units=metric&application=test');
  });

  it.each([
    ['english', { trend: 2.12, trend_error: 0.58 }, { trend: -0.22, trend_error: 0.36 }],
    ['metric', { trend: 5.37, trend_error: 1.47 }, { trend: -0.56, trend_error: 0.91 }],
  ] as const)(
    'carries the segment before a split as prior_segment, under %s',
    async (units, current, prior) => {
      trendsFake(healthyTrends);
      const lookup = await getCoopsService().getSeaLevelTrend(
        '1630000',
        units,
        createMockContext(),
      );

      expect(lookup).toEqual({
        kind: 'trend',
        trend: {
          ...current,
          trend_units: units === 'metric' ? 'mm/yr' : 'inches/decade',
          start_date: '1993-09-08',
          end_date: '2025-12-15',
          prior_segment: { ...prior, start_date: '1948-01-15', end_date: '1993-08-08' },
        },
      });
    },
  );

  it("relays NOAA's annotation verbatim, beside a prior segment where both apply", async () => {
    trendsFake(healthyTrends);
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('8516945', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: {
        trend: 1.08,
        trend_error: 0.04,
        trend_units: 'inches/decade',
        start_date: '1931-08-15',
        end_date: '2025-12-15',
        annotation: BOSTON_NOTE,
      },
    });
    expect(await svc.getSeaLevelTrend('9414290', 'english', createMockContext())).toMatchObject({
      kind: 'trend',
      trend: {
        prior_segment: { trend: 0.81, start_date: '1854-07-15', end_date: '1897-08-01' },
        annotation: 'Possible datum shift',
      },
    });
  });

  it('reads a station absent from a full list as unpublished', async () => {
    trendsFake(healthyTrends);
    expect(
      await getCoopsService().getSeaLevelTrend('9448794', 'english', createMockContext()),
    ).toEqual({ kind: 'unpublished' });
  });

  it('matches the station ID exactly, Global IDs included', async () => {
    trendsFake(healthyTrends);
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('010-001', 'metric', createMockContext())).toMatchObject({
      kind: 'trend',
      trend: { trend: 2.41, end_date: '2022-12-15' },
    });
    expect(await svc.getSeaLevelTrend('010001', 'metric', createMockContext())).toEqual({
      kind: 'unpublished',
    });
    expect(await svc.getSeaLevelTrend('944713', 'metric', createMockContext())).toEqual({
      kind: 'unpublished',
    });
  });

  it('omits each field NOAA leaves null or dates in another form; a row with no trend reads as unpublished, and a figure with no units as failed', async () => {
    const sparse = {
      ...trendRow(TRENDS_ENGLISH, '9447130'),
      trendError: null,
      startDate: '1899-01-15',
      endDate: null,
    };
    const split = { ...trendRow(TRENDS_ENGLISH, '1630000'), trendError0: null, startDate0: null };
    const noTrend = { ...trendRow(TRENDS_ENGLISH, '1611400'), trend: null };
    const noUnits = { ...trendRow(TRENDS_ENGLISH, '8516945'), trendUnits: null };
    trendsFake(() => Response.json(trendList([sparse, split, noTrend, noUnits])));
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: { trend: 0.82, trend_units: 'inches/decade' },
    });
    expect(await svc.getSeaLevelTrend('1630000', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: {
        trend: 2.12,
        trend_error: 0.58,
        trend_units: 'inches/decade',
        start_date: '1993-09-08',
        end_date: '2025-12-15',
        prior_segment: { trend: -0.22, end_date: '1993-08-08' },
      },
    });
    expect(await svc.getSeaLevelTrend('1611400', 'english', createMockContext())).toEqual({
      kind: 'unpublished',
    });
    // A figure NOAA labels with no units is a trend that cannot be read, not a missing one.
    expect(await svc.getSeaLevelTrend('8516945', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
  });

  it("keeps every other station's trend when one row is malformed, and caches nothing", async () => {
    const http = trendsFake(() =>
      Response.json(
        trendList([
          trendRow(TRENDS_ENGLISH, '9447130'),
          { ...trendRow(TRENDS_ENGLISH, '1630000'), trend: 'N/A' },
          trendRow(TRENDS_ENGLISH, '1611400'),
        ]),
      ),
    );
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: SEATTLE_ENGLISH,
    });
    // The malformed row's own station, and a station the incomplete list cannot rule out.
    expect(await svc.getSeaLevelTrend('1630000', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.getSeaLevelTrend('9448794', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(callsTo(http, 'trends')).toHaveLength(3);
  });

  it('reads a station absent from a list holding a row with no station ID as failed, not unpublished', async () => {
    const { stationId: _dropped, ...unattributed } = trendRow(TRENDS_ENGLISH, '1630000');
    trendsFake(() => Response.json(trendList([trendRow(TRENDS_ENGLISH, '9447130'), unattributed])));
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: SEATTLE_ENGLISH,
    });
    expect(await svc.getSeaLevelTrend('1630000', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
  });

  it('serves each unit system from one read for six hours, then reads it again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-11T00:00:00Z').getTime();
    vi.setSystemTime(start);
    const http = trendsFake(healthyTrends);
    const svc = getCoopsService();
    const units = () => callsTo(http, 'trends').map((url) => url.searchParams.get('units'));

    await svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    expect(await svc.getSeaLevelTrend('1630000', 'english', createMockContext())).toMatchObject({
      kind: 'trend',
    });
    expect(await svc.getSeaLevelTrend('9448794', 'english', createMockContext())).toEqual({
      kind: 'unpublished',
    });
    expect(units()).toEqual([null]);

    await svc.getSeaLevelTrend('9447130', 'metric', createMockContext());
    await svc.getSeaLevelTrend('1630000', 'metric', createMockContext());
    expect(units()).toEqual([null, 'metric']);

    vi.setSystemTime(start + 6 * 60 * 60 * 1000 - 1);
    await svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    expect(units()).toEqual([null, 'metric']);

    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    expect(units()).toEqual([null, 'metric', null]);
  });

  it('uses a single-station answer for that station only and never caches it', async () => {
    let body: object = TRENDS_SINGLE;
    const http = trendsFake(() => Response.json(body));
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.getSeaLevelTrend('8516945', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: {
        trend: 1.08,
        trend_error: 0.04,
        trend_units: 'inches/decade',
        start_date: '1931-08-15',
        end_date: '2025-12-15',
        annotation: BOSTON_NOTE,
      },
    });
    expect(callsTo(http, 'trends')).toHaveLength(2);

    // The next full list is read and cached.
    body = TRENDS_ENGLISH;
    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'trend',
      trend: SEATTLE_ENGLISH,
    });
    await svc.getSeaLevelTrend('1630000', 'english', createMockContext());
    expect(callsTo(http, 'trends')).toHaveLength(3);
  });

  it.each([
    ['an HTTP 503', () => new Response('upstream down', { status: 503 })],
    ['an HTTP 500', () => new Response('error', { status: 500 })],
    ['an HTTP 404', () => new Response('not found', { status: 404 })],
    [
      'an HTML page',
      () =>
        new Response('<!DOCTYPE html><html><body>Down for maintenance</body></html>', {
          headers: { 'content-type': 'text/html' },
        }),
    ],
    ['a body that is not JSON', () => new Response('<<not json>>')],
    ['JSON without the trend list', () => Response.json({ error: { message: 'unavailable' } })],
    [
      'a row whose trend is not a number',
      () =>
        Response.json(
          trendList([
            { ...trendRow(TRENDS_ENGLISH, '9447130'), trend: '0.82' },
            trendRow(TRENDS_ENGLISH, '1630000'),
          ]),
        ),
    ],
    ['an empty list', () => Response.json(trendList([]))],
  ])('reads %s as a failed read after one request, and caches nothing', async (_label, respond) => {
    const http = trendsFake(respond);
    const svc = getCoopsService();

    expect(await svc.getSeaLevelTrend('9447130', 'english', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(callsTo(http, 'trends')).toHaveLength(1);
    await svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    expect(callsTo(http, 'trends')).toHaveLength(2);
  });

  it('reads an HTTP 403 as the throttle after one request', async () => {
    const http = trendsFake(() => new Response('{"message":"Forbidden"}', { status: 403 }));

    expect(
      await getCoopsService().getSeaLevelTrend('9447130', 'english', createMockContext()),
    ).toEqual({ kind: 'failed', throttled: true });
    expect(callsTo(http, 'trends')).toHaveLength(1);
  });

  it('gives up on a read that has not answered within 5 seconds, as a failed read', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const held = heldTrends();
    let settled: unknown;
    const lookup = getCoopsService()
      .getSeaLevelTrend('9447130', 'english', createMockContext())
      .then((result) => {
        settled = result;
        return result;
      });

    await vi.advanceTimersByTimeAsync(4_999);
    expect(held.requests).toHaveLength(1);
    expect(settled).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await expect(lookup).resolves.toEqual({ kind: 'failed', throttled: false });
    expect(held.requests[0]?.signal.aborted).toBe(true);
  });

  it('rejects a cancelled caller with its own reason and withdraws the request, never reading it as a failed read', async () => {
    const held = heldTrends();
    const caller = new AbortController();
    const lookup = getCoopsService().getSeaLevelTrend(
      '9447130',
      'english',
      createMockContext({ signal: caller.signal }),
    );
    await vi.waitFor(() => expect(held.requests).toHaveLength(1));

    const reason = new DOMException('Client cancelled', 'AbortError');
    caller.abort(reason);
    await expect(lookup).rejects.toBe(reason);
    expect(held.requests[0]?.signal.aborted).toBe(true);
  });

  it('shares one read between concurrent first lookups', async () => {
    const held = heldTrends();
    const svc = getCoopsService();
    const seattle = svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    const kodiak = svc.getSeaLevelTrend('1630000', 'english', createMockContext());
    await vi.waitFor(() => expect(held.requests).toHaveLength(1));

    held.release(Response.json(TRENDS_ENGLISH));
    await expect(seattle).resolves.toEqual({ kind: 'trend', trend: SEATTLE_ENGLISH });
    await expect(kodiak).resolves.toMatchObject({ kind: 'trend', trend: { trend: 2.12 } });
    expect(held.requests).toHaveLength(1);
  });

  it('keeps a shared read going for the caller still waiting when another cancels', async () => {
    const held = heldTrends();
    const svc = getCoopsService();
    const leaving = new AbortController();
    const left = svc.getSeaLevelTrend(
      '9447130',
      'english',
      createMockContext({ signal: leaving.signal }),
    );
    const staying = svc.getSeaLevelTrend('1630000', 'english', createMockContext());
    await vi.waitFor(() => expect(held.requests).toHaveLength(1));

    const reason = new DOMException('Client cancelled', 'AbortError');
    leaving.abort(reason);
    await expect(left).rejects.toBe(reason);
    expect(held.requests[0]?.signal.aborted).toBe(false);

    held.release(Response.json(TRENDS_ENGLISH));
    await expect(staying).resolves.toMatchObject({ kind: 'trend', trend: { trend: 2.12 } });
    expect(held.requests).toHaveLength(1);
  });

  it('withdraws a shared read once every caller has cancelled, and the next lookup reads afresh', async () => {
    const held = heldTrends();
    const svc = getCoopsService();
    const callers = [new AbortController(), new AbortController()];
    const lookups = callers.map((caller) =>
      svc.getSeaLevelTrend('9447130', 'english', createMockContext({ signal: caller.signal })),
    );
    await vi.waitFor(() => expect(held.requests).toHaveLength(1));

    callers[0]?.abort(new DOMException('Client cancelled', 'AbortError'));
    await expect(lookups[0]).rejects.toBeInstanceOf(DOMException);
    expect(held.requests[0]?.signal.aborted).toBe(false);
    callers[1]?.abort(new DOMException('Client cancelled', 'AbortError'));
    await expect(lookups[1]).rejects.toBeInstanceOf(DOMException);
    expect(held.requests[0]?.signal.aborted).toBe(true);

    const fresh = svc.getSeaLevelTrend('9447130', 'english', createMockContext());
    await vi.waitFor(() => expect(held.requests).toHaveLength(2));
    held.release(Response.json(TRENDS_ENGLISH));
    await expect(fresh).resolves.toEqual({ kind: 'trend', trend: SEATTLE_ENGLISH });
  });
});

describe('CoopsService.readStationObservedDst and flood observedst (#71)', () => {
  const loadFixture = (name: string) =>
    JSON.parse(
      readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
    ) as Record<string, unknown>;

  const SEATTLE_RECORD = loadFixture('mdapi-station-9447130.json');
  const PUG1515_RECORD = loadFixture('mdapi-station-pug1515.json');
  const TWC1165_RECORD = loadFixture('mdapi-station-twc1165.json');

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('parses observedst from readStationRecord and defaults missing observedst to null', async () => {
    const http = installCoopsFake((_endpoint, url) => {
      if (url.pathname.endsWith('/9447130.json')) return Response.json(SEATTLE_RECORD);
      if (url.pathname.endsWith('/1612340.json')) {
        const copy = structuredClone(SEATTLE_RECORD) as { stations: Record<string, unknown>[] };
        copy.stations[0]!.id = '1612340';
        copy.stations[0]!.observedst = false;
        return Response.json(copy);
      }
      const sparse = structuredClone(SEATTLE_RECORD) as { stations: Record<string, unknown>[] };
      sparse.stations[0]!.id = '8665530';
      delete sparse.stations[0]!.observedst;
      return Response.json(sparse);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const seattle = await svc.readStationRecord('9447130', createMockContext());
    expect(seattle).toMatchObject({ kind: 'read', data: { observedst: true } });

    const honolulu = await svc.readStationRecord('1612340', createMockContext());
    expect(honolulu).toMatchObject({ kind: 'read', data: { observedst: false } });

    const sparse = await svc.readStationRecord('8665530', createMockContext());
    expect(sparse).toMatchObject({ kind: 'read', data: { observedst: null } });

    // readStationObservedDst reuses stationRecordCache at zero extra requests (including cached observedst: null)
    expect(await svc.readStationObservedDst('9447130', createMockContext())).toBe(true);
    expect(await svc.readStationObservedDst('1612340', createMockContext())).toBe(false);
    expect(await svc.readStationObservedDst('8665530', createMockContext())).toBeNull();
    expect(callsTo(http, 'station')).toHaveLength(3);
  });

  it('reuses cached currentMeterCache entries with observedst: null at zero extra bare station requests', async () => {
    const http = installCoopsFake((_endpoint, url) => {
      if (url.pathname.toUpperCase().endsWith('/CB0102.JSON')) {
        return Response.json({
          stations: [
            {
              id: 'cb0102',
              name: 'Cape Henry LB 2CH',
              project_type: 'PORTS',
              deployed: '2025-01-27 15:00:00',
              retrieved: '',
              deployments: { count: 1, deployments: [] },
              bins: { units: 'meters', real_time_bin: 4, bins: [{ num: 4, depth: 6.52 }] },
            },
          ],
        });
      }
      return new Response('not found', { status: 404 });
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const read = await svc.readCurrentMeterMetadata('cb0102', createMockContext());
    expect(read).toMatchObject({ kind: 'read', data: { observedst: null } });
    expect(callsTo(http, 'station')).toHaveLength(1);

    expect(await svc.readStationObservedDst('cb0102', createMockContext())).toBeNull();
    expect(callsTo(http, 'station')).toHaveLength(1);
  });

  it('reads bare stations/{id}.json for current/tide stations, caches boolean and omitted-field null for 6 hours, and handles case insensitively', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    const http = installCoopsFake((_endpoint, url) => {
      if (url.pathname.toUpperCase().endsWith('/PUG1515.JSON'))
        return Response.json(PUG1515_RECORD);
      if (url.pathname.toUpperCase().endsWith('/TWC1165.JSON'))
        return Response.json(TWC1165_RECORD);
      return new Response('not found', { status: 404 });
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    expect(await svc.readStationObservedDst('pug1515', createMockContext())).toBe(true);
    expect(await svc.readStationObservedDst('PUG1515', createMockContext())).toBe(true);
    expect(callsTo(http, 'station')).toHaveLength(1);
    expect(callsTo(http, 'station')[0]!.searchParams.has('expand')).toBe(false);
    expect(callsTo(http, 'station')[0]!.searchParams.get('application')).toBe('test');

    // Valid station record omitting observedst caches null so a second lookup sends 0 requests
    expect(await svc.readStationObservedDst('TWC1165', createMockContext())).toBeNull();
    expect(await svc.readStationObservedDst('TWC1165', createMockContext())).toBeNull();
    expect(callsTo(http, 'station')).toHaveLength(2);

    // Still cached just before 6 hours; re-fetched at 6 hours
    vi.setSystemTime(start + 6 * 60 * 60 * 1000 - 1);
    expect(await svc.readStationObservedDst('PUG1515', createMockContext())).toBe(true);
    expect(callsTo(http, 'station')).toHaveLength(2);

    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    expect(await svc.readStationObservedDst('PUG1515', createMockContext())).toBe(true);
    expect(callsTo(http, 'station')).toHaveLength(3);
  });

  it('reuses cached waterlevels and historicwl catalogs at zero extra requests', async () => {
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint === 'catalog') {
        const type = url.searchParams.get('type');
        return Response.json({
          stations:
            type === 'waterlevels'
              ? [{ id: '9447130', name: 'Seattle', lat: 47.6, lng: -122.33, observedst: true }]
              : [{ id: '1611347', name: 'Port Allen', lat: 21.9, lng: -159.6, observedst: false }],
        });
      }
      throw new Error(`Unexpected ${endpoint} request: ${url}`);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    await svc.getStations('waterlevels', createMockContext());
    await svc.getStations('historicwl', createMockContext());

    expect(await svc.readStationObservedDst('9447130', createMockContext())).toBe(true);
    expect(await svc.readStationObservedDst('1611347', createMockContext())).toBe(false);
    expect(callsTo(http, 'station')).toHaveLength(0);
  });

  it.each([
    ['HTTP 503', () => new Response('down', { status: 503 })],
    ['HTTP 403', () => new Response('forbidden', { status: 403 })],
    ['HTML page', () => new Response('<!DOCTYPE html><html><body>down</body></html>')],
    ['invalid JSON', () => new Response('<<bad>>')],
    [
      'mismatched station id',
      () => Response.json({ stations: [{ id: 'OTHER', observedst: true }] }),
    ],
  ])(
    'returns null on %s after one request and never caches the failure',
    async (_label, respond) => {
      const http = installCoopsFake(() => respond());
      onTestFinished(() => http.restore());

      const svc = getCoopsService();
      expect(await svc.readStationObservedDst('PUG1515', createMockContext())).toBeNull();
      expect(await svc.readStationObservedDst('PUG1515', createMockContext())).toBeNull();
      expect(callsTo(http, 'station')).toHaveLength(2);
    },
  );

  it('times out after 5 seconds without retrying and returns null', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const requests: Request[] = [];
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'station',
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const pending = getCoopsService().readStationObservedDst('PUG1515', createMockContext());
    await vi.advanceTimersByTimeAsync(4_999);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBeNull();
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it('shares one load across concurrent callers, isolates one caller abort, and aborts upstream when all callers cancel', async () => {
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'station',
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
    const p1 = svc.readStationObservedDst('PUG1515', createMockContext({ signal: leaving.signal }));
    const p2 = svc.readStationObservedDst('PUG1515', createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    // Underlying load continues for the remaining waiter
    expect(requests[0]?.signal.aborted).toBe(false);

    release(Response.json(PUG1515_RECORD));
    await expect(p2).resolves.toBe(true);
    expect(requests).toHaveLength(1);

    // Pre-aborted caller rejects immediately even when cached
    const alreadyAborted = new AbortController();
    alreadyAborted.abort(abortReason);
    await expect(
      svc.readStationObservedDst('PUG1515', createMockContext({ signal: alreadyAborted.signal })),
    ).rejects.toBe(abortReason);

    // Sole caller cancelling aborts the upstream load and does not cache failure
    const solo = new AbortController();
    const p3 = svc.readStationObservedDst('ACT4176', createMockContext({ signal: solo.signal }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });

  it('URL-encodes applicationId on gaugeRemovalDate details.json requests', async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    initCoopsService(null as any, null as any, { applicationId: 'my app/1.0' });
    const http = installCoopsFake((endpoint) => {
      if (endpoint === 'details') {
        return Response.json({ id: '1611347', removed: '1995-05-17 23:00:00' });
      }
      return Response.json({ stations: [] });
    });
    onTestFinished(() => http.restore());

    await getCoopsService().lookupGauge('1611347', createMockContext());
    const detailsCalls = callsTo(http, 'details');
    expect(detailsCalls).toHaveLength(1);
    expect(detailsCalls[0]!.searchParams.get('application')).toBe('my app/1.0');
  });
});

describe('CoopsService.readStationRecord (#76)', () => {
  const loadFixture = (name: string) =>
    JSON.parse(
      readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8'),
    ) as Record<string, unknown>;

  const NIAGARA = loadFixture('mdapi-station-9063007.json');
  const ST_HELENS = loadFixture('mdapi-station-9439201.json');
  const GRAND_ISLE = loadFixture('mdapi-station-8761724.json');

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('requests expand=floodlevels,datums,disclaimers without notices, parses epoch and station disclaimers only', async () => {
    const http = installCoopsFake((_endpoint, url) => {
      if (url.pathname.endsWith('/9063007.json')) return Response.json(NIAGARA);
      if (url.pathname.endsWith('/9439201.json')) return Response.json(ST_HELENS);
      return Response.json(GRAND_ISLE);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const niagara = await svc.readStationRecord('9063007', createMockContext());
    expect(niagara).toMatchObject({
      kind: 'read',
      data: {
        datumEpoch: null,
        disclaimers: [
          'Water Level data from this station not to be used for navigation. For more information please contact CO-OPS User Services (mailto:tide.predictions@noaa.gov).',
        ],
        greatLakes: true,
        observedst: true,
      },
    });

    // 9439201 carries the same disclaimer in stations[0].disclaimers and datums.disclaimers —
    // only stations[0].disclaimers.disclaimers[] is read, so it appears once.
    const stHelens = await svc.readStationRecord('9439201', createMockContext());
    expect(stHelens.kind).toBe('read');
    if (stHelens.kind === 'read') {
      expect(stHelens.data.datumEpoch).toBe('1983-2001');
      expect(stHelens.data.disclaimers).toHaveLength(1);
      expect(stHelens.data.disclaimers[0]).toContain(
        'Columbia River Datum (CRD) (https://tidesandcurrents.noaa.gov/crd.html)',
      );
    }

    const grandIsle = await svc.readStationRecord('8761724', createMockContext());
    expect(grandIsle).toMatchObject({
      kind: 'read',
      data: { datumEpoch: '2012-2016', disclaimers: [] },
    });

    const stationCalls = callsTo(http, 'station');
    expect(stationCalls).toHaveLength(3);
    expect(stationCalls[0]!.searchParams.get('expand')).toBe('floodlevels,datums,disclaimers');
    expect(stationCalls[0]!.searchParams.get('units')).toBe('metric');
    expect(stationCalls[0]!.searchParams.get('application')).toBe('test');
  });

  it('shares concurrent in-flight loads, isolates one caller abort, and aborts upstream when all callers cancel', async () => {
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'station',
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
    const p1 = svc.readStationRecord('9439201', createMockContext({ signal: leaving.signal }));
    const p2 = svc.readStationRecord('9439201', createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(requests[0]?.signal.aborted).toBe(false);

    release(Response.json(ST_HELENS));
    const joined = await p2;
    expect(joined.kind).toBe('read');
    expect(requests).toHaveLength(1);

    const solo = new AbortController();
    const p3 = svc.readStationRecord('8761724', createMockContext({ signal: solo.signal }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });
});

describe('CoopsService.readTopTenWaterLevels (#77)', () => {
  const readFixtureText = (name: string) =>
    readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');

  const GRAND_ISLE = readFixtureText('topten-8761724-metric-MLLW.json');
  const SEATTLE_MLLW = readFixtureText('topten-9447130-english-MLLW.json');
  const SEATTLE_NAVD = readFixtureText('topten-9447130-english-NAVD.json');
  const BUFFALO_MLLW = readFixtureText('topten-9063020-english-MLLW.json');
  const ST_HELENS_CRD = readFixtureText('topten-9439201-english-CRD.json');
  const LONG_BEACH_EMPTY = readFixtureText('topten-9410678-english-MLLW.json');

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('fetches dpapi product.json with expected query params and caches per (station_id, datum, units) for 6 hours', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    const http = installCoopsFake((endpoint, url) => {
      if (endpoint !== 'topten') throw new Error(`Unexpected ${endpoint}: ${url}`);
      const station = url.searchParams.get('station');
      const datum = url.searchParams.get('datum');
      if (station === '8761724') return new Response(GRAND_ISLE);
      if (station === '9447130' && datum === 'NAVD') return new Response(SEATTLE_NAVD);
      return new Response(SEATTLE_MLLW);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const first = await svc.readTopTenWaterLevels('8761724', 'MLLW', 'metric', createMockContext());
    expect(first.kind).toBe('ok');
    if (first.kind === 'ok') {
      expect(first.entries[0]).toEqual({
        date: '1965-09-09',
        time: '00:00',
        value: 1.874,
        event: 'Hurricane Betsy',
        source: 'Inferred Water Level',
      });
    }

    // Same key hits cache
    await svc.readTopTenWaterLevels('8761724', 'MLLW', 'metric', createMockContext());
    expect(callsTo(http, 'topten')).toHaveLength(1);
    const firstUrl = callsTo(http, 'topten')[0]!;
    expect(Object.fromEntries(firstUrl.searchParams)).toEqual({
      name: 'toptenwaterlevels',
      station: '8761724',
      units: 'metric',
      datum: 'MLLW',
      application: 'test',
    });

    // Different station or datum gets its own cache key
    const seattleMllw = await svc.readTopTenWaterLevels(
      '9447130',
      'MLLW',
      'english',
      createMockContext(),
    );
    const seattleNavd = await svc.readTopTenWaterLevels(
      '9447130',
      'NAVD',
      'english',
      createMockContext(),
    );
    expect(seattleMllw.kind === 'ok' && seattleMllw.entries[0]?.value).toBe(15.12);
    expect(seattleNavd.kind === 'ok' && seattleNavd.entries[0]?.value).toBe(12.77);
    expect(callsTo(http, 'topten')).toHaveLength(3);

    // Expires after 6 hours
    vi.setSystemTime(start + 6 * 60 * 60 * 1000 - 1);
    await svc.readTopTenWaterLevels('8761724', 'MLLW', 'metric', createMockContext());
    expect(callsTo(http, 'topten')).toHaveLength(3);

    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.readTopTenWaterLevels('8761724', 'MLLW', 'metric', createMockContext());
    expect(callsTo(http, 'topten')).toHaveLength(4);
  });

  it('caches deterministic unsupported_datum, empty, and mismatch outcomes per key', async () => {
    const http = installCoopsFake((_endpoint, url) => {
      const station = url.searchParams.get('station');
      if (station === '9439201') return new Response(ST_HELENS_CRD);
      if (station === '9410678') return new Response(LONG_BEACH_EMPTY);
      return new Response(BUFFALO_MLLW);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    expect(
      await svc.readTopTenWaterLevels('9439201', 'CRD', 'english', createMockContext()),
    ).toEqual({ kind: 'unsupported_datum' });
    expect(
      await svc.readTopTenWaterLevels('9439201', 'CRD', 'english', createMockContext()),
    ).toEqual({ kind: 'unsupported_datum' });

    expect(
      await svc.readTopTenWaterLevels('9410678', 'MLLW', 'english', createMockContext()),
    ).toEqual({ kind: 'empty' });
    expect(
      await svc.readTopTenWaterLevels('9410678', 'MLLW', 'english', createMockContext()),
    ).toEqual({ kind: 'empty' });

    expect(
      await svc.readTopTenWaterLevels('9063020', 'MLLW', 'english', createMockContext()),
    ).toEqual({ kind: 'mismatch', field: 'datum', expected: 'MLLW', received: 'IGLD' });
    expect(
      await svc.readTopTenWaterLevels('9063020', 'MLLW', 'english', createMockContext()),
    ).toEqual({ kind: 'mismatch', field: 'datum', expected: 'MLLW', received: 'IGLD' });

    expect(callsTo(http, 'topten')).toHaveLength(3);
  });

  it.each([
    ['HTTP 503', () => new Response('down', { status: 503 }), false],
    ['HTTP 403', () => new Response('{"message":"Forbidden"}', { status: 403 }), true],
    ['HTML page', () => new Response('<!DOCTYPE html><html><body>down</body></html>'), false],
    ['invalid JSON', () => new Response('<<bad>>'), false],
    ['malformed envelope', () => Response.json({ unexpected: true }), false],
  ])(
    'returns failed (throttled=%s) on %s without caching or retrying',
    async (_label, respond, throttled) => {
      const http = installCoopsFake(() => respond());
      onTestFinished(() => http.restore());

      const svc = getCoopsService();
      expect(
        await svc.readTopTenWaterLevels('9447130', 'MLLW', 'english', createMockContext()),
      ).toEqual({ kind: 'failed', throttled });
      expect(
        await svc.readTopTenWaterLevels('9447130', 'MLLW', 'english', createMockContext()),
      ).toEqual({ kind: 'failed', throttled });
      expect(callsTo(http, 'topten')).toHaveLength(2);
    },
  );

  it('times out after 5 seconds without retrying, shares concurrent loads, and isolates caller aborts', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const requests: Request[] = [];
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'topten',
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((_resolve, reject) => {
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
    const pending = svc.readTopTenWaterLevels('9447130', 'MLLW', 'english', createMockContext());
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ kind: 'failed', throttled: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it('shares concurrent in-flight loads and isolates single-caller cancellation', async () => {
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'topten',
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
    const p1 = svc.readTopTenWaterLevels(
      '9447130',
      'MLLW',
      'english',
      createMockContext({ signal: leaving.signal }),
    );
    const p2 = svc.readTopTenWaterLevels('9447130', 'MLLW', 'english', createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(requests[0]?.signal.aborted).toBe(false);

    release(new Response(SEATTLE_MLLW));
    const joined = await p2;
    expect(joined.kind).toBe('ok');
    expect(requests).toHaveLength(1);

    const solo = new AbortController();
    const p3 = svc.readTopTenWaterLevels(
      '8761724',
      'MLLW',
      'metric',
      createMockContext({ signal: solo.signal }),
    );
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });
});

describe('CoopsService observed current meters (#79)', () => {
  const readFixtureText = (name: string) =>
    readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');

  const CB_OBSERVED = readFixtureText('currents-cb0102-bin4-english-gmt.json');
  const PUG_OBSERVED = readFixtureText('currents-PUG1701-bin33-20170501.json');
  const MDAPI_CB = readFixtureText('mdapi-cb0102-expanded.json');
  const MDAPI_ACT = readFixtureText('mdapi-ACT4176-expanded.json');
  const CURRENTS_CATALOG = readFixtureText('coops-currents.json');

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('fetches product=currents, sanitizes literal "null" metadata.name, and classifies observed error bodies', async () => {
    const responses: Record<string, Response> = {
      cb0102: new Response(CB_OBSERVED, { headers: { 'content-type': 'application/json' } }),
      PUG1701: new Response(PUG_OBSERVED, { headers: { 'content-type': 'application/json' } }),
      BADBIN: new Response(readFixtureText('currents-cb0102-bin999.json'), { status: 400 }),
      NOBIN: new Response(readFixtureText('currents-PUG1701-nobin.json'), { status: 400 }),
      INVALID: new Response(readFixtureText('currents-zz9999.json'), { status: 400 }),
    };

    const http = installCoopsFake((_endpoint, url) => {
      const station = url.searchParams.get('station') ?? '';
      return responses[station]!.clone();
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const cb = await svc.fetchObservedCurrents(
      {
        station: 'cb0102',
        begin_date: '20261226',
        end_date: '20261226',
        time_zone: 'gmt',
        units: 'english',
      },
      createMockContext(),
    );
    expect(cb.stationName).toBe('Cape Henry LB 2CH');
    expect(cb.data).toHaveLength(239);
    expect(callsTo(http, 'data')[0]!.searchParams.get('product')).toBe('currents');
    expect(callsTo(http, 'data')[0]!.searchParams.has('bin')).toBe(false);

    const pug = await svc.fetchObservedCurrents(
      {
        station: 'PUG1701',
        begin_date: '20170501',
        end_date: '20170501',
        time_zone: 'gmt',
        units: 'english',
        bin: 33,
      },
      createMockContext(),
    );
    expect(pug.stationName).toBeUndefined();
    expect(pug.data).toHaveLength(240);
    expect(callsTo(http, 'data')[1]!.searchParams.get('bin')).toBe('33');

    await expect(
      svc.fetchObservedCurrents(
        {
          station: 'BADBIN',
          begin_date: '20261226',
          end_date: '20261226',
          time_zone: 'gmt',
          units: 'english',
          bin: 999,
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ coopsReason: 'bin_unavailable' });

    await expect(
      svc.fetchObservedCurrents(
        {
          station: 'NOBIN',
          begin_date: '20170501',
          end_date: '20170501',
          time_zone: 'gmt',
          units: 'english',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ coopsReason: 'bin_required' });

    await expect(
      svc.fetchObservedCurrents(
        {
          station: 'INVALID',
          begin_date: '20261226',
          end_date: '20261226',
          time_zone: 'gmt',
          units: 'english',
        },
        createMockContext(),
      ),
    ).rejects.toMatchObject({ coopsReason: 'station_error' });
  });

  it('caches readCurrentMeterMetadata for 6h, leaves operational failures uncached, and feeds cachedStationObservedDst', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    let failCount = 0;
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint === 'catalog' && url.searchParams.get('type') === 'currents') {
        return new Response(CURRENTS_CATALOG, { headers: { 'content-type': 'application/json' } });
      }
      if (endpoint === 'station' && url.pathname.endsWith('/cb0102.json')) {
        return new Response(MDAPI_CB, { headers: { 'content-type': 'application/json' } });
      }
      if (endpoint === 'station' && url.pathname.endsWith('/ACT4176.json')) {
        return new Response(MDAPI_ACT, { headers: { 'content-type': 'application/json' } });
      }
      if (endpoint === 'station' && url.pathname.endsWith('/FAIL01.json')) {
        failCount += 1;
        return new Response('down', { status: 503 });
      }
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const first = await svc.readCurrentMeterMetadata('cb0102', createMockContext());
    expect(first).toMatchObject({
      kind: 'read',
      data: { hasCurrentMeter: true, realTimeBin: 4, observedst: true },
    });
    const second = await svc.readCurrentMeterMetadata('CB0102', createMockContext());
    expect(second.kind).toBe('read');
    expect(callsTo(http, 'station')).toHaveLength(1);
    expect(callsTo(http, 'station')[0]!.searchParams.get('expand')).toBe('deployments,bins');

    // cachedStationObservedDst reuses currentMeterCache at 0 requests.
    expect(svc.cachedStationObservedDst('cb0102')).toBe(true);

    // ACT4176 confirms hasCurrentMeter: false.
    const act = await svc.readCurrentMeterMetadata('ACT4176', createMockContext());
    expect(act).toMatchObject({ kind: 'read', data: { hasCurrentMeter: false } });

    // Failures are never cached.
    expect(await svc.readCurrentMeterMetadata('FAIL01', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.readCurrentMeterMetadata('FAIL01', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(failCount).toBe(2);

    // getStations('currents') feeds cachedStationObservedDst for meter stations at 0 station calls.
    const meters = await svc.getStations('currents', createMockContext());
    expect(meters).toHaveLength(84);
    expect(svc.cachedStationObservedDst('mi0101')).toBe(true);

    // Cache expires after 6 hours.
    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.readCurrentMeterMetadata('cb0102', createMockContext());
    expect(callsTo(http, 'station')).toHaveLength(5);
  });

  it('bounds readCurrentMeterMetadata to 5s, shares in-flight loads, and isolates caller cancellation', async () => {
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'station',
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
    const p1 = svc.readCurrentMeterMetadata(
      'cb0102',
      createMockContext({ signal: leaving.signal }),
    );
    const p2 = svc.readCurrentMeterMetadata('cb0102', createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(requests[0]?.signal.aborted).toBe(false);

    release(new Response(MDAPI_CB, { headers: { 'content-type': 'application/json' } }));
    await expect(p2).resolves.toMatchObject({ kind: 'read', data: { id: 'cb0102' } });
    expect(requests).toHaveLength(1);

    const solo = new AbortController();
    const p3 = svc.readCurrentMeterMetadata('PUG1701', createMockContext({ signal: solo.signal }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });

  it('times out readCurrentMeterMetadata after 5 seconds without retrying', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const requests: Request[] = [];
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'station',
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), {
              once: true,
            });
          });
        },
      },
    ]);
    http.install();
    onTestFinished(() => http.restore());

    const pending = getCoopsService().readCurrentMeterMetadata('cb0102', createMockContext());
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toEqual({ kind: 'failed', throttled: false });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.signal.aborted).toBe(true);
  });
});

describe('CoopsService High Tide Flooding (#78)', () => {
  const readFixtureText = (name: string) =>
    readFileSync(new URL(`../../fixtures/coops/${name}`, import.meta.url), 'utf8');

  const SEATTLE_ANNUAL = readFixtureText('htf-annual-9447130.json');
  const SEATTLE_OUTLOOK = readFixtureText('htf-outlook-9447130.json');
  const SEATTLE_PROJECTIONS = readFixtureText('htf-projection-9447130.json');
  const BUFFALO_OUTLOOK = readFixtureText('htf-outlook-9063020.json');
  const BUFFALO_PROJECTION_500 = readFixtureText('htf-projection-9063020.html');

  beforeEach(() => {
    vi.restoreAllMocks();
    setup();
  });

  it('caches fetchAnnualFloodCounts for 6h (case-insensitive), retries transient 503, and maps 403 to upstream_throttled without retry or caching', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    let flakyAttempts = 0;
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint !== 'htf_annual') throw new Error(`Unexpected ${endpoint}: ${url}`);
      const station = url.searchParams.get('station');
      if (station === '9447130') return new Response(SEATTLE_ANNUAL);
      if (station === '8665530') {
        flakyAttempts += 1;
        if (flakyAttempts === 1) return new Response('temporary outage', { status: 503 });
        return new Response(readFixtureText('htf-annual-8665530.json'));
      }
      if (station === '4030001') {
        return new Response('{"message":"Forbidden"}', { status: 403 });
      }
      throw new Error(`Unexpected station: ${station}`);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();
    const first = await svc.fetchAnnualFloodCounts('9447130', createMockContext());
    expect(first.rows).toHaveLength(107);
    await svc.fetchAnnualFloodCounts('9447130', createMockContext());
    expect(callsTo(http, 'htf_annual')).toHaveLength(1);
    expect(Object.fromEntries(callsTo(http, 'htf_annual')[0]!.searchParams)).toEqual({
      station: '9447130',
      application: 'test',
    });

    // Expires at 6 hours
    vi.setSystemTime(start + 6 * 60 * 60 * 1000 - 1);
    await svc.fetchAnnualFloodCounts('9447130', createMockContext());
    expect(callsTo(http, 'htf_annual')).toHaveLength(1);

    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.fetchAnnualFloodCounts('9447130', createMockContext());
    expect(callsTo(http, 'htf_annual')).toHaveLength(2);

    // Transient 503 retried once via fake timer backoff and succeeds
    const retryPending = svc.fetchAnnualFloodCounts('8665530', createMockContext());
    await vi.advanceTimersByTimeAsync(2_000);
    const retried = await retryPending;
    expect(retried.stationName).toBe('Charleston, SC');
    expect(flakyAttempts).toBe(2);

    // HTTP 403 is never retried and never cached
    const countBefore403 = callsTo(http, 'htf_annual').length;
    await expect(svc.fetchAnnualFloodCounts('4030001', createMockContext())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RateLimited,
      data: { reason: 'upstream_throttled', retryable: true, status: 403 },
    });
    expect(callsTo(http, 'htf_annual')).toHaveLength(countBefore403 + 1);

    await expect(svc.fetchAnnualFloodCounts('4030001', createMockContext())).rejects.toMatchObject({
      data: { reason: 'upstream_throttled' },
    });
    expect(callsTo(http, 'htf_annual')).toHaveLength(countBefore403 + 2);
  });

  it('shares in-flight fetchAnnualFloodCounts across concurrent callers, isolates single-caller abort, and aborts upstream when sole caller cancels', async () => {
    const requests: Request[] = [];
    let release!: (response: Response) => void;
    const http = createFetchMock([
      {
        match: (request) => coopsEndpoint(request.url) === 'htf_annual',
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
    const p1 = svc.fetchAnnualFloodCounts('9447130', createMockContext({ signal: leaving.signal }));
    const p2 = svc.fetchAnnualFloodCounts('9447130', createMockContext());
    await vi.waitFor(() => expect(requests).toHaveLength(1));

    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    leaving.abort(abortReason);
    await expect(p1).rejects.toBe(abortReason);
    expect(requests[0]?.signal.aborted).toBe(false);

    release(new Response(SEATTLE_ANNUAL));
    await expect(p2).resolves.toMatchObject({ stationName: 'Seattle, WA' });
    expect(requests).toHaveLength(1);

    // Pre-aborted caller rejects immediately even on warm cache
    const preAborted = new AbortController();
    preAborted.abort(abortReason);
    await expect(
      svc.fetchAnnualFloodCounts('9447130', createMockContext({ signal: preAborted.signal })),
    ).rejects.toBe(abortReason);

    // Sole caller cancelling aborts upstream fetch
    const solo = new AbortController();
    const p3 = svc.fetchAnnualFloodCounts('8665530', createMockContext({ signal: solo.signal }));
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    solo.abort(abortReason);
    await expect(p3).rejects.toBe(abortReason);
    expect(requests[1]?.signal.aborted).toBe(true);
  });

  it('caches readHtfAnnualOutlook and readHtfDecadalProjections for 6h and leaves failures (500 HTML, 403, invalid JSON) uncached without retry', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const start = new Date('2026-12-28T00:00:00Z').getTime();
    vi.setSystemTime(start);

    const http = installCoopsFake((endpoint, url) => {
      const station = url.searchParams.get('station');
      if (endpoint === 'htf_outlook') {
        if (station === '9447130') return new Response(SEATTLE_OUTLOOK);
        if (station === '9063020') return new Response(BUFFALO_OUTLOOK);
        if (station === '4030001') return new Response('{"message":"Forbidden"}', { status: 403 });
        return new Response('<<bad>>');
      }
      if (endpoint === 'htf_projections') {
        if (station === '9447130') return new Response(SEATTLE_PROJECTIONS);
        if (station === '9063020')
          return new Response(BUFFALO_PROJECTION_500, {
            status: 500,
            headers: { 'content-type': 'text/html' },
          });
        if (station === '4030001') return new Response('{"message":"Forbidden"}', { status: 403 });
        return Response.json({ count: 0, stnId: station, DecadalProjection: [] });
      }
      throw new Error(`Unexpected ${endpoint}: ${url}`);
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();

    // Outlook ok + empty cached 6h
    expect(await svc.readHtfAnnualOutlook('9447130', createMockContext())).toMatchObject({
      kind: 'ok',
      outlook: { met_year: 2026, low_days: 3, high_days: 8 },
    });
    await svc.readHtfAnnualOutlook('9447130', createMockContext());
    expect(await svc.readHtfAnnualOutlook('9063020', createMockContext())).toEqual({
      kind: 'empty',
    });
    await svc.readHtfAnnualOutlook('9063020', createMockContext());
    expect(callsTo(http, 'htf_outlook')).toHaveLength(2);

    // Outlook 403 and invalid JSON uncached, never retried
    expect(await svc.readHtfAnnualOutlook('4030001', createMockContext())).toEqual({
      kind: 'failed',
      throttled: true,
    });
    expect(await svc.readHtfAnnualOutlook('4030001', createMockContext())).toEqual({
      kind: 'failed',
      throttled: true,
    });
    expect(await svc.readHtfAnnualOutlook('9990001', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(callsTo(http, 'htf_outlook')).toHaveLength(5);

    // Projections ok + empty cached 6h; 500 HTML + 403 uncached
    const proj = await svc.readHtfDecadalProjections('9447130', createMockContext());
    expect(proj.kind === 'ok' && proj.projections).toHaveLength(27);
    await svc.readHtfDecadalProjections('9447130', createMockContext());
    expect(await svc.readHtfDecadalProjections('1111111', createMockContext())).toEqual({
      kind: 'empty',
    });
    await svc.readHtfDecadalProjections('1111111', createMockContext());
    expect(callsTo(http, 'htf_projections')).toHaveLength(2);

    expect(await svc.readHtfDecadalProjections('9063020', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.readHtfDecadalProjections('9063020', createMockContext())).toEqual({
      kind: 'failed',
      throttled: false,
    });
    expect(await svc.readHtfDecadalProjections('4030001', createMockContext())).toEqual({
      kind: 'failed',
      throttled: true,
    });
    expect(callsTo(http, 'htf_projections')).toHaveLength(5);

    // Expires at 6 hours
    vi.setSystemTime(start + 6 * 60 * 60 * 1000);
    await svc.readHtfAnnualOutlook('9447130', createMockContext());
    await svc.readHtfDecadalProjections('9447130', createMockContext());
    expect(callsTo(http, 'htf_outlook')).toHaveLength(6);
    expect(callsTo(http, 'htf_projections')).toHaveLength(6);
  });

  it('bounds optional outlook and projections reads to 5s without retrying and isolates caller cancellation', async () => {
    vi.useFakeTimers();
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const requests: Request[] = [];
    const http = createFetchMock([
      {
        match: (request) => {
          const ep = coopsEndpoint(request.url);
          return ep === 'htf_outlook' || ep === 'htf_projections';
        },
        respond: (request) => {
          requests.push(request);
          return new Promise<Response>((_resolve, reject) => {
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
    const pOutlook = svc.readHtfAnnualOutlook('9447130', createMockContext());
    const pProj = svc.readHtfDecadalProjections('9447130', createMockContext());

    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pOutlook).resolves.toEqual({ kind: 'failed', throttled: false });
    await expect(pProj).resolves.toEqual({ kind: 'failed', throttled: false });
    expect(requests).toHaveLength(2);
    expect(requests.every((r) => r.signal.aborted)).toBe(true);
  });

  it('checkFloodStationCatalogs short-circuits on match, distinguishes not_found from unknown, and propagates abort', async () => {
    const http = installCoopsFake((endpoint, url) => {
      if (endpoint !== 'catalog') throw new Error(`Unexpected ${endpoint}: ${url}`);
      const type = url.searchParams.get('type');
      if (type === 'waterlevels') {
        return Response.json({
          stations: [{ id: '9063020', name: 'Buffalo', lat: 42.88, lng: -78.89 }],
        });
      }
      if (type === 'historicwl') {
        return Response.json({
          stations: [{ id: '1611347', name: 'Port Allen', lat: 21.9, lng: -159.6 }],
        });
      }
      if (type === 'tidepredictions') {
        return Response.json({
          stations: [{ id: 'TWC1165', name: 'Peavine Pass', lat: 48.6, lng: -122.8 }],
        });
      }
      return Response.json({ stations: [] });
    });
    onTestFinished(() => http.restore());

    const svc = getCoopsService();

    // Active waterlevels gauge hits on first catalog (1 call total)
    expect(await svc.checkFloodStationCatalogs('9063020', createMockContext())).toBe('known');
    expect(callsTo(http, 'catalog').map((u) => u.searchParams.get('type'))).toEqual([
      'waterlevels',
    ]);

    // Case-insensitive hit on tidepredictions checks waterlevels (cached), historicwl, tidepredictions
    expect(await svc.checkFloodStationCatalogs('twc1165', createMockContext())).toBe('known');
    expect(callsTo(http, 'catalog').map((u) => u.searchParams.get('type'))).toEqual([
      'waterlevels',
      'historicwl',
      'tidepredictions',
    ]);

    // Unknown ID confirmed absent from all three (0 extra calls because all 3 cached)
    expect(await svc.checkFloodStationCatalogs('9999999', createMockContext())).toBe('not_found');
    expect(callsTo(http, 'catalog')).toHaveLength(3);

    // Unavailable catalog yields 'unknown' rather than 'not_found' (non-retryable 404)
    setup();
    http.restore();
    const flaky = installCoopsFake((endpoint, url) => {
      if (endpoint === 'catalog' && url.searchParams.get('type') === 'historicwl') {
        return new Response('unavailable', { status: 404 });
      }
      return Response.json({ stations: [] });
    });
    onTestFinished(() => flaky.restore());

    expect(await getCoopsService().checkFloodStationCatalogs('9999999', createMockContext())).toBe(
      'unknown',
    );

    // Caller cancellation propagates untouched
    setup();
    flaky.restore();
    const abortReason = new DOMException('Caller cancelled', 'AbortError');
    const aborted = new AbortController();
    aborted.abort(abortReason);
    await expect(
      getCoopsService().checkFloodStationCatalogs(
        '9999999',
        createMockContext({ signal: aborted.signal }),
      ),
    ).rejects.toBe(abortReason);
  });
});
