---
name: noaa-marine-guide
description: Gates and conventions for the noaa_marine_* tools (NOAA CO-OPS tides, currents, water levels, flood days; NDBC buoys). Covers station-to-tool routing, folded search limits, clock/DST and direction rules, cumulative flood-day counts, and out-of-scope asks (forecasts, warnings, pre-realtime buoy archives). Use when a marine answer takes more than one noaa_marine_* call.
license: Apache-2.0
metadata:
  author: cyanheads
  version: "1.6"
---

## Scope

Keyless. CO-OPS covers US coasts, territories, and the Great Lakes: tide and tidal-current predictions, observed CO-OPS current meters, observed water levels (plus opt-in top-ten historical peaks), verified monthly means, and annual high-tide flooding counts, outlooks, and projections. NDBC serves buoys and fixed stations: surface weather and waves (paged through the ~45-day realtime file), an ADCP current profile, or water-column sensors.

Reach elsewhere for:

- Forecasts of any kind (wind, waves, swell, weather) and marine warnings or advisories. Use a National Weather Service server for marine zone forecasts and alerts, and a marine wave-forecast server for swell at a coordinate.
- Buoy history older than the ~45-day NDBC realtime file. `noaa_marine_get_conditions` pages through that file at up to 1,000 rows per call with `offset` (or 24 rows when `NOAA_CONDITIONS_LEGACY_CAP=true`), and cannot read historical archives older than it; the other NDBC tools return only the latest measurement.
- Geocoding. Station search folds punctuation, apostrophes, and diacritics and matches folded words against station name prefixes, ID prefix, or exact 2-letter resolved state codes, but is not a geocoder and does not expand abbreviations (`Pt.` vs `Point`).

## Identifiers

| ID shape | Source | Read by |
|:--|:--|:--|
| Numeric (`9447130`), or alphanumeric tide ID (`TWC1165`) | CO-OPS tide or water-level station | `capabilities` decides: `tide` → tide predictions; `water_level` → water level, monthly means, and flood days |
| Alphanumeric (`PUG1515`, `cb0102`), plus a bin | CO-OPS current station or meter | `current` in `capabilities` → predicted currents (`bins[]`); `observed_currents: true` → active PORTS meter (`series: "observed"`; meter-only rows carry `capabilities: []` and omit `bins`); historical surveys also serve `series: "observed"` with an explicit `bin` |
| Mostly 5 chars (`46041`, `FRDW1`); some 7-digit | NDBC station | `capabilities` identifies candidate feeds: `met` → conditions; `current_profile` → current profile; `water_quality` → ocean observations (a flagged feed may be unavailable) |

- NDBC relays many CO-OPS gauges under its own ID, named `<7-digit CO-OPS ID> - <gauge>` (e.g. `FRDW1` is `9449880 - Friday Harbor, WA`). `noaa_marine_get_conditions` accepts either ID when a relay exists, returning the relay as `station_id` and the CO-OPS number as `coops_station_id`. Other NDBC tools take the NDBC ID only.
- Most tide stations are prediction-only: confirm `water_level` in `capabilities` for gauge observations. CO-OPS current-meter bins and defaults can differ from prediction `bins[]`.

## Gates

1. **`query` is not a geocoder and does not expand abbreviations.** Punctuation, apostrophes, and diacritics fold and 2-letter words match a CO-OPS station's resolved state code exactly, but `"Pt. Reyes"` misses `"Point Reyes"`, and places no station is named after return `total_found: 0`. Widen filters if the notice says they excluded matches; otherwise geocode and search by `latitude`/`longitude`. Any digitless `station_id` sent to a CO-OPS tool fails `station_name_given` before any upstream call.
2. **Observations need a gauge — and check disclaimers.** Confirm `water_level` in `capabilities` before calling `noaa_marine_get_water_level`, `noaa_marine_get_monthly_means`, or `noaa_marine_get_flood_days`. Never-gauged stations fail `no_gauge` (or `no_flood_days` on flood days, as do Great Lakes gauges); retired gauges may still serve history, and wholly post-removal requests fail `no_data` naming the removal date. Relay `station_disclaimers` when present on water-level or monthly-mean responses.
3. **Predictions carry no weather.** Storm surge and drawdown show up only in observations, as the residual against prediction. On `noaa_marine_get_water_level`, rows marked `inferred: true` (totaled page-independently in `inferred_count`) were inferred by CO-OPS rather than directly measured.
4. **Never call a passage safe.** Give predictions and the latest buoy reading separately with `observed_at`, `observation_age_minutes`, `waves_observed_at`, and any stale (>180 min) or older sensor-block notice, and send the user to NWS forecasts and warnings. When a coastal station reports no waves, search `noaa_marine_find_stations` with `source: "ndbc"` and `types: ["buoy"]` and pick a row whose `capabilities` include `met`. For consecutive-reading rules or recent buoy history, pass `limit` (up to 1,000, or 24 under `NOAA_CONDITIONS_LEGACY_CAP=true`) and `offset` to read `recent_observations` (each row holds only what that row reported; `null` is unreported, never filled from another row; `truncated: false` when no older rows remain; deduplicate stitched pages on `observed_at`).
5. **Put sources on one clock and guard autumn DST.** CO-OPS defaults to `lst_ldt`; NDBC is UTC, and `highest_water_levels` on `noaa_marine_get_water_level` is always GMT (`"00:00"` may mean an unknown peak time). Under `lst_ldt`, CO-OPS drops the first `01:00` hour on autumn clock-change days (the notice names the date on water-level, curve-prediction, and observed-current calls); pass `time_zone: "gmt"` for an unambiguous timeline or when comparing with NDBC.
6. **Space out CO-OPS calls.** Bursts from one address trigger HTTP 403 for about two minutes (`upstream_throttled`). Run multi-station CO-OPS surveys serially and wait out a throttle before retrying.
7. **Never sum flood-day severities.** On `noaa_marine_get_flood_days`, `minor_days`, `moderate_days`, and `major_days` (and decadal `projections`) are cumulative and overlapping — a major flood day is also counted in moderate and minor. Keep `null` values as missing, never zero.

## Conventions

- **Direction.** NDBC `wind_direction_deg` and `mean_wave_direction_deg` blow/come **from**. Both `noaa_marine_get_current_profile` and observed CO-OPS current meters (`noaa_marine_get_currents` with `series: "observed"`) flow **toward**.
- **Wave height.** `wave_height_m` is significant wave height (mean of the highest third in a 20-minute sample); individual waves run higher. `dominant_period_sec` carries the peak energy.
- **Units.** NDBC units are fixed per field (m, m/s, hPa, °C; cm/s on ADCP; exceptions `tide_ft`, `visibility_nmi`). CO-OPS follows `units`, where `metric` currents are cm/s, not m/s. Convert to one system before presenting: 1 kn = 51.44 cm/s, 1 m/s = 1.944 kn, 1 m = 3.281 ft.
- **Datums.** MLLW is chart datum (charted depth + height; minus tides sit below chart). Request MHHW for flooding; `noaa_marine_get_water_level` returns `flood_thresholds` (`nos_*`, `nws_*`, `action`) on the requested datum and units (request `STND` if datums do not place the requested plane). `datum_epoch` reports the tidal datum epoch on the six tidal datums (`MLLW`, `MLW`, `MSL`, `MTL`, `MHW`, `MHHW`) and is omitted on `NAVD`, `STND`, `IGLD`, `LWD`, and `CRD`.

## Workflows

**Trip plan at a named harbor.** Geocode the harbor (Gate 1), then run one proximity search per need:

1. `types: ["tide"]` → `noaa_marine_get_tide_predictions` (`hilo` for extremes; for curves, check `prediction_class` — `reference` serves `hourly`/`6min`, while a `subordinate` needs its distinct `reference_id` or a nearby `reference` station).
2. `types: ["current"]` → `noaa_marine_get_currents` (`MAX_SLACK`).
3. `source: "ndbc"`, `types: ["buoy"]` (picking a row with `met` in `capabilities` for waves) → `noaa_marine_get_conditions`.

Present everything on one clock (Gate 5) and in one unit system.

**Slack water or a bar crossing.** On `MAX_SLACK`, a slack event marks the instant of slack (speed absent or a small residual). To judge how long the current stays weak, read `6min` for a harmonic bin; if CO-OPS returns `events[]`, empty `predictions[]`, and a notice, those rows cannot establish slack duration. Pair with the nearest buoy's waves and apply Gate 4.

**Storm surge and historical peaks.** Pick a `water_level` gauge (Gate 2) and call `noaa_marine_get_water_level` at `6min` (current/recent storms) or `hourly` (verified archives) for `residual_summary` (`max_surge`, `max_drawdown`) and `observed_extremes`. Request MHHW to read heights above typical high tide and compare `observed_extremes.max` against `flood_thresholds`. Check `station_disclaimers`, note any `inferred: true` / `inferred_count` rows, and pass `include_records: true` to compare against `highest_water_levels` (times always GMT; `"00:00"` may mean unknown peak time).

**Long-term sea level and high-tide flooding.** Call `noaa_marine_get_monthly_means` over decades (raise `limit` up to 1,000) and read `noaa_trend` in its own `trend_units` label (never convert between unit systems), alongside `datum_epoch` and `station_disclaimers`. For coastal flooding frequency, call `noaa_marine_get_flood_days` for annual counts (Gate 7; NOAA processes annual counts ~2 months behind, so partial processed years carry `year_to_date: true` and `through_month`, and `percent_complete` covers processed months only), the latest May–April meteorological-year `outlook`, and opt-in decadal `projections`.

**Currents at depth and observed meters.** For predicted timing at depth, call `noaa_marine_get_currents` (`series: "predicted"`) with a `bin` from `bins[]` (depths in feet on search). For measured CO-OPS currents, find active meters with `source: "coops"` (omitting `types`) and pick a row carrying `observed_currents: true` (or use a historical Survey station ID with an explicit `bin`), then call `noaa_marine_get_currents` with `series: "observed"`; meter bins and defaults can differ from prediction `bins[]`, `depth` is `null` outside the top-level deployment, `no_data` recovery names recorded deployment dates when available, and direction flows **toward**. For an offshore vertical profile, call `noaa_marine_get_current_profile` (NDBC ADCP: depth in m, speed in cm/s, direction **toward**).
