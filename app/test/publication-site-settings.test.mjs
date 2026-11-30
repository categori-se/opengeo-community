import assert from 'node:assert/strict';
import {it} from 'node:test';
import {JSDOM} from 'jsdom';
import {PublicationSiteSettings} from '../src/components/PublicationSiteSettings.js';
import {defaultSiteConfiguration,updateManagedSiteSource} from '../src/lib/publicationSiteConfiguration.js';
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const button=(root,label)=>[...root.querySelectorAll('button')].find(b=>b.textContent===label);
async function fixture(run,{config,files,stale=false}={}){
  const dom=new JSDOM('<body>'),before=globalThis.document;globalThis.document=dom.window.document;
  try{
    const reads=[],applied=[],routes=[];let current=true;
    const settings=defaultSiteConfiguration({title:'GIS library',pages:[{name:'Water',path:'/water',sourcePath:'src/water.md',section:'data',listed:true}]});
    const sources={'observablehq.config.js':config??updateManagedSiteSource('export default {root:"src"};',settings),'src/water.md':'---\ntitle: Comprehensive water analysis\n---\n\n# Detailed analysis\n\n```js\ndisplay(map);\n```\n',...files};
    const root=PublicationSiteSettings({getContext:async()=>({framework:true,title:'GIS library',paths:Object.keys(sources),sourceRoot:'src',assertCurrent:()=>{if(!current)throw Error('The publication account changed');},readText:async path=>{reads.push(path);return sources[path];}}),
      apply:async value=>{value.context.assertCurrent();applied.push(value);},onAddresses:()=>routes.push('addresses')});document.body.append(root);
    await run({dom,root,reads,applied,routes,invalidate:()=>{current=false;}});
  }finally{globalThis.document=before;dom.window.close();}
}

it('opens lazily, edits listing and draft separately, and applies through the working draft',async()=>fixture(async({dom,root,reads,applied,routes})=>{
  assert.deepEqual(reads,[]);button(root,'Choose publishing address…').click();assert.deepEqual(routes,['addresses']);
  button(root,'Open site controls').click();await tick();assert.deepEqual(reads,['observablehq.config.js','src/water.md']);
  const edit=(name,value)=>{const input=root.querySelector(`[aria-label="${name}"]`);if(input.type==='checkbox')input.checked=value;else input.value=value;input.dispatchEvent(new dom.window.Event('input'));};
  edit('Website title','A detailed evidence library');edit('List in navigation',false);edit('Keep page as draft',true);
  assert.equal(applied.length,0);assert.match(root.querySelector('[role="status"]').textContent,/not been applied/);
  button(root,'Apply site changes to draft').click();await tick();assert.equal(applied.length,1);
  assert.equal(applied[0].settings.title,'A detailed evidence library');assert.equal(applied[0].settings.pages[0].listed,false);assert.equal(applied[0].settings.pages[0].draft,true);
  assert.deepEqual(applied[0].editedDrafts,['src/water.md']);assert.match(root.textContent,/current public edition stays unchanged/);
}));

it('rejects stale-account applies and preserves fields for recovery',async()=>fixture(async({dom,root,applied,invalidate})=>{
  button(root,'Open site controls').click();await tick();const name=root.querySelector('[aria-label="Website title"]');name.value='New title';name.dispatchEvent(new dom.window.Event('input'));invalidate();
  button(root,'Apply site changes to draft').click();await tick();assert.equal(applied.length,0);assert.match(root.querySelector('[role="status"]').textContent,/account changed/);assert.equal(name.value,'New title');
}));

it('never treats hiding a separately managed page as withdrawing it',async()=>fixture(async({root,reads})=>{
  button(root,'Open site controls').click();await tick();button(root,'Add a website link').click();await tick();
  assert.equal(root.querySelector('[aria-label="Keep page as draft"]').disabled,true);assert.match(root.textContent,/separately managed page/);assert.deepEqual(reads,['observablehq.config.js','src/water.md']);
}));


it('binds an existing trailing-slash navigation URL to its own source without duplicate entries',async()=>{
  const settings=defaultSiteConfiguration({title:'Existing site',pages:[{name:'Water',path:'/water/',section:'data',listed:true}]});
  await fixture(async({dom,root,reads,applied})=>{
    button(root,'Open site controls').click();await tick();
    assert.equal(root.querySelector('[aria-label="Website page"]').options.length,1);
    assert.deepEqual(reads,['observablehq.config.js','src/water.md']);
    const draft=root.querySelector('[aria-label="Keep page as draft"]');assert.equal(draft.disabled,false);
    draft.checked=true;draft.dispatchEvent(new dom.window.Event('input'));
    button(root,'Apply site changes to draft').click();await tick();
    assert.equal(applied.length,1);assert.equal(applied[0].settings.pages[0].sourcePath,'src/water.md');
    assert.equal(applied[0].settings.pages[0].listed,true);assert.equal(applied[0].settings.pages[0].draft,true);
  },{config:updateManagedSiteSource('export default {root:"src"};',settings)});
});
