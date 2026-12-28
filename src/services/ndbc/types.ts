/**
 * @fileoverview Type definitions for the NDBC (National Data Buoy Center) service.
 * @module services/ndbc/types
 */

/** A station from the NDBC active stations XML. */
export interface NdbcStation {
  /** Whether station reports current observations */
  hasCurrents: boolean;
  /** Whether station reports meteorological observations */
  hasMet: boolean;
  /** Whether the station reports sub-surface water-quality observations */
  hasWaterQuality: boolean;
  id: string;
  lat: number;
  lon: number;
  name: string;
  /** Owner/operator */
  owner?: string;
  /** NDBC station type (buoy, fixed, etc.) */
  type?: string;
}

/**
 * A single depth bin from an NDBC ADCP (`.adcp`) current profile.
 * Direction and speed are null when NDBC reported the literal `MM` for that
 * component; a bin is only emitted when its depth is present to anchor it.
 */
export interface NdbcCurrentBin {
  /** Bin depth below the surface in meters. */
  depthM: number;
  /** Direction the current flows toward, degrees true (0–360) — null if MM. */
  directionDeg: number | null;
  /** Current speed in cm/s — null if MM. */
  speedCmS: number | null;
}

/**
 * Parsed NDBC ADCP current profile — the most recent observation row from an
 * `<ID>.adcp` realtime file, resolved into an ordered list of depth bins.
 */
export interface NdbcCurrentProfile {
  /** Depth-binned current measurements, shallowest first (NDBC source order). */
  bins: NdbcCurrentBin[];
  /**
   * ISO 8601 UTC timestamp of the observation row. Always a valid instant: a row whose
   * five upstream time columns are malformed is skipped, and the parse fails outright
   * rather than emitting a fabricated current time or an unparseable string.
   */
  observedAt: string;
}

/**
 * A single depth reading from an NDBC oceanographic (`.ocean`) file — the
 * sub-surface water-column sensors at one measurement depth. Every sensor value
 * is null when NDBC reported the literal `MM` for that column; only the depth is
 * guaranteed, since a reading is emitted only when its depth is present to anchor it.
 */
export interface NdbcOceanReading {
  /** Chlorophyll concentration µg/l (CLCON) — null if MM. */
  chlorophyllUgL: number | null;
  /** Conductivity mS/cm (COND) — null if MM. */
  conductivityMsCm: number | null;
  /** Measurement depth below the surface in meters (DEPTH). */
  depthM: number;
  /** Dissolved-oxygen saturation percent (O2%) — null if MM. */
  oxygenPercent: number | null;
  /** Dissolved-oxygen concentration ppm (O2PPM) — null if MM. */
  oxygenPpm: number | null;
  /** pH, dimensionless (PH) — null if MM. */
  ph: number | null;
  /** Oxidation-reduction (redox) potential mV (EH) — null if MM. */
  redoxMv: number | null;
  /** Salinity psu (SAL) — null if MM. */
  salinityPsu: number | null;
  /** Turbidity FTU (TURB) — null if MM. */
  turbidityFtu: number | null;
  /** Water temperature °C (OTMP) — null if MM. */
  waterTempC: number | null;
}

/**
 * Parsed NDBC oceanographic observation — the readings sharing the most recent
 * timestamp in an `<ID>.ocean` realtime file. A station usually reports one depth
 * (a single reading), but some report several depths at the same time, so the
 * latest observation is an ordered list of per-depth readings.
 */
export interface NdbcOceanObservation {
  /**
   * ISO 8601 UTC timestamp of the observation. Always a valid instant: a row whose five
   * upstream time columns are malformed is skipped, and the parse fails outright rather
   * than emitting a fabricated current time or an unparseable string.
   */
  observedAt: string;
  /** Per-depth readings at the latest observation time, in NDBC source order. */
  readings: NdbcOceanReading[];
}

/** A column block of the realtime2 feed that NDBC writes on its own processing cycle. */
export type NdbcColumnGroup = 'atmosphere' | 'tide' | 'visibility' | 'water' | 'wave' | 'wind';

/** A column block whose values were read from a row older than the observation's `observedAt`. */
export interface NdbcStaleGroup {
  /** The column block the values came from. */
  group: NdbcColumnGroup;
  /** ISO 8601 UTC timestamp of the row this block's values were read from. */
  observedAt: string;
}

/**
 * The sensor values a realtime2 row carries, each null when it was not reported — the row
 * holds `MM` for it, or the file has no such column. The `PTDY` column is not among them.
 */
export interface NdbcSensorValues {
  /** Air temperature °C (ATMP). */
  airTempC: number | null;
  /** Average wave period seconds (APD). */
  averagePeriodSec: number | null;
  /** Dew point temperature °C (DEWP). */
  dewPointC: number | null;
  /** Dominant wave period seconds (DPD). */
  dominantPeriodSec: number | null;
  /** Wind gust m/s (GST). */
  gustSpeedMs: number | null;
  /** Mean wave direction degrees true (MWD). */
  meanWaveDirectionDeg: number | null;
  /** Atmospheric pressure hPa (PRES). */
  pressureHpa: number | null;
  /** Tide feet (TIDE) — NDBC writes it in feet whatever the other columns' units. */
  tideFt: number | null;
  /** Visibility nautical miles (VIS) — NDBC writes it in nautical miles whatever the others use. */
  visibilityNmi: number | null;
  /** Sea surface temperature °C (WTMP). */
  waterTempC: number | null;
  /** Significant wave height m (WVHT). */
  waveHeightM: number | null;
  /** Wind direction degrees true (WDIR). */
  windDirectionDeg: number | null;
  /** Wind speed m/s (WSPD). */
  windSpeedMs: number | null;
}

/**
 * One realtime2 data row as the file holds it: its own timestamp and its own sensor values,
 * null wherever that row wrote `MM`. Nothing is resolved from another row.
 */
export interface NdbcObservationRow extends NdbcSensorValues {
  /** ISO 8601 UTC timestamp of the row. Always a valid instant: a malformed row is skipped. */
  observedAt: string;
}

/**
 * Parsed NDBC realtime observation.
 * Sensor values are null when no row inside the look-back window reported one — either the
 * buoy wrote `MM` on the row its column block was resolved from, or the sensor is absent from
 * the file entirely. Each column block NDBC writes on its own processing cycle resolves from
 * the most recent row inside that window carrying it, and every field of the block is read
 * from that one row, so a value can be older than `observedAt`; the wave block reports its own
 * age as `wavesObservedAt`, and every block that resolved from an older row — wave included —
 * is listed in `staleGroups`.
 */
export interface NdbcObservation extends NdbcSensorValues {
  /**
   * True when the file holds a valid timestamped row older than the last of `recentRows` — more
   * rows remain after this page. False when the page reaches the oldest row in the file or when
   * the requested offset is at or past the end.
   */
  hasOlderRows: boolean;
  /**
   * ISO 8601 UTC timestamp of the newest data row. Always a valid instant: a row whose five
   * upstream time columns are malformed is skipped, and the parse fails outright rather than
   * emitting a fabricated current time or an unparseable string.
   */
  observedAt: string;
  /**
   * Valid timestamped rows from the file, newest first, starting at the requested `offset` up to
   * the requested `rowCount` — fewer when fewer remain, or empty when `offset` is at or past the
   * end. At offset 0, the first is the row `observedAt` names. Each carries only its own values,
   * so a block the observation resolved from an earlier row is null on any row that wrote `MM`.
   */
  recentRows: NdbcObservationRow[];
  /**
   * Total valid timestamped rows in the realtime file (malformed-timestamp rows skipped uncounted).
   * Present whenever paged (`rowCount > 1` or `offset > 0`); omitted for the unpaged single-row
   * read, which stops at the 90-minute look-back window without scanning the rest of the file.
   */
  rowsMatched?: number;
  /**
   * Every column block whose values were read from a row older than `observedAt`, with that
   * row's timestamp. Empty when every block resolved from the newest row. The wave block
   * appears here as well as in `wavesObservedAt`, so the list stays complete by mechanism.
   */
  staleGroups: NdbcStaleGroup[];
  /**
   * ISO 8601 UTC timestamp of the row the wave block was resolved from — can be older than
   * `observedAt`, since NDBC writes waves on a slower cycle than met rows. Null when no wave
   * sample exists inside the look-back window.
   */
  wavesObservedAt: string | null;
}
