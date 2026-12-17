import assert from 'node:assert/strict';
import {it} from 'node:test';
import {createManagedDirectoryQueries, managedDirectoryQueries, observeDirectoryMutations} from '../src/lib/managedDirectoryQueries.js';

const current = {isCurrent: async () => true};
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
it('coalesces independent readers, isolates cancellation and returns independent values', async () => {
  const queries = createManagedDirectoryQueries(); queries.activate('owner/account');
  let calls = 0, release, sharedSignal;
  const load = signal => {calls++; sharedSignal = signal; return new Promise(resolve => {release = resolve;});};
  const controller = new AbortController();
  const first = queries.read('owner/account', 'compositions', ['a'], load, {...current, signal: controller.signal});
  const second = queries.read('owner/account', 'compositions', ['a'], load, current);
  await tick(); controller.abort(); await assert.rejects(first, {name: 'AbortError'});
  assert.equal(sharedSignal.aborted, false); assert.equal(calls, 1);
  release([{id: 'one'}]); const result = await second; result.value[0].id = 'edited';
  const cached = await queries.read('owner/account', 'compositions', ['a'], load, current);
  assert.equal(cached.value[0].id, 'one'); assert.equal(calls, 1);
});

it('bounds freshness, snapshots and memory without extending data age on navigation', async () => {
  let now = 1000, calls = 0;
  const queries = createManagedDirectoryQueries({now: () => now, freshnessMs: 30, maxEntries: 2, maxBytes: 100});
  queries.activate('a');
  const page = await queries.read('a', 'compositions', 'page', async () => {calls++; return ['one'];}, current);
  now += 20;
  queries.remember('a', 'compositions', 'view', {rows: page.value}, page);
  assert.equal(queries.peek('a', 'compositions', 'view').expiresAt, 1030);
  now += 10; assert.equal(queries.peek('a', 'compositions', 'view'), null);
  await queries.read('a', 'compositions', 'page', async () => {calls++; return ['two'];}, current);
  assert.equal(calls, 2);
  queries.remember('a', 'compositions', 'large', 'x'.repeat(101), {expiresAt: now + 30});
  assert.equal(queries.peek('a', 'compositions', 'large'), null);
  queries.remember('a', 'compositions', 'unbounded', ['private']);
  assert.equal(queries.peek('a', 'compositions', 'unbounded'), null);
  for (let i = 0; i < 4; i++) queries.remember('a', 'compositions', i, [i], {expiresAt: now + 30});
  assert(queries.size <= 2); assert(queries.bytes <= 100);
});

it('rejects late old-account responses and cannot reactivate their scope from a read', async () => {
  const queries = createManagedDirectoryQueries(); queries.activate('a');
  let release;
  const old = queries.read('a', 'compositions', 'page', () => new Promise(resolve => {release = resolve;}), current);
  await tick(); queries.activate('b'); release(['private-a']);
  await assert.rejects(old);
  await assert.rejects(queries.read('a', 'compositions', 'page', async () => ['private-a'], current), {code: 'managed_scope_changed'});
  assert.equal(queries.size, 0);
  const next = await queries.read('b', 'compositions', 'page', async () => ['private-b'], current);
  assert.deepEqual(next.value, ['private-b']);
});

it('fences invalidated in-flight generations and stale view writes', async () => {
  const queries = createManagedDirectoryQueries(); queries.activate('a');
  const revision = queries.version('compositions');
  let release;
  const old = queries.read('a', 'compositions', 'page', () => new Promise(resolve => {release = resolve;}), current);
  await tick(); queries.invalidate('compositions');
  const next = await queries.read('a', 'compositions', 'page', async () => ['new'], current);
  release(['old']); await assert.rejects(old);
  queries.remember('a', 'compositions', 'view', ['old'], {expiresAt: next.expiresAt, revision});
  assert.equal(queries.peek('a', 'compositions', 'view'), null);
  assert.deepEqual(queries.peek('a', 'compositions', 'page').value, ['new']);
});

it('checks current identity before and after cached reads', async () => {
  const queries = createManagedDirectoryQueries(); queries.activate('a');
  await queries.read('a', 'compositions', 'page', async () => ['private'], current);
  let checks = 0;
  await assert.rejects(queries.read('a', 'compositions', 'page', async () => {assert.fail('Cache should be warm');},
    {isCurrent: async () => ++checks === 1}), {code: 'managed_scope_changed'});
});

it('invalidates affected summaries around writes and uncertain responses without replay', async () => {
  let calls = 0, release;
  const adapter = {async requestResponse() {calls++; await new Promise(resolve => {release = resolve;}); throw Error('response lost');}};
  observeDirectoryMutations(adapter);
  const queries = managedDirectoryQueries(adapter); queries.activate('a');
  await queries.read('a', 'compositions', 'page', async () => ['old'], current);
  await queries.read('a', 'datasets', 'page', async () => ['unchanged'], current);
  const write = adapter.requestResponse('/projects/id/maps/id', {method: 'PATCH'});
  assert.equal(queries.peek('a', 'compositions', 'page'), null);
  await queries.read('a', 'compositions', 'page', async () => ['during-write'], current);
  release(); await assert.rejects(write, /response lost/);
  assert.equal(calls, 1); assert.equal(queries.peek('a', 'compositions', 'page'), null);
  assert.deepEqual(queries.peek('a', 'datasets', 'page').value, ['unchanged']);
});

it('the application adapter clears managed summaries on account/logout and preserves device drafts', async () => {
  const {createPlatformAdapter} = await import('../src/lib/platform.js');
  const {setAuthenticatedSession} = await import('../src/lib/auth.js');
  const values = new Map([['opengeo.localProject', 'deliberate device draft']]);
  const storage = {getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key)};
  setAuthenticatedSession({accessToken: 'first.access.token', expiresAt: Date.now() + 60_000}, storage);
  let calls = 0;
  const adapter = await createPlatformAdapter({storage, fetchImplementation: async () => {calls++; return new Response('{}');}});
  adapter.selectOrganization('20000000-0000-4000-8000-000000000001');
  const queries = managedDirectoryQueries(adapter); queries.activate('a');
  await queries.read('a', 'compositions', 'page', async () => ['private'], current);
  adapter.selectOrganization('20000000-0000-4000-8000-000000000002');
  assert.equal(queries.size, 0); queries.activate('b');
  await queries.read('b', 'compositions', 'page', async () => ['private-b'], current);
  await adapter.requestResponse('/projects/20000000-0000-4000-8000-000000000001/maps/10000000-0000-4000-8000-000000000001', {method: 'PATCH'});
  assert.equal(calls, 1); assert.equal(queries.size, 0);
  await queries.read('b', 'compositions', 'page', async () => ['updated'], current);
  adapter.clearSession(); assert.equal(queries.size, 0); assert.equal(queries.bytes, 0);
  assert.equal(storage.getItem('opengeo.localProject'), 'deliberate device draft');
});
