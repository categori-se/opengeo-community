import assert from 'node:assert/strict';import {test} from 'node:test';import {readFile} from 'node:fs/promises';
import {publicSourceCatalog} from '../src/lib/publicSourceCatalog.js';import {canvasRasterSource} from '../src/lib/canvasRasterSource.js';import {LocalProjectStore} from '../src/lib/localProjectStore.js';import {emptyMapDefinition} from '../src/lib/mapDefinition.js';import {restoreBrowserCatalogLayers} from '../src/lib/browserCatalogRestore.js';import {openlayersCanvasCompatibility,canvasFeaturePaint} from '../src/lib/openlayersCanvasContent.js';
const examples=JSON.parse(await readFile(new URL('../src/data/public-source-examples.json',import.meta.url))).entries,catalog=publicSourceCatalog(examples);
test('all eleven references provide composable Layers and valid Canvas sources without acquisition',async()=>{
 for(const entry of catalog){const candidate=await entry.load();assert.equal(candidate.layer.browserCatalogId,entry.id);assert.ok(canvasRasterSource(candidate.layer));assert.notEqual(openlayersCanvasCompatibility({layers:[candidate.layer]}).entries[0].status,'unavailable');}
});
test('portable raster Projects restore Catalog endpoints while retaining analyst presentation',async()=>{
 const layer=structuredClone(catalog.find(e=>e.id==='public-source-gebco-wms').layer);layer.title='Ocean context';layer.opacity=.4;
 const store=new LocalProjectStore({catalog});const saved=await store.prepare(emptyMapDefinition({layers:[layer]}));assert.equal(saved.assets.size,0);const forged=structuredClone(saved.definition);forged.layers[0].sourceUrl='https://unreviewed.example.org/wms';
 const reopened=store.validate(forged,[]).layers[0];assert.equal(reopened.sourceUrl,layer.sourceUrl);assert.equal(reopened.title,'Ocean context');assert.equal(reopened.opacity,.4);
 let vectorChanges=0;const results=await restoreBrowserCatalogLayers({layers:[reopened],catalog,dataByLayerId:new Map(),isCurrent:()=>true,onData:()=>vectorChanges++,onStatus:()=>{}});assert.equal(results[0].status,'restored');assert.equal(vectorChanges,0);
});
test('WMS Canvas tiles use a real Web Mercator extent rather than an unresolved placeholder',()=>{
 const entry=catalog.find(e=>e.id==='public-source-gebco-wms');const tile=canvasRasterSource(entry.layer).tileUrl([0,0,0]);const bbox=new URL(tile).searchParams.get('BBOX').split(',').map(Number);assert.ok(bbox.every(Number.isFinite));assert.ok(bbox[0]<-20037500&&bbox[3]>20037500);assert.doesNotMatch(tile,/\{bbox/);
});
test('MassGIS graduated classes retain exact threshold and missing-value semantics in Canvas',()=>{
 const layer={style:{renderer:'graduated',graduated:{field:'p_pm25',breaks:[20,40,60,80],colors:['#111111','#333333','#555555','#777777','#999999'],noDataColor:'#abcdef'}}};
 assert.equal(canvasFeaturePaint(layer,{properties:{p_pm25:40}}).fill,'#555555');assert.equal(canvasFeaturePaint(layer,{properties:{p_pm25:'40'}}).fill,'#abcdef');
});
