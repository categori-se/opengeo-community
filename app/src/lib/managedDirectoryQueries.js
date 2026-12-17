import {pendingSessionRequest} from './pendingSessionRequest.js';

const repositories = new WeakMap();
export function managedDirectoryQueries(adapter) {
  let queries = repositories.get(adapter);
  if (!queries) {queries = createManagedDirectoryQueries(); repositories.set(adapter, queries);}
  return queries;
}

// Only bounded metadata lives here. Authority, credentials, definitions and
// device-only drafts retain their existing owners. No timers or persistence.
export function createManagedDirectoryQueries({now = Date.now, freshnessMs = 30_000, maxBytes = 2 * 1024 * 1024, maxEntries = 32} = {}) {
  const entries = new Map(), pending = new Map(), revisions = new Map();
  let scope = null, epoch = 0, bytes = 0;
  const changed = () => Object.assign(new Error('The account or query changed'), {code: 'managed_scope_changed'});
  const version = domain => `${epoch}:${revisions.get(domain) ?? 0}`;
  const keyFor = (domain, key) => JSON.stringify([domain, key]);
  function remove(key) {const entry = entries.get(key); if (entry) bytes -= entry.bytes; entries.delete(key);}
  function clear() {
    epoch++; scope = null; entries.clear(); bytes = 0;
    for (const entry of pending.values()) entry.controller.abort();
    pending.clear();
  }
  function invalidate(domain) {
    revisions.set(domain, (revisions.get(domain) ?? 0) + 1);
    for (const [key, entry] of entries) if (entry.domain === domain) remove(key);
    for (const [key, entry] of pending) if (JSON.parse(key)[0] === domain) {entry.controller.abort(); pending.delete(key);}
  }
  function remember(expectedScope, domain, key, value, {expiresAt, revision = version(domain)} = {}) {
    if (expectedScope !== scope || revision !== version(domain) || !Number.isFinite(expiresAt)
      || expiresAt <= now() || expiresAt > now() + freshnessMs) return;
    const copy = structuredClone(value), size = new TextEncoder().encode(JSON.stringify(copy)).length;
    if (size > maxBytes) return;
    const cacheKey = keyFor(domain, key); remove(cacheKey);
    entries.set(cacheKey, {domain, value: copy, bytes: size, expiresAt, revision}); bytes += size;
    while (entries.size > maxEntries || bytes > maxBytes) remove(entries.keys().next().value);
  }
  function peek(expectedScope, domain, key) {
    if (!scope || expectedScope !== scope) return null;
    const cacheKey = keyFor(domain, key), entry = entries.get(cacheKey);
    if (!entry) return null;
    if (entry.expiresAt <= now() || entry.revision !== version(domain)) {remove(cacheKey); return null;}
    entries.delete(cacheKey); entries.set(cacheKey, entry);
    return {value: structuredClone(entry.value), expiresAt: entry.expiresAt, revision: entry.revision};
  }
  async function read(expectedScope, domain, key, load, {isCurrent, signal} = {}) {
    const revision = version(domain);
    const check = async activeSignal => {
      activeSignal?.throwIfAborted();
      if (!scope || expectedScope !== scope || revision !== version(domain) || !await isCurrent()) throw changed();
      activeSignal?.throwIfAborted();
      if (expectedScope !== scope || revision !== version(domain)) throw changed();
    };
    await check(signal);
    let result = peek(expectedScope, domain, key);
    if (!result) result = await pendingSessionRequest(pending, keyFor(domain, key), async sharedSignal => {
      const value = await load(sharedSignal);
      await check(sharedSignal);
      const result = {value, expiresAt: now() + freshnessMs, revision};
      remember(expectedScope, domain, key, value, result);
      return result;
    }, {signal});
    await check(signal);
    return {...result, value: structuredClone(result.value)};
  }
  return {read, peek, remember, invalidate, clear, version,
    activate(next) {if (next !== scope) {clear(); scope = next;} return scope;},
    get deadline() {return now() + freshnessMs;},
    get size() {return entries.size;}, get bytes() {return bytes;}};
}

export function directoryQueryScope(adapter, state, identity) {
  return JSON.stringify(['directory-summary/1', adapter.baseUrl ?? '', state.session.userId,
    identity.generation ?? null, state.organization.id, state.organization.callerRole]);
}

// Domain invalidation stays above transport. Fence before and after a write,
// including uncertain responses; never retry or alter the write itself.
export function observeDirectoryMutations(adapter) {
  const queries = managedDirectoryQueries(adapter), request = adapter.requestResponse;
  adapter.requestResponse = async function(path, options = {}) {
    const method = (options.method ?? 'GET').toUpperCase();
    const write = !['GET', 'HEAD', 'OPTIONS'].includes(method);
    const affectsProjects = write && (/^\/projects(?:\/[^/?]+)?(?:\?|$)/.test(path)
      || /^\/projects\/[^/]+\/(?:maps|members|teams|team-grants|grants)(?:\/|\?|$)/.test(path)
      || /^\/(?:compositions|organizations|auth|teams)(?:\/|\?|$)/.test(path));
    if (affectsProjects) queries.invalidate('compositions');
    try {return await request.call(this, path, options);}
    finally {if (affectsProjects) queries.invalidate('compositions');}
  };
}
