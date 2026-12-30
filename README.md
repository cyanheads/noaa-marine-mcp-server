<div align="center">
  <h1>@cyanheads/noaa-marine-mcp-server</h1>
  <p><b>Find NOAA tide stations and NDBC buoys, fetch tide predictions, water levels, tidal currents, and latest buoy observations via MCP. STDIO or Streamable HTTP.</b>
  <div>9 Tools • 1 Resource • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.8.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/noaa-marine-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/noaa-marine-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/noaa-marine-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/noaa-marine-mcp-server/releases/latest/download/noaa-marine-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22noaa-marine-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fnoaa-marine-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://noaa-marine.caseyjhand.com/mcp](https://noaa-marine.caseyjhand.com/mcp)

</div>

---

## Overview

US tides, currents, water levels, high-tide flooding, and buoy observations from NOAA CO-OPS and NDBC. Find coastal stations, current meters, and buoys, then fetch tide and tidal-current predictions, observed CO-OPS current-meter readings, observed and monthly-mean water levels, high-tide flooding counts and projections, and NDBC buoy conditions, current profiles, and water-column readings.

### Tools

| Tool | Description |
|:-----|:------------|
| `noaa_marine_find_stations` | Find CO-OPS tide, water-level, current-prediction, and active current-meter stations and NDBC buoys by location, name, ID, state, or capability |
| `noaa_marine_get_tide_predictions` | High/low events, hourly heights, or a 6-minute curve for a CO-OPS tide station |
| `noaa_marine_get_water_level` | Observed water level at four cadences, with extrema, storm-surge residuals, published flood thresholds, datum epoch, station disclaimers, and optional historical peaks |
| `noaa_marine_get_monthly_means` | Verified monthly tidal datums and extremes for a CO-OPS water-level station, with NOAA's published sea-level trend, datum epoch, and station disclaimers |
| `noaa_marine_get_flood_days` | Annual CO-OPS high-tide flooding day counts, latest meteorological-year outlook, and optional decadal sea-level-rise flood projections |
| `noaa_marine_get_currents` | CO-OPS tidal-current predictions (max flood/ebb/slack events or a 6-minute harmonic curve) and observed CO-OPS current-meter readings (`series: "observed"`) |
| `noaa_marine_get_conditions` | Latest NDBC buoy conditions (waves, wind, temperatures, pressure) with paged rows through the realtime file |
| `noaa_marine_get_current_profile` | Observed ocean-current depth profile from an NDBC ADCP buoy |
| `noaa_marine_get_ocean_observations` | Sub-surface water-column readings (temperature, salinity, oxygen, and more) from an NDBC station |

### Resources

| Resource | Description |
|:---|:---|
| `noaa-marine://station/{station_id}` | Metadata for a CO-OPS or NDBC station: name, coordinates, source, capabilities, prediction class, observed current-meter flag, platform |

Everything in the resource except NDBC `owner` is also on `noaa_marine_find_stations` rows, for clients that only call tools.

### Agent skill

The published [noaa-marine-guide](./skills/noaa-marine-guide/SKILL.md) skill carries the gates and conventions the tool descriptions don't: which station serves which tool, folded search limits, clock/DST and direction differences across CO-OPS and NDBC, cumulative flood-day counts, and what the server can't answer (forecasts, warnings, buoy history older than the ~45-day realtime file). MCP clients read it as `skill://noaa-marine-guide/SKILL.md` through the Skills extension. Plugin installs include it too.

## Capability reference

### `noaa_marine_find_stations` <sub>tool</sub>

- Filters combine: `latitude` + `longitude` with `radius_km` (default 100, max 1000), `query` (matches literal name/ID substrings or word prefixes after folding punctuation, straight/curly apostrophes, and diacritics, plus exact 2-letter resolved CO-OPS state codes — abbreviations such as `Pt.` vs `Point` are not expanded), `state` (CO-OPS only), `source` (`coops` / `ndbc` / `all`), and `types` (`tide`, `current`, `water_level`, `met`, `current_profile`, `water_quality`, or `buoy` — pass `types: ["buoy"]` alone and pick a `met`-capable row for wave height and period); `limit` defaults to 20, clamped to 200 with a notice (`NOAA_CLAMP_LIMITS=false` enforces it as a schema maximum), and `offset` pages
- Rows carry `source`, `capabilities`, `type`, NDBC `platform`, CO-OPS `state` (`state_derived: true` when borrowed within 25 km), tide `prediction_class` (`reference`, or `subordinate` with `reference_id`), current `bins[]` (number, depth in feet, class), and `observed_currents: true` on active CO-OPS current meters (meter-only rows carry `capabilities: []`, omit `type` and `bins`, and stay discoverable when `types` is omitted)
- `total_found`, `truncated`, and `next_offset` track paging; non-proximity order is exact ID → literal match → word match → name → source → ID. Zero matches succeeds with `applied_search`; partial catalog failures disclose missing sources (including omitted `observed_currents` / meter-only rows when `type=currents` fails). Failures: `sources_unavailable`, `incomplete_coordinates`

---

### `noaa_marine_get_tide_predictions` <sub>tool</sub>

- `interval` `hilo` (default), `hourly` (`h` / `60`), or `6min`, up to 365 days; ten datums (`MLLW`, `MHHW`, `MHW`, `MTL`, `MSL`, `MLW`, `DTL`, `NAVD`, `STND`, `CRD`), `time_zone` (`lst_ldt`, `gmt`, `lst`), `units` (`english` ft, `metric` m), and `offset`/`limit` (default 50, clamped to 1,000); under `lst_ldt`, `hourly`/`6min` ranges crossing an autumn clock-back date carry a notice pointing to `time_zone: "gmt"` where CO-OPS omits the first 01:00 hour
- Reference stations serve all three intervals; subordinate stations serve `hilo` only (`subordinate_no_hourly`, `subordinate_no_6min`, naming a distinct `reference_id` when listed). Great Lakes stations fail `no_predictions` and point to `noaa_marine_get_water_level`
- Failures: `station_name_given`, `invalid_date_range`, `date_range_exceeded`, `station_not_found`, `datum_unavailable`, `no_predictions`, `upstream_throttled`

---

### `noaa_marine_get_water_level` <sub>tool</sub>

- `interval` `6min` (default, 31 days), `hourly` (365 days), `high_low` (365 days; Great Lakes stations publish no `high_low` data and fail `no_data`), or `daily_mean` (3,655 days, Great Lakes only, always LST; coastal fails `great_lakes_only`); eleven datums (`MLLW`, `MHHW`, `MHW`, `MTL`, `MSL`, `MLW`, `NAVD`, `STND`, `IGLD`, `LWD`, `CRD`), `offset`/`limit` (default 50, clamped to 1,000), and `include_records: true` to fetch up to ten historical `highest_water_levels` (times always GMT; `"00:00"` may indicate unknown peak time)
- Observations carry `quality` (`p`/`v`, `6min` only), `sigma` (`6min`/`hourly`), `type` (`H`/`HH`/`L`/`LL`, `high_low` only), and `inferred: true` (with page-independent `inferred_count` and `observed_extremes.{max,min}.inferred`); blank slots increment `gaps_dropped` (excluding spring DST 02:00 blanks at DST-observing stations, while autumn `lst_ldt` clock-back dates emit a notice pointing to `gmt`). Paired `predictions` (`predictions_status`: `empty`/`unavailable`), `residual_summary` (`6min`/`hourly`), `flood_thresholds` (NOS/NWS levels on requested datum and units; use `noaa_marine_get_flood_days` for annual HTF counts), `datum_epoch` (on the six tidal datums `MLLW`–`MHHW` only), and `station_disclaimers` attach best-effort
- Failures: `station_name_given`, `invalid_date_range`, `date_range_exceeded`, `station_not_found`, `datum_unavailable`, `no_gauge`, `future_window`, `no_data`, `verified_data_lag`, `upstream_throttled`

---

### `noaa_marine_get_monthly_means` <sub>tool</sub>

- Up to 73,000 days, eleven datums, `english` ft or `metric` m, `offset`/`limit` (default 24, clamped to 1,000), trimmed to inclusive local calendar months; per-month `highest`, `lowest`, tidal datums, ranges, `hwi`/`lwi` (hours), and `inferred` verbatim (unreported columns omitted; Great Lakes carries `highest`, `msl`, `lowest`)
- Best-effort `noaa_trend` (NOAA's whole-record linear trend in NOAA's own `trend_units` label, plus `prior_segment` and `annotation`), `datum_epoch` (six tidal datums `MLLW`–`MHHW`), and `station_disclaimers` attach alongside the months; use `noaa_marine_get_flood_days` for annual high-tide flooding counts, outlooks, and projections
- Failures: `station_name_given`, `invalid_date_range`, `date_range_exceeded`, `station_not_found`, `datum_unavailable`, `no_gauge`, `verified_data_lag`, `no_data`, `upstream_throttled`

---

### `noaa_marine_get_flood_days` <sub>tool</sub>

- CO-OPS water-level `station_id`, optional 4-digit `begin_year`/`end_year` (UTC defaults: last 10 years when both omitted; `begin_year`–current UTC year; `end_year - 9`–`end_year`; `start_year` alias), and `include_projections` (default `false`)
- Returns `years[]` (`minor_days`, `moderate_days`, `major_days` — cumulative/overlapping, never sum — `missing_days`, `percent_complete`, nullable as published, plus `year_to_date: true` and `through_month` on partial years where NOAA's monthly processing stops before month 12; `percent_complete` reflects processed months only), latest May–April meteorological-year `outlook` (`met_year`, `low_days`, `high_days`, `issued_date`, `method`), and when `include_projections: true`, flattened decadal `projections[]` across `minor`/`moderate`/`major` and five sea-level-rise scenarios (`low`, `int_low`, `intermediate`, `int_high`, `high`, `source`); out-of-span windows return `years: []` with the published span in `notice`
- Failures: `station_name_given`, `invalid_year_range`, `station_not_found`, `no_flood_days` (known station with no HTF series, e.g. Great Lakes), `upstream_throttled`

---

### `noaa_marine_get_currents` <sub>tool</sub>

- `series`: `"predicted"` (default) or `"observed"`. Resolves cataloged `station_id` casing from CO-OPS catalogs (`currents`, `currentpredictions`) and echoes the canonical ID. Predicted mode accepts `interval` `MAX_SLACK` (default, 365 days) or `6min` (31 days), optional `bin` from `bins[]`, and `units` (`english` kt/ft, `metric` cm/s/m). Observed mode reads CO-OPS current meters (active PORTS meters with `observed_currents: true` via `source: "coops"` omitting `types`, or historical Survey meters with an explicit `bin`) for up to 31 days (ignores `interval`, honors `time_zone` and `units`). Both modes page with `offset`/`limit` (default 50, clamped to 1,000)
- Echoes `bin` and `depth` (in observed mode, populated from top-level deployment metadata only when the requested dates fall inside that deployment, else `null`; meter bins and defaults can differ from prediction `bins[]`). Predicted mode returns `events[]` or `predictions[]` (`flood`/`ebb`/`slack`, non-negative `speed`, mean bearing `direction`); observed mode returns oldest-first `observations[]` (`time`, `speed`, flow-toward `direction`), and observed `no_data` recovery names recorded meter deployment dates when available. Under `lst_ldt`, `6min` curves and observed calls emit an autumn clock-back notice pointing to `gmt`
- Failures: `station_name_given`, `invalid_date_range`, `date_range_exceeded`, `station_not_found`, `no_predictions`, `predictions_unavailable`, `bin_unavailable` (`available_bins` when known), `bin_required` (historical surveys), `no_current_meter`, `no_data`, `upstream_throttled`

---

### `noaa_marine_get_conditions` <sub>tool</sub>

- One NDBC `station_id` (or a 7-digit CO-OPS ID relayed by NDBC — returns the relay as `station_id` and the requested ID as `coops_station_id`, with both named in `notice`); SI units except `tide_ft` and `visibility_nmi`; nullable fields resolved per column block within 90 minutes (`waves_observed_at` for waves, notice for older non-wave blocks); fresh stations reporting no waves emit a notice pointing to `source: "ndbc"` + `types: ["buoy"]` (`met` capability)
- `limit` (default 1, clamped to 1,000, or 24 when `NOAA_CONDITIONS_LEGACY_CAP=true`) and `offset` (default 0) add `recent_observations` (raw realtime rows, newest first, `null` where unreported, never filled from another row) plus paging enrichment (`rows_matched`, `rows_returned`, `page_offset`, `truncated`, and `next_offset` while older rows remain); top-level fields stay anchored to the newest 90-minute window
- Failures: `buoy_not_found`, `no_sensor_data`

---

### `noaa_marine_get_current_profile` <sub>tool</sub>

- One NDBC `station_id`, found with `types: ["current_profile"]`; `bins[]` runs shallowest first with `depth_m`, `direction_deg` (true, flow-toward), and `speed_cm_s`, the last two null when unreported
- Observed NDBC ADCP measurements, distinct from `noaa_marine_get_currents` (CO-OPS predictions and CO-OPS current meters); failures are `profile_not_found` and `no_current_data`

---

### `noaa_marine_get_ocean_observations` <sub>tool</sub>

- One NDBC `station_id`, found with `types: ["water_quality"]`; `readings[]` holds one row per depth with temperature, conductivity, salinity, dissolved oxygen (% and ppm), chlorophyll, turbidity, pH, and redox potential
- Most stations report only temperature and salinity, and unreported values are `null`; failures are `observations_not_found` and `no_ocean_data`

---

### `noaa-marine://station/{station_id}` <sub>resource</sub>

- `station_id` from `noaa_marine_find_stations`; returns that tool's station record as `application/json` (including `observed_currents: true` on active CO-OPS current meters, with `capabilities: []` and omitted `type`/`bins` on meter-only rows) plus `owner` for NDBC stations, with a 6-hour `cacheHint`
- `station_not_found` only when every needed catalog was read; `source_unavailable` when any needed catalog (including CO-OPS `type=currents`) could not be read and surviving catalogs do not carry the ID

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

CO-OPS / NDBC-specific:

- CO-OPS data, metadata, and data-products APIs (tides, water levels, monthly means, currents predictions and observed current meters, high-tide flooding, top-ten historical water levels, sea-level trends, station metadata/disclaimers) plus the NDBC active-stations catalog and `realtime2` feeds (`.txt`, `.adcp`, `.ocean`), with station catalogs and bounded per-station metadata/product caches held in memory for 6 hours; CO-OPS requests carry `application=` from `NOAA_APPLICATION_ID`
- Station IDs belong to one source, with one exception: CO-OPS tide IDs can be numeric (`9447130`) or alphanumeric (`TWC1165`), water-level IDs are numeric, CO-OPS current IDs alphanumeric (`ACT4176`, `cb0102`), NDBC IDs mostly 5-character codes (`46041`) with some 7-digit numbers, and only `noaa_marine_get_conditions` reads a CO-OPS ID, through its NDBC relay
- All five CO-OPS station-ID tools reject a digitless `station_id` (a place name) as `station_name_given` before any CO-OPS request; the four date-window tools accept `start_date`/`startDate` for `begin_date` (`noaa_marine_get_flood_days` accepts `start_year` for `begin_year`)
- CO-OPS date tools accept `YYYYMMDD` or `YYYY-MM-DD`, validate calendar dates and range ceilings locally (`invalid_date_range`, `date_range_exceeded`), default heights to MLLW, and map retired/missing gauges and monthly verification lag (`verified_data_lag`, `no_gauge`, `no_data`, `datum_unavailable`)
- CO-OPS answers a burst of requests with HTTP 403 for about two minutes; CO-OPS tools report it as a retryable `upstream_throttled` whose recovery names the wait

Agent-friendly output:

- Count paging on the four CO-OPS series tools and `noaa_marine_get_conditions`: `limit` defaults to 50 (24 for monthly means, 1 for conditions) and clamps to 1,000 with a notice (24 for conditions when `NOAA_CONDITIONS_LEGACY_CAP=true`); paged responses report `rows_matched`, `rows_returned`, `page_offset`, `truncated`, and `next_offset`
- All three NDBC data tools report `observed_at` and `observation_age_minutes` (signed elapsed minutes rounded down), and add a notice when the reading is over three hours old. Missing means `null` or omitted, never fabricated: NDBC `MM` markers become `null`, blank CO-OPS values are dropped, inferred water levels are marked `inferred: true`, and `quality` is left out rather than defaulted
- Discriminated fields: station `source` (`coops` | `ndbc`), capability `type`, NDBC `platform`, `prediction_class`, and `observed_currents`, with datum, epoch (for tidal datums), and units echoed on CO-OPS height responses, so callers branch on data, not string parsing

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http noaa-marine-mcp-server https://noaa-marine.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add noaa-marine-mcp-server -- npx -y @cyanheads/noaa-marine-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "noaa-marine-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/noaa-marine-mcp-server"]
    }
  }
}
```

No API key: NOAA CO-OPS and NDBC are open data sources. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `NOAA_APPLICATION_ID` | Courtesy identifier sent as `application=` on CO-OPS requests. | `noaa-marine-mcp-server` |
| `NOAA_CLAMP_LIMITS` | Clamp a `limit` above its cap (1,000 series and conditions rows, 200 stations; or 24 conditions rows when `NOAA_CONDITIONS_LEGACY_CAP=true`) to the cap with a notice. `false` enforces each cap as a schema maximum. | `true` |
| `NOAA_CONDITIONS_LEGACY_CAP` | Restore the legacy 24-row cap on `noaa_marine_get_conditions` instead of the default 1,000-row cap, independently of `NOAA_CLAMP_LIMITS`. | `false` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_HTTP_HOST` | HTTP bind address. | `127.0.0.1` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). Relative paths resolve from the server package root. | `<server-package-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result (redacted by key name only), capped by `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES`. | `false` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL; traces and metrics export to `/v1/traces` and `/v1/metrics` under it. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Opt-in OTLP log export endpoint; the base URL never enables it. | — |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install:**

  ```sh
  git clone https://github.com/cyanheads/noaa-marine-mcp-server.git
  cd noaa-marine-mcp-server && bun install
  cp .env.example .env   # all vars optional
  ```

- **Build and run:**

  ```sh
  bun run rebuild

  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/noaa-marine-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/noaa-marine-mcp-server`. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/noaa-marine-mcp-server:latest"]`. To build locally, `docker build -t noaa-marine-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Path | Purpose |
|:-----|:--------|
| `src/index.ts` | `createApp()` entry point: registers the tools and resource, initializes services. |
| `src/config/` | `NOAA_APPLICATION_ID`, `NOAA_CLAMP_LIMITS`, and `NOAA_CONDITIONS_LEGACY_CAP` env var parsing with Zod. |
| `src/services/coops/` | CO-OPS client: station catalog caches, data fetch, station metadata/disclaimers, top-ten historical water levels, current meters, high-tide flooding, sea-level trends, DST helpers, error classification, date-range validation, row paging, state resolution. |
| `src/services/ndbc/` | NDBC service: active-stations XML, paged `realtime2` feed parsers, observation-age helper. |
| `src/services/geo.ts` | Haversine distance for proximity search and state resolution. |
| `src/mcp-server/tools/definitions/` | Nine tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources/definitions/` | Station metadata resource (`noaa-marine-station.resource.ts`). |
| `tests/` | Vitest tests mirroring `src/`. |
| `docs/` | Design doc and directory tree. |

## Development guide

See [`CLAUDE.md`/`AGENTS.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging
- Register tools and resources in `src/index.ts` directly (no barrels for this server)
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields
- NDBC `MM` values must normalize to `null`, not be passed through as strings

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
