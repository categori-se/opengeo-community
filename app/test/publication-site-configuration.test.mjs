import assert from 'node:assert/strict';
import {it} from 'node:test';
import {defaultSiteConfiguration,normalizeSiteConfiguration,siteNavigationPages,readManagedSiteConfiguration,
  updateManagedSiteSource,pageRoute,pageRenamePlan,setMarkdownDraft,markdownDraft} from '../src/lib/publicationSiteConfiguration.js';

const site=()=>defaultSiteConfiguration({title:'OpenGeo.Tools',pages:[
  {name:'Water',path:'/datasets/water',sourcePath:'src/datasets/water.md',section:'data',listed:true,order:1},
  {name:'Private draft',path:'/datasets/future',sourcePath:'src/datasets/future.md',section:'data',listed:true,draft:true,order:0},
  {name:'Unlisted',path:'/guide',section:'guides',listed:false}]});
const load=source=>import('data:text/javascript;base64,'+Buffer.from(source).toString('base64'));

it('keeps source configuration and rich runtime options while updating both navigation surfaces',async()=>{
  const original='// export default is documentation\nconst note = `example:\nexport default {}`;\nexport const retained = 42;\nexport default {root:"src", custom:{interactive:true}, head:()=>"<script src=\"/map.js\"></script>"};\n'.replace('head:()=>"<script src=\"/map.js\"></script>"','head:()=>`<script src="/map.js"></script>`');
  const managed=updateManagedSiteSource(original,site()),compiled=await load(managed);
  assert.equal(compiled.retained,42);assert.equal(compiled.default.custom.interactive,true);
  assert.match(compiled.default.head(),/map.js/);assert.deepEqual(compiled.default.theme,['air','near-midnight','wide']);
  assert.deepEqual(compiled.default.pages,siteNavigationPages(site()));
  assert.match(compiled.default.header,/Data/);assert.doesNotMatch(compiled.default.header,/Private draft/);
  assert.deepEqual(readManagedSiteConfiguration(managed),site());
  const next=site();next.title='Detailed GIS $& /* opengeo:site-settings:end */';next.sections[0].label='Evidence';
  const updated=updateManagedSiteSource(managed,next);
  assert.equal((await load(updated)).default.title,next.title);
  assert.match((await load(updated)).default.header,/Evidence/);
  assert.equal(updated.split('const __opengeoAuthoredConfiguration').length,2,'one wrapper across repeated saves');
  assert.deepEqual(readManagedSiteConfiguration(updated),next);
  const attributed=await load(updateManagedSiteSource('export default {footer:()=>"Required provider attribution"};',site()));
  assert.match(attributed.default.footer({}),/Required provider attribution/);
});

it('validates URLs, duplicate aliases, sections and inert labels',async()=>{
  for(const path of ['//evil.example/x','/../secret','/a/./b','/a?token=secret','/a#frag','/x%2fsecret','/a\\b','https://evil.example']){
    const value=site();value.pages[0].path=path;assert.throws(()=>normalizeSiteConfiguration(value),/URL/);
  }
  const duplicate=site();duplicate.pages[2].path='/datasets/water.html';assert.throws(()=>normalizeSiteConfiguration(duplicate),/distinct/);
  const unknown=site();unknown.pages[0].section='missing';assert.throws(()=>normalizeSiteConfiguration(unknown),/section/);
  const labels=site();labels.sections[0].label='<img onerror="run()">';
  assert.doesNotMatch((await load(updateManagedSiteSource('export default {};',labels))).default.header,/<img/);
  assert.throws(()=>updateManagedSiteSource('export {config as default};',site()),/direct export default/);
  assert.throws(()=>readManagedSiteConfiguration('/* opengeo:site-settings:start */{}'),/repair/);
});

it('changes only the draft field and preserves detailed Markdown, cells, BOM and CRLF',()=>{
  const body='\ufeff---\r\ntitle: Rich analysis\r\nlayout: wide\r\n---\r\n# Details\r\n\r\n```js\r\ndisplay(map);\r\n```\r\n';
  const draft=setMarkdownDraft(body,true);assert.equal(markdownDraft(draft),true);assert.equal(markdownDraft(setMarkdownDraft(draft,false)),false);
  assert.match(draft,/layout: wide\r\ndraft: true\r\n/);assert(draft.endsWith(body.slice(body.indexOf('# Details'))));
  assert(draft.startsWith('\ufeff'));assert.equal(setMarkdownDraft(draft,true),draft);
  assert.equal(markdownDraft(setMarkdownDraft('# Ordinary\n',true)),true);
});

it('keeps root routing, prevents collisions and preserves dependencies with redirects',()=>{
  assert.equal(pageRoute('src/index.md','src'),'/');assert.equal(pageRoute('src/datasets/index.md','src'),'/datasets');
  const base={sourcePath:'src/datasets/water.md',sourceRoot:'src',paths:['src/index.md','src/datasets/water.md'],entryPath:'src/index.md'};
  assert.equal(pageRenamePlan({...base,path:'/datasets/water.html'}),null);
  const plan=pageRenamePlan({...base,path:'/datasets/water-history'});assert.equal(plan.to,'src/datasets/water-history.md');assert.match(plan.redirect,/0;url=\/datasets\/water-history/);
  assert.throws(()=>pageRenamePlan({...base,path:'/other/water'}),/same folder/);
  assert.throws(()=>pageRenamePlan({...base,path:'/datasets/existing',paths:[...base.paths,'src/datasets/existing/index.md']}),/already/);
  assert.throws(()=>pageRenamePlan({...base,sourcePath:'src/index.md',path:'/renamed'}),/home page/);
});
