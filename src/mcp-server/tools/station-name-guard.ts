/**
 * @fileoverview The place-name check the CO-OPS-ID tools run on `station_id` before any CO-OPS
 * request, and the message and recovery hint for a value that fails it.
 * @module mcp-server/tools/station-name-guard
 */

/**
 * The station catalog kind a CO-OPS-ID tool draws its station IDs from: `'current'`, `'tide'`,
 * and `'water_level'` map directly to `noaa_marine_find_stations` `types` values, while
 * `'observed_current'` routes to `source: "coops"` without `types` so meter-only stations stay
 * visible.
 */
export type CoopsStationKind = 'current' | 'observed_current' | 'tide' | 'water_level';

/**
 * The rejection for a `station_id` that holds no digit, or undefined for one that does.
 *
 * Every station in the CO-OPS catalogs these tools read carries a digit (`9447130`, `ACT4176`,
 * `cb0102`), so a digitless value is a place name such as `Seattle` or `Elliott-Bay`, and CO-OPS
 * would only answer it with a sentence that reads as a wrong-type or unknown station. The hint
 * routes the name to the station search with `-` and `_` read as spaces, since the station names
 * that search matches are spelled with spaces, and to a coordinate search for a place no station
 * is named after; the name is never resolved here. NDBC IDs are out of scope: NDBC lists
 * digitless stations.
 */
export function stationNameGuard(
  stationId: string,
  kind: CoopsStationKind,
): { hint: string; message: string } | undefined {
  if (/\d/.test(stationId)) return;
  const name = stationId.replace(/[-_]+/g, ' ').trim();
  const message = `"${stationId}" is a place name, not a CO-OPS station ID — every CO-OPS station ID contains a digit.`;
  if (kind === 'observed_current') {
    return {
      message,
      hint: name
        ? `Call noaa_marine_find_stations with query: "${name}" and source: "coops" (omit types so meter-only stations stay visible), then call again with a station ID carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and source: "coops" (omitting types).`
        : 'Call noaa_marine_find_stations with a place name as query, or with a latitude and longitude, and source: "coops" (omit types so meter-only stations stay visible), then call again with a station ID carrying observed_currents: true (e.g. cb0102, mi0101), or use a historical Survey station ID (e.g. PUG1701) with an explicit bin.',
    };
  }
  const types = `types: ["${kind}"]`;
  // A weak-and-variable current station is often the nearest or only name match, and CO-OPS
  // publishes no predictions for it, so a current search is steered to a harmonic bin.
  const station =
    kind === 'current'
      ? 'a station ID it returns whose bins[] report a harmonic prediction_class'
      : 'a station ID it returns';
  return {
    message,
    hint: name
      ? `Call noaa_marine_find_stations with query: "${name}" and ${types}, then call again with ${station}. If no station carries that name, geocode the place and call noaa_marine_find_stations with its latitude and longitude and ${types}.`
      : `Call noaa_marine_find_stations with a place name as query, or with a latitude and longitude, and ${types}, then call again with ${station}.`,
  };
}
