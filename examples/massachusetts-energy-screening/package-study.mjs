import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {resolve, dirname, join} from 'node:path';
import {build} from '../../app/node_modules/esbuild/lib/main.js';
import {zipSync, strToU8} from '../../app/node_modules/fflate/esm/browser.js';
import {emptyMapDefinition} from '../../app/src/lib/mapDefinition.js';
import {LocalProjectStore} from '../../app/src/lib/localProjectStore.js';
import {createPublicationSourceArchive, readPublicationSourceArchive} from '../../app/src/lib/publicationSourceArchive.js';
import {validPercentile} from './decisions.js';
import {dictionaryMarkdown} from './dictionary.mjs';
import {options, sha256, jsonBytes, writeOutputs} from './io.mjs';

const here = fileURLToPath(new URL('.', import.meta.url));
const args = options(process.argv.slice(2), ['--analysis', '--output']);
const analysis = resolve(args['--analysis']), output = resolve(args['--output']);
assert.ok(!output.startsWith(here) && output !== analysis, 'Choose a separate packaging output directory.');
const lockBytes = await readFile(resolve(here, 'sources.lock.json'));
const lock = JSON.parse(lockBytes);
const manifestBytes = await readFile(resolve(analysis, 'outputs.manifest.json'));
const manifest = JSON.parse(manifestBytes);
assert.equal(manifest.sourceLockSha256, sha256(lockBytes));
const analyzed = new Map();
for (const file of manifest.files) {
  assert.ok(/^[\w.-]+$/.test(file.name), 'Analysis manifest contains an invalid path');
  const bytes = await readFile(resolve(analysis, file.name));
  assert.equal(bytes.length, file.bytes); assert.equal(sha256(bytes), file.sha256);
  analyzed.set(file.name, bytes);
}
analyzed.set('outputs.manifest.json', manifestBytes);
const title = 'Massachusetts energy: receptors and continuity';
const sourceFiles = new Map();
for (const name of ['index.md', 'plots.js', 'decisions.js', 'README.md', 'methods.md', 'rights.md', 'studio.md', 'indicator-dictionary.md', 'sources.lock.json']) {
  const bytes = await readFile(resolve(here, name));
  // Framework links target rendered pages, while repository documentation uses .md.
  sourceFiles.set(name, name.endsWith('.md') ? Buffer.from(bytes.toString().replace(/\]\((\.\/[\w-]+)\.md\)/g, ']($1.html)')) : bytes);
}
const configuration = JSON.parse(await readFile(resolve(here, lock.configurationPath)));
assert.equal(await readFile(resolve(here, 'indicator-dictionary.md'), 'utf8'), dictionaryMarkdown(configuration), 'Regenerate the dictionary after reviewing a configuration change.');
sourceFiles.set('berkshires-provenance.json', await readFile(resolve(here, lock.conservation.provenancePath)));
for (const [name, bytes] of analyzed) sourceFiles.set('data/' + name, bytes);
// Reuse the application's locked Plot and Inputs, including their transitive
// code and notices. The figures use these locked browser bundles.
const repository = resolve(here, '../..');
const appLock = JSON.parse(await readFile(resolve(repository, 'app/package-lock.json')));
const packages = new Map();
for (const [name, entry] of [['plot', '@observablehq/plot'], ['inputs', '@observablehq/inputs']]) {
  const bundled = await build({stdin: {contents: `export * from ${JSON.stringify(entry)};`, loader: 'js', resolveDir: resolve(repository, 'app')},
    absWorkingDir: repository, bundle: true, platform: 'browser', format: 'esm', target: 'es2022',
    write: false, minify: true, metafile: true, legalComments: 'inline'});
  assert.ok(Object.values(bundled.metafile.outputs).every(file => file.imports.length === 0), 'Presentation dependency was not bundled');
  sourceFiles.set(`vendor/${name}.js`, Buffer.from(bundled.outputFiles[0].contents));
  for (const path of Object.keys(bundled.metafile.inputs).filter(path => !path.startsWith('<'))) {
    let directory = dirname(resolve(repository, path));
    while (directory !== repository) {
      let pkg;
      try {pkg = JSON.parse(await readFile(join(directory, 'package.json')));} catch {}
      if (pkg?.name && pkg?.version) {
        const relative = directory.slice(repository.length + 1);
        const pinned = appLock.packages[relative.replace(/^app\//, '')];
        assert.equal(pkg.version, pinned?.version, `Installed presentation dependency differs from lock: ${pkg.name}`);
        if (!packages.has(pkg.name)) {
          const licenses = (await readdir(directory)).filter(name => /^(LICENSE|LICENCE|COPYING|NOTICE)([._-].*)?$/i.test(name)).sort();
          assert.ok(licenses.length, `Preserve upstream notices for ${pkg.name}`);
          packages.set(pkg.name, {name: pkg.name, version: pkg.version, license: pkg.license, integrity: pinned.integrity,
            notices: await Promise.all(licenses.map(async file => `${pkg.name}@${pkg.version} — ${file}\n${await readFile(join(directory, file), 'utf8')}`))});
        }
        break;
      }
      directory = dirname(directory);
    }
  }
}
const presentationPackages = [...packages.values()].sort((a, b) => a.name.localeCompare(b.name));
sourceFiles.set('vendor/NOTICES.txt', Buffer.from(presentationPackages.flatMap(pkg => pkg.notices).join('\n\n') + '\n'));
sourceFiles.set('vendor/inputs.css', await readFile(resolve(repository, 'app/node_modules/@observablehq/inputs/dist/index.css')));
sourceFiles.set('vendor/manifest.json', jsonBytes({appLockSha256: sha256(await readFile(resolve(repository, 'app/package-lock.json'))),
  packages: presentationPackages.map(({notices, ...pkg}) => pkg),
  bundles: ['plot', 'inputs'].map(name => ({path: `vendor/${name}.js`, sha256: sha256(sourceFiles.get(`vendor/${name}.js`))}))}));
// A new standalone configuration. It is never applied to an existing website.
sourceFiles.set('observablehq.config.js', Buffer.from(`import {fileURLToPath} from 'node:url';
export default {
  root: fileURLToPath(new URL('.', import.meta.url)),
  output: fileURLToPath(new URL('../site', import.meta.url)),
  title: ${JSON.stringify(title)}, theme: 'air', sidebar: false, pager: false, preserveExtension: true,
  search: false, toc: true,
  footer: 'Source: MassGIS, EIA (2025), FEMA. Screening evidence; see source terms and methods.'
};\n`));
const mediaType = name => name.endsWith('.md') ? 'text/markdown' : name.endsWith('.js') ? 'text/javascript'
  : name.endsWith('.css') ? 'text/css'
  : name.endsWith('.geojson') ? 'application/geo+json' : name.endsWith('.csv') ? 'text/csv'
  : name.endsWith('.txt') ? 'text/plain' : 'application/json';
const publication = await createPublicationSourceArchive({files: [...sourceFiles].map(([relativePath, bytes]) => ({relativePath,
  blob: new Blob([bytes], {type: mediaType(relativePath)})})), metadata: {title, entryPath: 'index.md', lockfilePath: null, rightsStatus: 'unreviewed'}});
const reopened = await readPublicationSourceArchive(publication.blob);
assert.equal(reopened.files.length, sourceFiles.size);
for (const file of reopened.files) assert.equal(sha256(Buffer.from(await file.blob.arrayBuffer())), sha256(sourceFiles.get(file.relativePath)));

const sourceCredit = 'MassGIS (Bureau of Geographic Information), Commonwealth of Massachusetts EOTSS';
const specifications = [
  {id: 'ma-exercise-context', file: 'blockgroups.geojson', title: 'Block-group flood percentile context (regional subset)',
    geometry: 'Polygon', style: {renderer: 'category', categoryField: 'exercise_flood_band',
      palette: ['#ffffcc', '#c2e699', '#78c679', '#31a354', '#006837', '#d1d5db'], fill: '#c2e699',
      stroke: '#ffffff', strokeWidth: 0.5, fillOpacityFactor: 0.65}, attribution: sourceCredit,
    source: {sourceId: lock.massenviroscreen.sourceId, archiveSha256: configuration.sources[0].archive.uncompressedSha256,
      interpretation: 'Original statewide percentiles and GEOIDs; added exercise_flood_band is a display category only.'}},
  {id: 'ma-exercise-conservation', file: 'conservation.geojson', title: 'Historical Berkshire ACECs (16 municipal parts)',
    geometry: 'MultiPolygon', style: {renderer: 'category', categoryField: 'NAME', fill: '#8b486c',
      palette: ['#3b8b75', '#8771a6', '#b57b38', '#4489a8', '#a45a72'], stroke: '#6b234e', strokeWidth: 1.5, fillOpacityFactor: 0.15},
    attribution: sourceCredit, source: {existingCatalogDatasetId: lock.conservation.existingCatalogDatasetId,
      sourceVersion: lock.conservation.sourceVersion, inputSha256: lock.conservation.sha256,
      interpretation: 'Descriptive original-installation identity only; historical planning archive, unknown export date.'}},
  {id: 'ma-exercise-flood', file: 'nfhl.geojson', title: 'Retained FEMA polygons matching plant points (July 2025)',
    geometry: 'MultiPolygon', style: {renderer: 'single', fill: '#2863bd', stroke: '#174b9a', strokeWidth: 1, fillOpacityFactor: 0.3},
    attribution: lock.floodZones.attribution, source: {itemId: lock.floodZones.itemId, inputSha256: lock.floodZones.sha256,
      interpretation: lock.floodZones.captureScope}},
  {id: 'ma-exercise-plants', file: 'assets.geojson', title: 'Derived plant screening results (criticality unknown)',
    geometry: 'Point', style: {renderer: 'single', fill: '#133a45', stroke: '#ffffff', strokeWidth: 1, radius: 5},
    attribution: lock.infrastructure.attribution + '; ' + sourceCredit + '; FEMA',
    source: {parentInputLockSha256: sha256(lockBytes), interpretation: 'New derived result, not a change to any parent Layer or proof of impact.'}}
];
const entries = {}, references = [], geojsonByLayerId = new Map();
for (const spec of specifications) {
  let bytes = analyzed.get(spec.file);
  let collection = JSON.parse(bytes);
  if (spec.id === 'ma-exercise-context') {
    collection = {...collection, features: collection.features.map(feature => {
      const value = validPercentile(feature.properties.CLIMpctilFLD);
      const start = value === null ? null : Math.min(4, Math.floor(value / 20)) * 20;
      return {...feature, properties: {...feature.properties, exercise_flood_band: start === null ? 'Missing' : `${start}–${start + 20}`}};
    })};
    bytes = jsonBytes(collection);
  }
  const checksum = sha256(bytes);
  entries[`assets/${checksum}.geojson`] = bytes;
  references.push({layerId: spec.id, checksum});
  geojsonByLayerId.set(spec.id, collection);
}
const definition = emptyMapDefinition({colorMode: 'light', activeLayerId: 'ma-exercise-plants',
  persistence: {mode: 'browser-personal', uploaded: false, published: false},
  mapViews: [{id: 'default', title: 'Western Massachusetts', center: [-73.0, 42.4], zoom: 8.5, pitch: 0, bearing: 0}],
  basemaps: [{basemapId: 'blank', title: 'Blank canvas', visible: true, opacity: 1, order: 0}],
  layers: specifications.map((spec, order) => ({layerId: spec.id, datasetId: spec.id, title: spec.title,
    sourceType: 'geojson-object', geometryType: spec.geometry, visible: true, order, opacity: 1,
    style: spec.style, labels: {enabled: false, field: spec.geometry === 'Point' ? 'plant_name' : 'NAME'},
    attribution: spec.attribution, metadata: {source: spec.source,
      rights: {massgisGuidance: 'https://www.mass.gov/info-details/learn-about-massgis-data',
        eiaPolicy: lock.infrastructure.rightsUrl, sourceCredit: spec.attribution,
        note: 'See accompanying source/rights.md and source/berkshires-provenance.json. No new license is asserted over source data.'}, curated: {
      description: spec.source.interpretation, attribution: spec.attribution,
      license: 'Provider public-domain guidance; preserve source credit, custody and dated scope. See rights.md.',
      methodsSha256: sha256(analyzed.get('methods.json')), sourceLockSha256: sha256(lockBytes)}}}))});
entries['project.json'] = strToU8(JSON.stringify(definition));
entries['manifest.json'] = strToU8(JSON.stringify({schemaVersion: 'opengeo.local-project-bundle.1.0.0', title, references,
  dependencies: [...specifications.map(spec => ({layerId: spec.id, mode: 'included', attribution: spec.attribution,
    license: 'See accompanying source/rights.md; provider public-domain guidance with source credit and limitations.'})),
  {kind: 'basemap', id: 'blank', mode: 'included'}, {kind: 'viewer-software', mode: 'excluded'}],
  completeness: 'Editable local Project with checked source/context and new derived results. Studio software is not included.'}));
const project = zipSync(entries, {level: 6, mtime: new Date(1980, 0, 1)});
const restored = await new LocalProjectStore().inspectBackup(project);
assert.equal(restored.definition.layers.length, 4);
for (const [id, collection] of geojsonByLayerId) assert.deepEqual(restored.geojsonByLayerId.get(id), collection);
assert.equal(restored.definition.layers[0].style.categoryField, 'exercise_flood_band');

const files = new Map([...sourceFiles].map(([name, bytes]) => ['source/' + name, bytes]));
files.set('massachusetts-energy.opengeo-project.zip', Buffer.from(project));
files.set('massachusetts-energy.publication-source.zip', Buffer.from(await publication.blob.arrayBuffer()));
files.set('package-manifest.json', jsonBytes({schemaVersion: 1, sourceLockSha256: sha256(lockBytes),
  analysisManifestSha256: sha256(manifestBytes), projectRoundTripLayers: 4, publicationRoundTripFiles: sourceFiles.size,
  catalogWrites: 0, providerRequests: 0, rightsStatus: 'unreviewed',
  files: [...files].map(([name, bytes]) => ({name, bytes: bytes.length, sha256: sha256(bytes)}))}));
console.log(JSON.stringify({output, projectBytes: project.length, publicationBytes: publication.blob.size,
  publicationRoundTripFiles: sourceFiles.size, projectRoundTripLayers: 4,
  files: await writeOutputs(output, files)}, null, 2));
