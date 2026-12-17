// The Notebook remains offline. This host-owned service admits only the retained
// Living Boston Archive and five named anonymous feeds; it never returns a URL.
const FEEDS = Object.freeze({
  'mbta-vehicles': {interval: 30000, maxRequests: 60, maxBytes: 2097152, url: 'https://api-v3.mbta.com/vehicles?include=trip,stop,route&fields[trip]=headsign,name&fields[stop]=name&fields[route]=type,color,text_color,short_name,long_name'},
  'mbta-alerts': {interval: 60000, maxRequests: 30, maxBytes: 1048576, url: 'https://api-v3.mbta.com/alerts?filter[activity]=ALL&filter[datetime]=NOW&fields[alert]=effect,cause,severity,header,service_effect,timeframe,active_period,informed_entity,lifecycle,created_at,updated_at,url'},
  'nws-kbos-observation': {interval: 300000, maxRequests: 6, maxBytes: 65536, url: 'https://api.weather.gov/stations/KBOS/observations/latest'},
  'nws-alerts': {interval: 300000, maxRequests: 6, maxBytes: 1048576, url: 'https://api.weather.gov/alerts/active?zone=MAZ005,MAZ006,MAZ007,MAZ013,MAZ014,MAZ015,MAZ016,MAZ018,MAZ019,MAC009,MAC017,MAC021,MAC023,MAC025,ANZ230,ANZ231,ANZ251'},
  'noaa-boston-water-level': {interval: 360000, maxRequests: 5, maxBytes: 65536, url: 'https://api.tidesandcurrents.noaa.gov/api/prod/datagetter?time_zone=gmt&units=metric&format=json&station=8443970&product=water_level&datum=MLLW&range=2&application=OpenGeo_LivingBoston'}
});
const INDEX_PATH = 'src/data/city-stream-index.json';
const OP_BYTES = 5 * 1024 ** 2, CITY_BYTES = 64 * 1024 ** 2, FEED_BYTES = 2 * 1024 ** 2;
const SESSION_MS = 30 * 60 * 1000, TIMEOUT_MS = 15000;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const failure = code => Object.assign(Error(code), {code});
const keys = (value, expected) => value && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));

export function createNotebookCityData({adapter, projectId, sourceProjectId, organizationId,
  getCurrentScope, readFile, fetchImpl = fetch, now = Date.now} = {}) {
  let enabled = false, disposed = false, startedAt, indexPromise, ticketPromise, ticketExpires = 0;
  let cityBytes = 0, reservedBytes = 0, feedBytes = 0, reservedFeedBytes = 0;
  const listeners = new Set(), requests = new Set(), counts = {city: 0, feed: 0}, feeds = new Map();
  const scope = {projectId, sourceProjectId, organizationId};
  function checkScope() {
    if (disposed || Object.values(scope).some(value => !uuid(value))) throw failure('city_data_scope_changed');
    let current;
    try {current = getCurrentScope?.();}
    catch {disable(); throw failure('city_data_scope_changed');}
    if (current !== true && (!current || Object.keys(scope).some(key => current[key] !== scope[key]))) {
      disable(); throw failure('city_data_scope_changed');
    }
  }
  function isActive() {return enabled && !disposed && now() - startedAt < SESSION_MS;}
  function notify() {for (const listener of listeners) {try {listener({active: isActive()});} catch { /* A view cannot prevent cleanup. */ }}}
  function disable() {
    enabled = false;
    for (const controller of requests) controller.abort(failure('city_data_disabled'));
    ticketPromise = undefined; ticketExpires = 0; notify();
  }
  function check(signal) {
    signal?.throwIfAborted(); checkScope();
    if (!isActive()) {disable(); throw failure(startedAt !== undefined && now() - startedAt >= SESSION_MS ? 'city_data_session_expired' : 'city_data_disabled');}
  }
  async function index(signal) {
    indexPromise ??= (async () => {
      const file = await readFile(INDEX_PATH);
      if (!(file instanceof Blob) || file.size > 4 * 1024 ** 2) throw failure('city_data_index_invalid');
      const value = JSON.parse(await file.text());
      const archive = value.archive, prefix = `organizations/${organizationId}/projects/${projectId}/archives/`;
      if (value.schemaVersion !== 'opengeo.living-city-stream-index.1'
        || !keys(archive, ['uploadId', 'ordinal', 'path', 'sizeBytes', 'sha256', 'bucket', 'key', 'versionId', 'expectedOwner'])
        || !uuid(archive.uploadId) || !integer(archive.ordinal) || archive.ordinal >= 100000
        || typeof archive.path !== 'string' || archive.path.length > 1024 || !archive.path.endsWith('.tar')
        || archive.path.split('/').some(part => !part || part === '.' || part === '..' || /[\\\x00-\x1f\x7f]/.test(part))
        || !integer(archive.sizeBytes) || archive.sizeBytes < 1 || archive.sizeBytes > 536870912 || !hash(archive.sha256)
        || archive.bucket !== 'storage.opengeo.tools' || archive.expectedOwner !== '111111111111'
        || typeof archive.key !== 'string' || !archive.key.startsWith(prefix) || archive.key.length > 2048
        || !archive.key.endsWith(`/uploads/${archive.uploadId}/originals/${archive.path}`)
        || typeof archive.versionId !== 'string' || !archive.versionId || archive.versionId === 'null'
        || archive.versionId.length > 1024 || /[\x00-\x1f\x7f]/.test(archive.versionId)
        || !value.records || typeof value.records !== 'object' || Array.isArray(value.records)
        || !Object.keys(value.records).length || Object.keys(value.records).length > 10000) throw failure('city_data_index_invalid');
      for (const [name, record] of Object.entries(value.records)) {
        if (!/^[gfbmlt]\/-?\d{1,6}\/-?\d{1,6}$/.test(name)
          || !record || !integer(record.offset) || !integer(record.size) || record.size < 1
          || record.size > OP_BYTES || record.offset + record.size > archive.sizeBytes
          || !hash(record.sha256)) throw failure('city_data_index_invalid');
      }
      return value;
    })().catch(error => {indexPromise = undefined; throw error;});
    const value = await indexPromise; check(signal); return value;
  }
  async function ticket(archive, signal) {
    if (now() >= ticketExpires) {
      ticketExpires = now() + 270000;
      ticketPromise = (async () => {
        const value = await adapter.archiveUploads(projectId).restore(archive.uploadId, archive.ordinal);
        checkScope();
        const object = value?.object, transport = value?.ticket;
        if (value.path !== archive.path || value.size_bytes !== archive.sizeBytes || value.sha256 !== archive.sha256
          || object?.bucket !== archive.bucket || object?.key !== archive.key || object?.version_id !== archive.versionId
          || transport?.method !== 'GET' || !keys(transport.headers, ['x-amz-expected-bucket-owner'])
          || transport.headers['x-amz-expected-bucket-owner'] !== archive.expectedOwner) throw failure('city_data_ticket_invalid');
        const url = new URL(transport.url);
        if (url.origin !== 'https://s3.us-east-1.amazonaws.com' || url.username || url.password || url.hash
          || decodeURIComponent(url.pathname) !== `/${archive.bucket}/${archive.key}`
          || url.searchParams.get('versionId') !== archive.versionId || !url.searchParams.has('X-Amz-Signature')) {
          throw failure('city_data_ticket_invalid');
        }
        return transport;
      })().catch(error => {ticketPromise = undefined; ticketExpires = 0; throw error;});
    }
    const value = await ticketPromise; check(signal); return value;
  }
  async function readResponse(response, maximum, signal, onBytes = () => {}) {
    const declared = response.headers.get('content-length');
    if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
      await response.body?.cancel(); throw failure('city_data_response_too_large');
    }
    if (!response.body) throw failure('city_data_response_invalid');
    const reader = response.body.getReader(), chunks = [];
    let length = 0;
    try {
      while (true) {
        check(signal); const {done, value} = await reader.read(); if (done) break;
        length += value.byteLength; onBytes(value.byteLength);
        if (length > maximum) throw failure('city_data_response_too_large');
        chunks.push(value);
      }
    } finally {await reader.cancel().catch(() => {});}
    check(signal);
    const bytes = new Uint8Array(length); let offset = 0;
    for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.byteLength;}
    return bytes;
  }
  async function city(args, signal) {
    if (!keys(args, ['kind', 'tx', 'ty']) || !/^[gfbmlt]$/.test(args.kind)
      || !Number.isSafeInteger(args.tx) || !Number.isSafeInteger(args.ty)) throw failure('city_data_request_invalid');
    const manifest = await index(signal), record = manifest.records[`${args.kind}/${args.tx}/${args.ty}`];
    if (!record) throw failure('city_data_tile_unavailable');
    if (cityBytes + reservedBytes + record.size > CITY_BYTES) throw failure('city_data_budget_exhausted');
    reservedBytes += record.size;
    try {
      const transport = await ticket(manifest.archive, signal);
      const end = record.offset + record.size - 1;
      const response = await fetchImpl(transport.url, {headers: {...transport.headers, Range: `bytes=${record.offset}-${end}`},
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal});
      if (response.status !== 206 || response.headers.get('content-range') !== `bytes ${record.offset}-${end}/${manifest.archive.sizeBytes}`
        || response.headers.get('x-amz-version-id') !== manifest.archive.versionId
        || (response.headers.has('content-length') && response.headers.get('content-length') !== String(record.size))) {
        await response.body?.cancel(); throw failure('city_data_range_invalid');
      }
      const bytes = await readResponse(response, record.size, signal, count => {cityBytes += count;});
      if (bytes.byteLength !== record.size) throw failure('city_data_range_invalid');
      const digest = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(byte => byte.toString(16).padStart(2, '0')).join('');
      check(signal); if (digest !== record.sha256) throw failure('city_data_checksum_invalid');
      return bytes.buffer;
    } finally {reservedBytes -= record.size;}
  }
  async function feed(args, signal) {
    if (!keys(args, ['feedId']) || !Object.hasOwn(FEEDS, args.feedId)) throw failure('city_data_request_invalid');
    const policy = FEEDS[args.feedId], previous = feeds.get(args.feedId);
    if (previous && now() - previous.at < policy.interval) {
      if (previous.result) return structuredClone(previous.result);
      throw failure('city_data_rate_limited');
    }
    if ((previous?.requests ?? 0) >= policy.maxRequests || feedBytes + reservedFeedBytes + policy.maxBytes > CITY_BYTES) {
      throw failure('city_data_budget_exhausted');
    }
    const state = {at: now(), requests: (previous?.requests ?? 0) + 1}; feeds.set(args.feedId, state);
    reservedFeedBytes += policy.maxBytes;
    try {
      const response = await fetchImpl(policy.url, {headers: {Accept: 'application/json, application/geo+json, application/vnd.api+json'},
        credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer', signal});
      if (response.status !== 200) {
        await response.body?.cancel();
        const error = failure('city_data_feed_unavailable'); error.status = response.status;
        const retryAfter = response.headers.get('retry-after');
        if (retryAfter && /^\d{1,5}$/.test(retryAfter)) error.retryAfterSeconds = Math.min(Number(retryAfter), 1800);
        else if (retryAfter) {
          const wait = (Date.parse(retryAfter) - now()) / 1000;
          if (Number.isFinite(wait) && wait > 0) error.retryAfterSeconds = Math.min(Math.ceil(wait), 1800);
        }
        throw error;
      }
      if (!/^(application\/(?:json|geo\+json|vnd\.api\+json))(?:;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel(); throw failure('city_data_response_invalid');
      }
      const bytes = await readResponse(response, Math.min(policy.maxBytes, FEED_BYTES), signal, count => {feedBytes += count;});
      let data;
      try {data = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(bytes));}
      catch {throw failure('city_data_response_invalid');}
      check(signal);
      state.result = {data, fetchedAt: new Date(now()).toISOString(), responseBytes: bytes.byteLength, status: response.status};
      return structuredClone(state.result);
    } finally {reservedFeedBytes -= policy.maxBytes;}
  }
  return Object.freeze({
    get active() {return isActive();},
    enable() {checkScope(); startedAt ??= now(); if (now() - startedAt >= SESSION_MS) throw failure('city_data_session_expired'); enabled = true; notify();},
    disable,
    subscribe(listener) {if (typeof listener !== 'function') throw failure('city_data_request_invalid'); listeners.add(listener); listener({active: isActive()}); return () => listeners.delete(listener);},
    dispose() {disable(); disposed = true; listeners.clear(); feeds.clear(); indexPromise = undefined;},
    async request(operation, args, {signal} = {}) {
      check(signal);
      const kind = operation === 'city.tile' ? 'city' : operation === 'feed.json' ? 'feed' : null;
      if (!kind) throw failure('city_data_request_invalid');
      if (counts[kind] >= 2) throw failure('city_data_busy');
      const controller = new AbortController();
      const abort = () => controller.abort(signal.reason);
      signal?.addEventListener('abort', abort, {once: true});
      const timer = setTimeout(() => controller.abort(failure('city_data_timeout')), TIMEOUT_MS);
      requests.add(controller); counts[kind]++;
      let abortRequest;
      const aborted = new Promise((resolve, reject) => {
        abortRequest = () => reject(controller.signal.reason ?? failure('city_data_cancelled'));
        controller.signal.addEventListener('abort', abortRequest, {once: true});
      });
      try {return await Promise.race([kind === 'city' ? city(args, controller.signal) : feed(args, controller.signal), aborted]);}
      finally {
        clearTimeout(timer); signal?.removeEventListener('abort', abort);
        controller.signal.removeEventListener('abort', abortRequest); requests.delete(controller); counts[kind]--;
      }
    }
  });
}
