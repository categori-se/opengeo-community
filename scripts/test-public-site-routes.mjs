import assert from 'node:assert/strict';
import vm from 'node:vm';
import {routeInventory,cloudFrontFunction} from './public-site-routes.mjs';

// Real route shapes exercise both native flat pages and mounted publications.
const paths=['index.html','datasets/index.html','datasets/worldcover.html',
  'methods/index.html','toolkit/visualization/leaflet.html','learning/index.html',
  'learning/raster-vector-representation.html','learning/grid-extension.html',
  'map-folio/index.html','map-folio/temane/index.html','marine-data/index.html',
  'icimod-bhutan/index.html','noaa-coastal-imagery/reading-beyond-visible/index.html',
  'noaa-coastal-imagery/index.html','noaa-coastal-imagery/project.html','publisher-check/framework/index.html','publisher-check/html/index.html','publisher-check/framework/methods.html',
  'public-demo.html','_file/downloads/report.html'];
const rows=routeInventory(paths);
// Retained publication documents must not override its public retirement.
const retainedRows=routeInventory([...paths,'map-bounds-kba/index.html']);
assert.equal(rows.length,paths.length-1,'Downloadable HTML is not an article');
assert.equal(rows.find(r=>r.physical==='/noaa-coastal-imagery/project').canonical,'/projects/noaa-coastal-imagery/project');
assert.equal(rows.find(r=>r.physical==='/publisher-check/framework').canonical,'/projects/publisher-check/framework/');
assert.equal(rows.find(r=>r.physical==='/publisher-check/framework/methods').directory,false);
for(const redirectLegacy of [false,true]){
  const context=vm.createContext({});
  vm.runInContext(cloudFrontFunction(retainedRows,{redirectLegacy}),context);
  const call=(uri,{method='GET',host='opengeo.tools',querystring={}}={})=>context.handler({request:{uri,method,headers:{host:{value:host}},querystring}});
  for(const prefix of ['/map-bounds-kba','/projects/map-bounds-kba']){
    for(const suffix of ['','/','.html','/index','/index/','/index.html']){
      for(const method of ['GET','HEAD']){
        const result=call(prefix+suffix,{method,querystring:{q:{value:'a%20b'},tag:{multiValue:[{value:'x'},{value:'y'}]}}});
        assert.equal(result.statusCode,301,prefix+suffix);
        assert.equal(result.headers.location.value,'/projects/?q=a%20b&tag=x&tag=y');
      }
    }
    assert.equal(call(prefix+'/',{method:'POST'}).uri,prefix+'/');
    assert.equal(call(prefix+'/',{host:'studio.opengeo.tools'}).uri,prefix+'/');
    assert.equal(call(prefix+'-extra/').uri,prefix+'-extra/');
    assert.equal(call(prefix+'/original/source.html').uri,prefix+'/original/source.html');
  }
  for(const row of rows){
    const result=call(row.canonical);
    assert.equal(result.statusCode,undefined,row.canonical);
    assert.equal(result.uri,row.physical==='/marine-data'?'/projects/marine-data/index.html':row.physical==='/'?'/index.html':row.physical+(row.directory?'/index.html':'.html'));
    for(const file of row.files){const uri='/'+file,result=call(uri);if(uri!==row.canonical&&redirectLegacy){assert.equal(result.statusCode,301);assert.equal(result.headers.location.value,row.canonical);}else if(!redirectLegacy)assert.equal(result.uri,uri);}
  }
  for(const [request,physical]of[
    ['/techniques/foundations/_import/a.js','/learning/_import/a.js'],
    ['/guides/_file/a.json','/learning/_file/a.json'],
    [new URL('../../_observablehq/a.css','https://opengeo.tools/techniques/toolkit/visualization/leaflet').pathname,'/_observablehq/a.css'],
    ['/techniques/_observablehq/a.css','/_observablehq/a.css'],
    ['/projects/_import/temane/a.js','/map-folio/_import/temane/a.js'],
    ['/projects/map-folio/_file/a.json','/map-folio/_file/a.json'],
    ['/projects/map-bounds-kba/_file/a.json','/map-bounds-kba/_file/a.json'],
    ['/map-bounds-kba/_file/a.json','/map-bounds-kba/_file/a.json'],
    ['/data/icimod-bhutan/_file/a.json','/icimod-bhutan/_file/a.json'],
    ['/projects/studio-demo/_observablehq/a.css','/_observablehq/a.css'],
    ['/projects/marine-data/_import/a.js','/projects/marine-data/_import/a.js']
  ])assert.equal(call(request).uri,physical,request);
  for(const [request,want]of[['/projects/noaa-coastal-imagery/index.html','/data/noaa-coastal-imagery/'],['/data/noaa-coastal-imagery/project.html','/projects/noaa-coastal-imagery/project'],['/techniques/foundations/grid-extension.html','/guides/grid-extension']])assert.equal(call(request).headers.location.value,want);
  assert.equal(call('/unknown/page').uri,'/unknown/page');
  assert.equal(call('/datasets/worldcover',{method:'POST'}).uri,'/datasets/worldcover');
  assert.equal(call('/api/projects',{host:'studio.opengeo.tools'}).uri,'/api/projects');
  assert.equal(call('/p/marine-data/_file/a.json',{host:'pages.studio.opengeo.tools'}).uri,'/p/marine-data/_file/a.json');
  const marine=call('/p/marine-data/',{host:'pages.studio.opengeo.tools'});
  if(redirectLegacy){assert.equal(marine.headers.location.value,'https://opengeo.tools/projects/marine-data/');assert.equal(call('/datasets/worldcover',{querystring:{q:{value:'a%20b'},tag:{multiValue:[{value:'x'},{value:'y'}]}}}).headers.location.value,'/data/worldcover?q=a%20b&tag=x&tag=y');}
  else assert.equal(marine.uri,'/p/marine-data/');
}
console.log('Public section routes: document variants, retirement, assets, rollout mode, host/method guards and queries pass');
