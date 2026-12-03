import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve} from 'node:path';
import {gunzipSync} from 'node:zlib';
import {ANALYSIS_CRS, ANALYSIS_PROJ4, BOUNDARY_TOLERANCE_M, indexedPolygons, projectGeometry,
  projectPosition, covering, withinRadius, nearestByDesignation, intersectsWindow} from './spatial.mjs';
import {indicatorFields, validPercentile, summarizePercentiles, decisionsFor} from './decisions.js';
import {sha256, jsonBytes, csv, options, writeOutputs} from './io.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const args = options(process.argv.slice(2), ['--cache', '--output']);
const cache = resolve(args['--cache']), output = resolve(args['--output']);
assert.ok(!output.startsWith(here) && output !== cache, 'Use a separate output directory outside the source example and input cache.');
const lockBytes = await readFile(new URL('./sources.lock.json', import.meta.url));
const lock = JSON.parse(lockBytes);
const receipt = JSON.parse(await readFile(resolve(cache, 'inputs.receipt.json')));
assert.equal(receipt.lockSha256, sha256(lockBytes), 'Rerun prepare_inputs.py against this source lock.');

async function checkedRead(path, expected) {
  const bytes = await readFile(path);
  assert.equal(sha256(bytes), expected, `Input changed: ${path}`);
  return bytes;
}

const configBytes = await checkedRead(resolve(here, lock.configurationPath), lock.configurationSha256);
const configuration = JSON.parse(configBytes);
const archive = configuration.sources[0].archive;
const mesCompressed = await checkedRead(resolve(cache, 'massenviroscreen.geojson.gz'), lock.massenviroscreen.sha256);
const mesBytes = gunzipSync(mesCompressed);
assert.equal(sha256(mesBytes), archive.uncompressedSha256);
const blockgroups = JSON.parse(mesBytes);
assert.equal(blockgroups.features.length, 5109);
assert.equal(new Set(blockgroups.features.map(f => f.properties.GEOID)).size, blockgroups.features.length, 'Duplicate GEOIDs');
assert.ok(blockgroups.features.every(f => /^25\d{10}$/.test(f.properties.GEOID)), 'Preserve Massachusetts GEOIDs as 12-character strings');
const conservationBytes = await checkedRead(resolve(here, lock.conservation.repositoryPath), lock.conservation.sha256);
const conservation = JSON.parse(conservationBytes);
assert.equal(conservation.features.length, 16);
assert.equal(new Set(conservation.features.map(f => f.properties.ACECID)).size, 5);
const plants = JSON.parse(await checkedRead(resolve(cache, 'plants.geojson'), receipt.plantsSha256));
const floodZones = JSON.parse(await checkedRead(resolve(cache, 'nfhl.geojson'), lock.floodZones.sha256));
assert.equal(floodZones.features.length, lock.floodZones.featureCount);
assert.equal(new Set(plants.features.map(f => f.properties.plant_code)).size, plants.features.length);

const bbox = lock.study.bbox;
const selectedPlants = plants.features.filter(f => {
  const [x, y] = f.geometry.coordinates;
  return x >= bbox[0] && x <= bbox[2] && y >= bbox[1] && y <= bbox[3];
});
assert.ok(selectedPlants.length > 0);
const bgIndex = indexedPolygons(blockgroups), acecIndex = indexedPolygons(conservation), nfhlIndex = indexedPolygons(floodZones);
const assetFeatures = [], joinRows = [], distances = [], buffers = [], sensitivity = [];
const radii = [500, 1000, 2000];
const bufferBgIds = new Set();
for (const asset of selectedPlants) {
  const point = projectPosition(asset.geometry.coordinates);
  const matches = covering(point, bgIndex).sort((a, b) => a.feature.properties.GEOID.localeCompare(b.feature.properties.GEOID));
  const status = matches.length === 1 ? 'one' : matches.length ? 'ambiguous' : 'unmatched';
  const bg = matches.length === 1 ? matches[0].feature.properties : null;
  const ranks = Object.fromEntries(indicatorFields.map(field => [field, validPercentile(bg?.[field])]));
  const nearest = nearestByDesignation(point, acecIndex);
  for (const designation of nearest) distances.push({plant_code: asset.properties.plant_code, ...designation});
  const floodMatches = covering(point, nfhlIndex);
  const sfha = floodMatches.length ? floodMatches.some(f => f.feature.properties.SFHA_TF === 'T') : null;
  const properties = {...asset.properties, geoid: bg?.GEOID ?? null, municipality: bg?.COSUB ?? null,
    block_group_match_status: status, block_group_matches: matches.map(f => f.feature.properties.GEOID),
    ...ranks, PM25: typeof bg?.PM25 === 'number' && bg.PM25 >= 0 ? bg.PM25 : null,
    conservation_distance_m: nearest[0].distanceM, nearest_historical_acecid: nearest[0].id,
    nearest_historical_acec_name: nearest[0].name,
    nfhl_polygon_ids: floodMatches.map(f => f.feature.properties.OBJECTID),
    nfhl_zones: [...new Set(floodMatches.map(f => f.feature.properties.FLD_ZONE))].sort(),
    nfhl_sfha_match: sfha, nfhl_match_status: floodMatches.length ? 'retained polygon match' : 'no retained polygon match; coverage not established'};
  assetFeatures.push({...asset, properties});
  for (const match of matches) joinRows.push({plant_code: properties.plant_code, match_status: status,
    GEOID: match.feature.properties.GEOID, COSUB: match.feature.properties.COSUB,
    ...Object.fromEntries(indicatorFields.map(field => [field, validPercentile(match.feature.properties[field])]))});
  if (!matches.length) joinRows.push({plant_code: properties.plant_code, match_status: status, GEOID: null, COSUB: null,
    ...Object.fromEntries(indicatorFields.map(field => [field, null]))});
  for (const radiusM of radii) {
    const near = withinRadius(point, bgIndex, radiusM);
    const geoidSet = new Set(near.map(r => r.feature.properties.GEOID));
    for (const id of geoidSet) bufferBgIds.add(id);
    for (const field of indicatorFields) buffers.push({plant_code: properties.plant_code, radius_m: radiusM, field,
      intersecting_blockgroup_ids: [...geoidSet].sort(), ...summarizePercentiles(near.map(r => r.feature.properties), field)});
  }
}

const rows = assetFeatures.map(f => f.properties);
for (const radiusM of radii) for (const threshold of [60, 80, 90]) {
  sensitivity.push({radius_m: radiusM, percentile_threshold: threshold, plant_count: rows.length,
    conservation_proximity_count: rows.filter(r => r.conservation_distance_m <= radiusM).length,
    flood_percentile_count: rows.filter(r => validPercentile(r.CLIMpctilFLD) !== null && r.CLIMpctilFLD >= threshold).length,
    housing_burden_percentile_count: rows.filter(r => validPercentile(r.SEpctileHHB) !== null && r.SEpctileHHB >= threshold).length});
}
const regionalBlockgroups = {type: 'FeatureCollection', features: blockgroups.features.filter(f =>
  bufferBgIds.has(f.properties.GEOID) || intersectsWindow(f, bbox))};
const window = {type: 'Feature', properties: {}, geometry: {type: 'Polygon', coordinates: [[
  [bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]], [bbox[0], bbox[1]]
]]}};
const projected = collection => ({type: 'FeatureCollection', features: collection.features.map(f =>
  ({...f, geometry: projectGeometry(f.geometry)}))});
const assetCollection = {type: 'FeatureCollection', features: assetFeatures};
const maps = {crs: ANALYSIS_CRS, window: {...window, geometry: projectGeometry(window.geometry)},
  assets: projected(assetCollection), blockgroups: projected(regionalBlockgroups), conservation: projected(conservation), floodZones: projected(floodZones)};
const counts = {statewide_blockgroups: blockgroups.features.length, regional_display_blockgroups: regionalBlockgroups.features.length,
  historical_conservation_records: conservation.features.length, historical_designations: 5,
  ma_operable_generators: receipt.infrastructure.ma_operable_generator_records, ma_plant_points: plants.features.length,
  study_plants: rows.length, study_generators: rows.reduce((sum, r) => sum + r.generator_count, 0),
  blockgroup_one: rows.filter(r => r.block_group_match_status === 'one').length,
  blockgroup_ambiguous: rows.filter(r => r.block_group_match_status === 'ambiguous').length,
  blockgroup_unmatched: rows.filter(r => r.block_group_match_status === 'unmatched').length,
  historical_acec_within_1000m: rows.filter(r => r.conservation_distance_m <= 1000).length,
  nfhl_sfha_point_matches: rows.filter(r => r.nfhl_sfha_match === true).length,
  nfhl_other_polygon_matches: rows.filter(r => r.nfhl_sfha_match === false).length,
  nfhl_no_polygon_match: rows.filter(r => r.nfhl_sfha_match === null).length};
const distributions = indicatorFields.flatMap(field => {
  const population = blockgroups.features.map(f => f.properties);
  const valid = population.map(r => validPercentile(r[field])).filter(v => v !== null);
  const bins = Array.from({length: 10}, (_, i) => ({field, from: i * 10, to: (i + 1) * 10, count: 0}));
  for (const value of valid) bins[Math.min(9, Math.floor(value / 10))].count++;
  return bins.map(b => ({...b, valid_count: valid.length, missing_count: population.length - valid.length}));
});
const method = {schemaVersion: 1, question: 'Which different follow-up decisions arise from plant/receptor proximity, mapped flood-zone intersection and block-group context?',
  sourceLockSha256: sha256(lockBytes), analysisCrs: ANALYSIS_CRS, proj4: ANALYSIS_PROJ4,
  transformNote: 'Proj4js WGS84/NAD83 transformation without a local grid; source uncertainty dominates the 0.01 m computational boundary tolerance.',
  software: {node: process.version, proj4: '2.22.0', openlayers: '10.10.0'},
  boundaryToleranceM: BOUNDARY_TOLERANCE_M, radiiM: radii, study: lock.study,
  joins: {blockgroups: 'Boundary-inclusive point-in-polygon; keep all GEOIDs. Scalar indicators are null for zero or multiple matches.',
    conservation: 'Minimum point-to-filled-polygon planar distance by ACECID across the 16 retained municipal parts; zero inside; holes retained. Nearest among these five historical designations only.',
    flood: 'Recheck point intersection against unsimplified FEMA polygons acquired by a plant-point intersection query. SFHA_TF=T is a mapped exposure flag. This capture is not a complete hazard map. No match is unknown coverage/exposure, not safe.',
    buffers: 'Distance from asset point to each block-group polygon <= radius. These are intersecting reporting units; no population, area-weighted burden or service-area allocation.',
    ranks: 'Use source statewide percentiles unchanged. Never rerank the regional subset. Summaries describe ranks, not measurements.'},
  defaults: {radiusM: 1000, percentileThreshold: 80},
  limitations: [
    'Plant points do not represent campus/equipment footprints, emissions sources or served customers.',
    'Operable includes standby and out-of-service generators; nameplate MW is inventory scale, not dispatch, firm supply or criticality.',
    'Historical ACECs are planning context with unknown export date; consult current designation documents.',
    'PM25 is a modeled/aggregated concentration indicator, not a site measurement or attributable plant impact.',
    'FEMA July 2025 mapping is a dated hazard inventory, not equipment depth, failure probability, a future-climate scenario or a current legal determination.',
    'Housing burden is one social-context indicator, not a complete vulnerability index or evidence of whom a plant serves.',
    'No network, redundancy, damage, restoration, critical-load or outage consequence model is supplied.',
    'Thresholds and radii are exercise settings, not legal criteria, setbacks or impact zones.'
  ], counts, missingness: indicatorFields.map(field => ({field, ...summarizePercentiles(rows, field)})),
  catalogWrites: 0, providerRequestsDuringAnalysis: 0};

const queue = rows.flatMap(row => decisionsFor(row).map(action => ({plant_code: row.plant_code, plant_name: row.plant_name, ...action})));
const files = new Map([
  ['assets.geojson', jsonBytes(assetCollection)], ['blockgroups.geojson', jsonBytes(regionalBlockgroups)],
  ['nfhl.geojson', await readFile(resolve(cache, 'nfhl.geojson'))], ['conservation.geojson', conservationBytes],
  ['map-data.json', Buffer.from(JSON.stringify(maps) + '\n')], ['summary.json', jsonBytes({counts, distributions, sensitivity})],
  ['methods.json', jsonBytes(method)], ['plant-blockgroups.csv', csv(joinRows, ['plant_code', 'match_status', 'GEOID', 'COSUB', ...indicatorFields])],
  ['buffer-context.json', jsonBytes(buffers)],
  ['conservation-distances.csv', csv(distances, ['plant_code', 'id', 'name', 'designationDate', 'distanceM'])],
  ['buffer-context.csv', csv(buffers, ['plant_code', 'radius_m', 'field', 'total', 'valid', 'missing', 'minimum', 'median', 'maximum', 'intersecting_blockgroup_ids'])],
  ['sensitivity.csv', csv(sensitivity, Object.keys(sensitivity[0]))],
  ['decision-queue.csv', csv(queue, ['plant_code', 'plant_name', 'decision', 'basis', 'followUp'])]
]);
files.set('outputs.manifest.json', jsonBytes({schemaVersion: 1, sourceLockSha256: sha256(lockBytes),
  files: [...files].map(([name, bytes]) => ({name, bytes: bytes.length, sha256: sha256(bytes)}))}));
console.log(JSON.stringify({output, counts, files: await writeOutputs(output, files)}, null, 2));
