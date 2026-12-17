import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import {unzipSync, strFromU8} from 'fflate';
import {normalizeExportPresentation, exportFragmentOptions} from '../src/lib/exportMapView.js';
import {compilePortableMapArtifact, verifyPortableMapArtifact} from '../src/lib/portableMapArtifact.js';
import {compileDeveloperMapBundle} from '../src/lib/developerMapBundle.js';
import {inspectStaticMapLayers} from '../src/lib/staticMapExport.js';
import {nativeProjectViewRuntime} from '../scripts/build-maplibre-render-bundle.mjs';

const options = async () => {
  const candidates = inspectStaticMapLayers({style: {version: 8, sources: {points: {type: 'geojson', attribution: 'Source A', data: {type: 'FeatureCollection', features: []}}},
    layers: [{id: 'points', type: 'circle', source: 'points', paint: {'circle-color': '#e22'}}]},
    layers: [{layerId: 'points', title: 'Stations'}], handles: new Map([['points', {sourceId: 'points', layerIds: ['points']}]])});
  return {title: 'Survey', candidates, selectedIds: ['points'], runtimeJs: 'window.maplibregl={};', runtimeCss: '', runtimeLicense: 'BSD',
    nativeRuntime: await nativeProjectViewRuntime(),
    presentation: {title: 'Export title', notes: 'Read these data carefully.', components: {legend: 'show'}, views: [
      {id: 'current', title: 'Country', camera: {center: [0, 0], zoom: 2, pitch: 0, bearing: 0}},
      {id: 'detail', title: 'Detail', camera: {center: [12, 25], zoom: 7, pitch: 0, bearing: 0}}
    ], viewId: 'current'}};
};
class MapPeer {
  constructor(options) {this.events = new Map(); this.style = structuredClone(options.style); this.camera = {center: options.center, zoom: options.zoom, pitch: options.pitch, bearing: options.bearing}; this.removes = 0;}
  on(type, fn) {if (!this.events.has(type)) this.events.set(type, new Set()); this.events.get(type).add(fn);}
  off(type, fn) {this.events.get(type)?.delete(fn);}
  emit(type, value) {for (const fn of [...this.events.get(type) ?? []]) fn(value);}
  addLayer(layer) {this.style.layers.push(structuredClone(layer));}
  addImage() {} resize() {} remove() {this.removes++;}
  getCenter() {return {toArray: () => [...this.camera.center]};} getZoom() {return this.camera.zoom;} getPitch() {return this.camera.pitch;} getBearing() {return this.camera.bearing;}
  jumpTo(view) {Object.assign(this.camera, structuredClone(view)); this.emit('moveend');}
  getLayoutProperty(id, key) {return this.style.layers.find(layer => layer.id === id)?.layout?.[key];}
  setLayoutProperty(id, key, value) {const layer = this.style.layers.find(layer => layer.id === id); layer.layout ??= {}; layer.layout[key] = value;}
  setFilter(id, value) {this.style.layers.find(layer => layer.id === id).filter = value;}
}

test('presentation options reject unsupported/unsafe fields and preserve required source information', () => {
  for (const value of [{components: {sources: false}}, {components: {map: 'hide'}}, {layout: 'arbitrary'}, {notes: 'x'.repeat(4001)},
    {height: 'url(https://invalid)'}, {width: '999999px'}, {components: []}, {sourceUrl: 'https://invalid'}]) assert.throws(() => normalizeExportPresentation(value));
  assert.deepEqual(exportFragmentOptions('#layout=map-first&legend=hide&inset=show&view=detail'), {layout: 'map-first', viewId: 'detail', components: {legend: 'hide', inset: 'show'}});
  for (const hash of ['#sources=hide', '#legend=show&legend=hide', '#onload=alert(1)', '#menu=maybe']) assert.throws(() => exportFragmentOptions(hash));
});

test('HTML, manifest and developer module bind presentation defaults and preserve legacy payload shape', async () => {
  const input = await options(); input.runtimeCss = 'body{margin:0}';
  const first = await compilePortableMapArtifact(input);
  await verifyPortableMapArtifact(new Blob([first.html]), first.manifest);
  assert.deepEqual(Object.keys(first.payload).sort(), ['title', 'mode', 'view', 'style', 'controls', 'images'].sort());
  assert.match(first.html, /opengeo.viewer.connect.2/); assert.equal(first.manifest.presentation.viewId, 'current');
  assert(first.html.includes('"opengeo.viewer.connect.1"'), 'Frozen v2 isolated consumers must still detect their exact bridge marker');
  assert.equal(first.manifest.build.runtime.presentationSha256.length, 64);
  const other = await compilePortableMapArtifact({...input, presentation: {...input.presentation, viewId: 'detail'}});
  assert.deepEqual(other.payload.view.center, [12, 25]);
  assert.notEqual(first.manifest.build.inputChecksumSha256, other.manifest.build.inputChecksumSha256);
  assert.notEqual(first.manifest.output.checksumSha256, other.manifest.output.checksumSha256);
  const result = await compileDeveloperMapBundle({...input, compiled: first});
  const files = unzipSync(new Uint8Array(await result.blob.arrayBuffer()));
  assert(files['iframe.mjs']); assert.equal(result.manifest.viewer.version, 3);
  const altered = {...first, presentation: {...first.presentation, notes: 'Changed'}};
  await assert.rejects(compileDeveloperMapBundle({...input, compiled: altered}), /presentation|differs/);
  const {compilePublicationMapHandoff} = await import('../src/lib/publicationMapHandoff.js');
  const {readPublicationSourceArchive} = await import('../src/lib/publicationSourceArchive.js');
  const handoff = await compilePublicationMapHandoff(first);
  const restored = await readPublicationSourceArchive(handoff.blob);
  assert.equal(restored.manifest.metadata.rightsStatus, 'unreviewed');
  const retainedHtml = restored.files.find(file => file.relativePath === 'index.html');
  const retainedManifest = JSON.parse(await restored.files.find(file => file.relativePath === 'index.html.artifact.json').blob.text());
  await verifyPortableMapArtifact(retainedHtml.blob, retainedManifest);
  assert.equal(retainedManifest.presentation.notes, 'Read these data carefully.');
});

test('native consumers customize independent instances, named cameras and panels without replacing the map', async () => {
  const input = await options(); input.runtimeCss = 'body{margin:0}';
  const compiled = await compilePortableMapArtifact(input);
  const {blob} = await compileDeveloperMapBundle({...input, compiled});
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
  const {createView} = await import(`data:text/javascript;base64,${Buffer.from(strFromU8(files['map.mjs'])).toString('base64')}`);
  const dom = new JSDOM('<body></body>');
  const controller = new AbortController();
  const a = createView({maplibre: {Map: MapPeer}, document: dom.window.document, signal: controller.signal,
    title: '<img src=x onerror=alert(1)>', viewId: 'detail', components: {legend: false}, height: 320});
  const b = createView({maplibre: {Map: MapPeer}, document: dom.window.document});
  dom.window.document.body.append(a, b);
  try {
    a.map.emit('load'); b.map.emit('load'); await Promise.all([a.ready, b.ready]);
    assert.equal(a.getPresentation().viewId, 'detail'); assert.deepEqual(a.getCamera().center, [12, 25]);
    assert.equal(a.getLayoutState().effective.legend, false); assert.equal(b.getLayoutState().effective.legend, true);
    assert.equal(a.querySelector('img'), null); assert.match(a.querySelector('h2').textContent, /<img/);
    const map = a.map, camera = a.getCamera();
    assert.throws(() => a.update({camera: {zoom: 10}, components: {sources: false}}));
    assert.deepEqual(a.getCamera(), camera);
    a.update({title: 'Host title', notes: 'Host notes', layout: 'map-first', components: {inset: true}, viewId: 'current'});
    assert.equal(a.map, map); assert.equal(a.getCamera().zoom, 2); assert.equal(a.getPresentation().notes, 'Host notes');
    assert.equal(a.getLayoutState().effective.sources, true);
    const legend = a.querySelector('[aria-label="Legend panel"]'); legend.value = 'show'; legend.dispatchEvent(new dom.window.Event('change'));
    a.update({camera: {zoom: 4}}); assert.equal(a.getLayoutState().effective.legend, true, 'Unrelated host updates preserve local panel choices');
    a.setSelection([{properties: {description: 'x'.repeat(1200)}}]);
    assert.match(a.querySelector('[data-component=inspector]').textContent, /shortened here/);
    assert.equal(a.getSelection()[0].properties.description.length, 1200);
    a.resize({width: 390, height: 240}); assert.equal(a.style.width, '390px');
    assert.equal(a.querySelector('.opengeo-native-map-canvas').style.height, '240px');
    controller.abort(); a.dispose(); assert.equal(map.removes, 1); assert.throws(() => a.update({}), /disposed/);
    assert.equal(b.map.removes, 0);
  } finally {a.dispose(); b.dispose(); dom.window.close();}
});
