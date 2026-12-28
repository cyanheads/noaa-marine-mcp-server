/**
 * @fileoverview Type definitions for the CO-OPS Tides & Currents service.
 * @module services/coops/types
 */

/** A station from the CO-OPS metadata API station list. */
export interface CoopsStation {
  /** Current-prediction depth bin number. Present on `currentpredictions` rows only, one row per bin. */
  currbin?: number;
  /**
   * Bin depth in FEET for `currentpredictions` rows — the catalog publishes one figure with
   * no unit switch, unlike the depth the data endpoint echoes. Null when CO-OPS publishes
   * none, which is usual where `depthType` is `U`.
   */
  depth?: number | null;
  /** CO-OPS depth-reference code as published: `B`, `S`, or `U`. `currentpredictions` rows only. */
  depthType?: string;
  /**
   * True on a Great Lakes station. `waterlevels` rows only, where CO-OPS marks 52 of 303 (2026-12-11). These
   * stations carry no tidal datum at all — `STND`, `IGLD`, and `LWD` are the planes that read
   * them — so the flag is what makes a datum rejection there recoverable without a second call.
   */
  greatlakes?: boolean;
  id: string;
  lat: number;
  lng: number;
  name: string;
  /**
   * Whether the station keeps daylight time. Published on `waterlevels`, `historicwl`, and
   * `currents` rows; read with `timezonecorr` (or `timezone_offset`) to place the station's
   * local date under `lst_ldt`.
   */
  observedst?: boolean;
  /**
   * The catalog's reference ID. A subordinate can list itself, which gives no separate reference.
   * `tidepredictions` rows only, and an empty string on a reference station.
   */
  reference_id?: string;
  /**
   * The state as the catalog publishes it, which is not always a state code: `currentpredictions`
   * rows omit it, some `tidepredictions` rows carry a blank, and a few `waterlevels` rows a name
   * (`United States of America`, `Bermuda`). Read a station's state through
   * `CoopsService.stationStates()`, which resolves it once per catalog refresh.
   */
  state?: string;
  /**
   * Standard-time UTC offset as a string (e.g. `"-5"`), published on `currents` rows instead of
   * `timezonecorr`.
   */
  timezone_offset?: string;
  /**
   * The station's standard-time offset from UTC in hours, −11 to +12 on the water-level
   * catalogs. Absent on `currentpredictions` and `currents` rows.
   */
  timezonecorr?: number;
  /**
   * Prediction-class code, decoded by `prediction-class.ts`. `tidepredictions` publishes
   * R and S; `currentpredictions` publishes H, S, and W. `waterlevels` has no `type` field.
   */
  type?: string;
}

/**
 * A tide/water-level data observation returned from the CO-OPS data endpoint. The four
 * water-level products answer with different subsets of these keys: `water_level` sends
 * `{t,v,s,f,q}`, `hourly_height` `{t,v,s,f}`, `high_low` `{t,v,ty,f}`, and `daily_mean`
 * `{t,v,f}` — so only `t` and `v` are always present.
 */
export interface CoopsDataRow {
  /**
   * Comma-separated processing/quality flags. Position 0 is `(I)` (`1` = inferred) on
   * `hourly_height`, `high_low`, `daily_mean`, and verified `water_level` (`q: "v"`).
   * On preliminary `water_level` (`q: "p"`), position 0 is an outlier sample count `(O)`,
   * not an inferred marker.
   */
  f?: string;
  /** Quality flag: p=preliminary, v=verified. Sent by the `water_level` product only. */
  q?: string;
  /** Standard deviation / sigma. Sent by the `water_level` and `hourly_height` products. */
  s?: string;
  /** ISO datetime string */
  t: string;
  /**
   * Observed-extreme classification on the `high_low` product: `HH` higher high, `H `
   * high, `L ` low, `LL` lower low. CO-OPS pads the single-letter values to two
   * characters with a trailing space.
   */
  ty?: string;
  /** Numeric value (water level in feet or metric equivalent) */
  v: string;
}

/**
 * A `monthly_mean` row: one station-month of tidal datums and extremes. Every value arrives as
 * a string, and CO-OPS sends an empty string for a value the station does not carry — at a
 * Great Lakes station only `highest`, `MSL`, and `lowest` are populated. Heights are relative
 * to the requested datum in the requested units; `HWI` and `LWI` are lunitidal intervals in
 * hours.
 */
export interface CoopsMonthlyMeanRow {
  DHQ?: string;
  DLQ?: string;
  DTL?: string;
  GT?: string;
  HWI?: string;
  highest?: string;
  /** CO-OPS's inferred-data code, e.g. `0`, `1`, or `11` — a code, not a boolean. */
  inferred: string;
  LWI?: string;
  lowest?: string;
  MHHW?: string;
  MHW?: string;
  MLLW?: string;
  MLW?: string;
  MN?: string;
  MSL?: string;
  MTL?: string;
  /** Month number, 1–12, unpadded. */
  month: string;
  year: string;
}

/** A tidal prediction row. */
export interface CoopsPredictionRow {
  t: string;
  /** Tide type: H=high, L=low (hilo interval only) */
  type?: string;
  v: string;
}

/**
 * Fields CO-OPS puts on every `currents_predictions` row, on both intervals.
 * `Bin` and `Depth` arrive as strings; the bearings and velocity arrive as JSON numbers.
 */
interface CoopsCurrentRowCommon {
  /** Depth bin number the row belongs to, as a string. */
  Bin?: string;
  /**
   * Bin depth in the units the request asked for — feet under `english`, meters under
   * `metric`. Null when CO-OPS publishes no depth for the bin.
   */
  Depth?: string | null;
  /** Station mean ebb direction, true bearing in degrees. Constant for the station, not an instantaneous heading. */
  meanEbbDir?: number;
  /** Station mean flood direction, true bearing in degrees. Constant for the station. */
  meanFloodDir?: number;
  /** Row datetime in the requested time zone. */
  Time: string;
  /**
   * Speed along the major axis, in knots under `english` and cm/s under `metric`.
   * Signed by flow sense: positive floods, negative ebbs, zero is slack water.
   */
  Velocity_Major?: number;
}

/** A max/slack event row, including when a subordinate bin answers a 6-minute request. */
export interface CoopsCurrentRow extends CoopsCurrentRowCommon {
  /** Event type: flood, ebb, slack */
  Type: string;
}

/**
 * A 6-minute current prediction row. CO-OPS sends neither `Type` nor `Direction` on these
 * rows — the flow sense is the sign of `Velocity_Major`, and the bearing it implies
 * is the station's `meanFloodDir` or `meanEbbDir`.
 */
export type CoopsCurrent6MinRow = CoopsCurrentRowCommon;

/**
 * One observed current reading returned by `datagetter?product=currents`. All fields arrive as
 * strings: `t` timestamp, `s` speed (knots under `english`, cm/s under `metric`), `d`
 * flow-toward direction in degrees true, and `b` depth bin number.
 */
export interface CoopsObservedCurrentRow {
  b?: string;
  d?: string;
  s?: string;
  t?: string;
}

/** CO-OPS data API error envelope shape. */
export interface CoopsErrorResponse {
  error: { message: string };
}

/** CO-OPS mdapi station list response. */
export interface CoopsStationListResponse {
  count?: number;
  stations: CoopsStation[];
}

/**
 * Supported CO-OPS station list types for the metadata endpoint. `currents` lists active PORTS
 * observed current meters; `waterlevels` lists the active gauges only; `historicwl` lists the
 * stations with a water-level record, retired gauges included (whose data the API serves for
 * their record years) and all but a few active ones. A station in neither water-level list has
 * never had a water-level gauge.
 */
export type CoopsStationType =
  'tidepredictions' | 'currentpredictions' | 'currents' | 'waterlevels' | 'historicwl';
