import assert from 'node:assert/strict';
import {it} from 'node:test';
import {JSDOM} from 'jsdom';
import {CompositionDirectory} from '../src/components/CompositionDirectory.js';
it('lists authored identities, retries pagination without skipping, and searches through the adapter', async () => {
  const dom = new JSDOM('<body></body>'); const previous = globalThis.document; globalThis.document = dom.window.document;
  const calls = []; let fail = true;
  const record = index => ({id:`10000000-0000-4000-8000-${String(index).padStart(12,'0')}`,
    accessContainerId:'20000000-0000-4000-8000-000000000001',accessContainerName:'Shared workspace',
    name:`Project ${index}`,description:null,status:'active',version:1,updatedAt:'2026-09-19T12:00:00Z'});
  const root = CompositionDirectory({adapter:{kind:'api',listCompositions:async options => {
    calls.push(options);
    if(options.query) return [record(99)];
    if(options.offset && fail) throw Error('temporary');
    return options.offset ? [record(51)] : Array.from({length:50},(_,i)=>record(i+1));
  }}});
  document.body.append(root);
  const wait = async predicate => {for(let i=0;i<100;i++){if(predicate())return;await new Promise(r=>setTimeout(r,10));}assert.fail('directory did not settle');};
  try {
    await wait(()=>root.dataset.state==='ready');
    assert.equal(root.querySelectorAll('tbody tr').length,50);
    assert.match(root.querySelector('tbody a').href,/composition=/);
    const more=[...root.querySelectorAll('button')].find(b=>b.textContent==='Load more Projects');more.click();
    await wait(()=>root.dataset.state==='error'); fail=false;
    [...root.querySelectorAll('button')].find(b=>b.textContent==='Retry Projects').click();
    await wait(()=>root.dataset.state==='ready');
    assert.deepEqual(calls.map(c=>c.offset),[0,50,50]);
    assert.equal(root.querySelectorAll('tbody tr').length,51);
    const search=root.querySelector('input');search.value='new search';search.dispatchEvent(new dom.window.Event('input'));
    await wait(()=>calls.at(-1).query==='new search'&&root.dataset.state==='ready');
    assert.equal(calls.at(-1).offset,0);assert.equal(root.querySelectorAll('tbody tr').length,1);
  } finally {root.dispose();globalThis.document=previous;dom.window.close();}
});

it('excludes retained map tests, keeps raw pagination offsets and permits deliberate review', async () => {
  const dom=new JSDOM('<body></body>',{url:'https://studio.opengeo.tools/workspaces'});
  const previous=globalThis.document;globalThis.document=dom.window.document;
  const calls=[];
  const record={id:'10000000-0000-4000-8000-000000000001',accessContainerId:'20000000-0000-4000-8000-000000000001',accessContainerName:'Real project',name:'Real test-named research',status:'active',version:1,updatedAt:'2026-10-09T00:00:00Z'};
  const dummy={...record,id:'696ac547-47c9-4998-8610-a363bdc47d62',name:'Retained map acceptance'};
  const root=CompositionDirectory({adapter:{listCompositions:async options=>{calls.push(options.offset);return options.offset?[record]:Array.from({length:50},()=>dummy);}}});
  try {
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.equal(root.querySelectorAll('tbody tr').length,0);
    root.querySelector('[aria-label="Show testing Projects"]').checked=true;
    root.querySelector('[aria-label="Show testing Projects"]').dispatchEvent(new dom.window.Event('change'));
    assert.equal(root.querySelectorAll('tbody tr').length,1);
    [...root.querySelectorAll('button')].find(n=>n.textContent==='Load more Projects').click();
    await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(calls,[0,50]);
    const related=[...root.querySelectorAll('a')].find(a=>a.textContent==='Related publications');
    assert.equal(new URL(related.href).searchParams.get('projectContext'),record.accessContainerId);
  } finally {root.dispose();globalThis.document=previous;dom.window.close();}
});

it('restores warm filters, pages and scroll without refetching and refreshes invalidated metadata', async () => {
  const {createManagedDirectoryQueries} = await import('../src/lib/managedDirectoryQueries.js');
  const queries = createManagedDirectoryQueries(); queries.activate('verified-owner/account');
  const dom = new JSDOM('<body></body>'); const previous = globalThis.document; globalThis.document = dom.window.document;
  let calls = 0, root;
  const record = i => ({id: `10000000-0000-4000-8000-${String(i).padStart(12,'0')}`, name: `Water ${i}`, accessContainerId: '20000000-0000-4000-8000-000000000001', accessContainerName: 'Library',
    status: 'active', version: 1, updatedAt: '2026-12-16T12:00:00Z'});
  const adapter = {listCompositions: async options => {calls++; return options.offset ? [record(51)] : Array.from({length: 50}, (_, i) => record(i));}};
  const mount = () => {root = CompositionDirectory({adapter, queries, queryScope: 'verified-owner/account', isCurrent: async () => true}); document.body.replaceChildren(root);};
  const wait = async () => {for (let i = 0; i < 100; i++) {if (root.dataset.state === 'ready') return; await new Promise(resolve => setTimeout(resolve, 5));} assert.fail('list did not settle');};
  try {
    mount(); await wait();
    root.querySelector('input[type=search]').value = 'Water';
    root.querySelector('select').dispatchEvent(new dom.window.Event('change')); await wait();
    [...root.querySelectorAll('button')].find(button => button.textContent === 'Load more Projects').click(); await wait();
    root.scrollTop = 77;
    const count = calls;
    root.dispose(); mount();
    assert.equal(root.dataset.state, 'ready');
    assert.equal(root.querySelector('input[type=search]').value, 'Water');
    assert.equal(root.querySelectorAll('tbody tr').length, 51);
    assert.equal(root.scrollTop, 77); assert.equal(calls, count, 'Warm return must not read the summary API');
    queries.invalidate('compositions'); root.dispose(); mount(); await wait();
    assert.equal(calls, count + 1);
    assert.equal(root.querySelector('input[type=search]').value, 'Water', 'Metadata invalidation preserves scoped search preferences');
    assert.equal(root.querySelectorAll('tbody tr').length, 50);
  } finally {root?.dispose(); globalThis.document = previous; dom.window.close();}
});

it('preserves existing rows and retries a failed new search at offset zero', async () => {
  const dom = new JSDOM('<body></body>'); const previous = globalThis.document; globalThis.document = dom.window.document;
  const calls = []; let fail = false;
  const row = {id: '10000000-0000-4000-8000-000000000001', name: 'Original', accessContainerId: '20000000-0000-4000-8000-000000000001', accessContainerName: 'Library', status: 'active', version: 1, updatedAt: '2026-12-16T12:00:00Z'};
  const root = CompositionDirectory({adapter: {listCompositions: async options => {calls.push(options); if (fail) throw Error('temporary'); return [row];}}});
  document.body.append(root);
  const wait = async state => {for (let i = 0; i < 100; i++) {if (root.dataset.state === state) return; await new Promise(resolve => setTimeout(resolve, 5));} assert.fail('list did not settle');};
  try {
    await wait('ready'); fail = true;
    root.querySelector('input').value = 'new query'; root.querySelector('select').dispatchEvent(new dom.window.Event('change'));
    assert.equal(root.querySelectorAll('tbody tr').length, 1);
    await wait('error'); assert.equal(root.querySelectorAll('tbody tr').length, 1);
    fail = false; [...root.querySelectorAll('button')].find(button => button.textContent === 'Retry Projects').click();
    await wait('ready'); assert.equal(calls.at(-1).offset, 0); assert.equal(calls.at(-1).query, 'new query');
  } finally {root.dispose(); globalThis.document = previous; dom.window.close();}
});
