import assert from 'node:assert/strict';
import {it} from 'node:test';
import {mkdtemp,mkdir,writeFile,readFile,access,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeConfig} from '@observablehq/framework/dist/config.js';
import {build,FileBuildEffects} from '@observablehq/framework/dist/build.js';
import {Telemetry} from '@observablehq/framework/dist/telemetry.js';
import {defaultSiteConfiguration,updateManagedSiteSource,setMarkdownDraft} from '../src/lib/publicationSiteConfiguration.js';

it('Framework builds an unlisted page but excludes a draft from output and navigation',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'opengeo-site-controls-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const source=join(dir,'src'),output=join(dir,'dist');await mkdir(source);
  // Keep route/build manifests and the optional-library index in the fixture.
  const cache=join(source,'.observablehq/cache');await mkdir(cache,{recursive:true});
  // Plain Markdown never executes these optional libraries. Seed only the local
  // version index consulted while bundling Framework's client, without fetching
  // library code or depending on an untracked developer cache.
  for(const name of ['react','react-dom','@observablehq/sample-datasets','lodash','arquero','apache-arrow','d3','echarts','htl','leaflet','mapbox-gl','@observablehq/plot','topojson-client','@observablehq/inputs','d3-dsv','parquet-wasm'])await mkdir(join(cache,'_npm',name+'@0.0.0'),{recursive:true});
  const settings=defaultSiteConfiguration({title:'Evidence library',pages:[
    {name:'Ready',path:'/ready',sourcePath:'src/ready.md',section:'data',listed:true},
    {name:'Draft',path:'/draft',sourcePath:'src/draft.md',section:'data',listed:true,draft:true},
    {name:'Unlisted',path:'/unlisted',sourcePath:'src/unlisted.md',section:'guides',listed:false}]});
  const text=updateManagedSiteSource('export default {search:false,style:null,toc:false,globalStylesheets:[]};',settings);
  const authored=(await import('data:text/javascript;base64,'+Buffer.from(text).toString('base64'))).default;
  for(const [path,body]of [['index.md','# Evidence library\n'],['ready.md','# Ready\n\nDetailed public analysis.\n'],
    ['unlisted.md','# Unlisted\n\nAccessible by its URL.\n'],['draft.md',setMarkdownDraft('# Draft\n\nPrivate draft text.\n',true)]])await writeFile(join(source,path),body);
  const config=normalizeConfig({...authored,root:source,output});
  const logger={log(){},error(){},warn(){}};
  const effects=new FileBuildEffects(output,join(source,'.observablehq/cache'),logger);
  // This fixture requires no provider or paid-service requests.
  t.mock.method(globalThis,'fetch',()=>{throw Error('The compiler check must stay offline');});
  t.mock.method(Telemetry,'record',()=>{});
  await build({config},effects);
  await access(join(output,'ready.html'));await access(join(output,'unlisted.html'));
  await assert.rejects(access(join(output,'draft.html')));
  const html=await readFile(join(output,'index.html'),'utf8');
  assert.match(html,/Techniques/);assert.match(html,/\/ready/);assert.doesNotMatch(html,/href="[^"]*\/draft/);assert.doesNotMatch(html,/Private draft text/);
});
