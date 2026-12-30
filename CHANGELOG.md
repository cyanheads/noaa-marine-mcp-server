# Changelog

All notable changes to this project. Each entry links to its full per-version file in [changelog/](changelog/).

## [0.8.1](changelog/0.8.x/0.8.1.md) — 2026-12-29

Fixes Great Lakes high_low water-level handling, flood-day partial-year cutoffs and blank outlook rows, and CO-OPS current-station casing and observed recovery hints.

## [0.8.0](changelog/0.8.x/0.8.0.md) — 2026-12-28

Adds CO-OPS high-tide flooding counts, observed current meters, historical water-level records, station disclaimers, and paged NDBC conditions.

## [0.7.4](changelog/0.7.x/0.7.4.md) — 2026-12-26

CO-OPS reference stations now return hourly tide heights between high and low tides.

## [0.7.3](changelog/0.7.x/0.7.3.md) — 2026-12-11

Flood thresholds on observed water levels, NOAA's published sea-level trend on monthly means, and recent buoy rows for consecutive-reading checks

## [0.7.2](changelog/0.7.x/0.7.2.md) — 2026-11-13

Show what NOAA marine observations and predictions actually cover

## [0.7.1](changelog/0.7.x/0.7.1.md) — 2026-10-29

Series tools and noaa_marine_find_stations page by row count with a clamped limit, a station with no water-level gauge fails as no_gauge, noaa_marine_get_water_level refuses a future window locally, and noaa_marine_get_conditions reads a CO-OPS station ID through its NDBC relay.

## [0.7.0](changelog/0.7.x/0.7.0.md) — 2026-10-28

Publishes the noaa-marine-guide skill over MCP, fixes the per-request HTTP memory retention that framework 0.13.16 introduced, and moves to framework 0.13.18.

## [0.6.2](changelog/0.6.x/0.6.2.md) — 2026-10-25

Marine tool responses preserve literal station names, metadata, queries, and notices in Markdown, with framework 0.13.16 and refreshed dependencies.

## [0.6.1](changelog/0.6.x/0.6.1.md) — 2026-10-08

Framework 0.13.14: error results carry a request ID, wrong-typed arguments such as numeric strings are repaired instead of rejected, and the Docker image installs dependencies on the build platform.

## [0.6.0](changelog/0.6.x/0.6.0.md) — 2026-09-22

New noaa_marine_get_monthly_means tool, window-based verified_data_lag fix

## [0.5.2](changelog/0.5.x/0.5.2.md) — 2026-09-22

Derived state for stateless CO-OPS stations, truncation notice fix

## [0.5.1](changelog/0.5.x/0.5.1.md) — 2026-09-22

CO-OPS throttling as a typed error, residual sign clamp, hyphenated dates

## [0.5.0](changelog/0.5.x/0.5.0.md) — 2026-09-17 · ⚠️ Breaking

Paged CO-OPS series, coarser water levels, datum and class fixes

## [0.4.0](changelog/0.4.x/0.4.0.md) — 2026-09-17 · ⚠️ Breaking

NDBC parser fixes, structured empty searches, water_quality station type

## [0.3.2](changelog/0.3.x/0.3.2.md) — 2026-09-16

Adopts mcp-ts-core 0.13.2: sessionMode is declared in src/index.ts rather than left to MCP_SESSION_MODE, argument rejections carry the structured error envelope, a CO-OPS/NDBC 500 now retries, and the framework skill tree moves to framework-skills/.

## [0.3.1](changelog/0.3.x/0.3.1.md) — 2026-08-24

Adopts mcp-ts-core 0.12.3 with MCP 2026-07-28 compatibility, strict tool inputs, cache hints, and an explicit stateless HTTP default

## [0.3.0](changelog/0.3.x/0.3.0.md) — 2026-07-16

Adds noaa_marine_get_ocean_observations — NDBC .ocean sub-surface water-column data (temperature, salinity, dissolved oxygen, chlorophyll, turbidity, pH at depth)

## [0.2.0](changelog/0.2.x/0.2.0.md) — 2026-07-16 · ⚠️ Breaking

Adds noaa_marine_get_current_profile (NDBC observed currents) and a current_profile filter; type is now purely the data-capability axis with platform as a separate field, and the fabricated buoy capability is removed — breaking output changes

## [0.1.7](changelog/0.1.x/0.1.7.md) — 2026-07-15 · 🛡️ Security

Four bug fixes: noaa_marine_find_stations rejects incomplete lat/lon pairs, fixes its NDBC met filter and type field; noaa_marine_get_conditions guidance now points at conditions-capable stations; mcp-ts-core ^0.10.14, supply-chain hardening

## [0.1.6](changelog/0.1.x/0.1.6.md) — 2026-06-30

Four bug fixes: CO-OPS invalid/reversed date ranges validate locally as invalid_date_range instead of station_not_found, sensorless buoys keep no_sensor_data, a state filter excludes state-less NDBC buoys, and blank NDBC names become NDBC <id> labels; dev-dependency refresh

## [0.1.5](changelog/0.1.x/0.1.5.md) — 2026-06-20

mcp-ts-core ^0.10.9 maintenance — check-dependency-specifiers devcheck step, plugin-manifest packaging checks, fresh-scaffold devcheck guards, ctx.content collector available; dev-dependency refresh

## [0.1.4](changelog/0.1.x/0.1.4.md) — 2026-06-12

mcp-ts-core ^0.10.6 adoption, sharper CO-OPS error codes, find_stations truncation flag, and MCPB bundle agent-doc stripping

## [0.1.3](changelog/0.1.x/0.1.3.md) — 2026-06-06

CO-OPS error typing, interval fix, and null direction for 6-min current predictions

## [0.1.2](changelog/0.1.x/0.1.2.md) — 2026-06-06

Public hosted endpoint at noaa-marine.caseyjhand.com/mcp

## [0.1.1](changelog/0.1.x/0.1.1.md) — 2026-06-05 · 🛡️ Security

Initial public release — 5 tools, 1 resource over NOAA CO-OPS tides/currents and NDBC buoy APIs, with station ID regex hardening
