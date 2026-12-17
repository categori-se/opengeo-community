import assert from 'node:assert/strict';
import {test} from 'node:test';
import {JSDOM} from 'jsdom';
import {WorkbenchView} from '../src/components/WorkbenchView.js';
import {parseKml} from '../src/lib/kmlPlaces.js';

test('retained KML refresh preserves deadlines and approval expiry across hidden views', async t => {
  const dom = new JSDOM('<!doctype html><body></body>', {url: 'https://studio.opengeo.tools/'});
  let visibility = 'visible';
  Object.defineProperty(dom.window.document, 'visibilityState', {get: () => visibility});
  const globals = {document: dom.window.document, location: dom.window.location,
    history: dom.window.history, HTMLElement: dom.window.HTMLElement, DOMParser: dom.window.DOMParser,
    MutationObserver: dom.window.MutationObserver, localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage, matchMedia: () => ({matches: false, addEventListener() {}, removeEventListener() {}}),
    addEventListener: dom.window.addEventListener.bind(dom.window), removeEventListener: dom.window.removeEventListener.bind(dom.window),
    requestAnimationFrame: () => 1, cancelAnimationFrame() {}, __OPEN_GEO_DISABLE_INTERACTIVE_MAP_FOR_LAYOUT_TESTS__: true};
  const previous = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, {configurable: true, writable: true, value});
  let shell, calls = 0;
  const settle = async () => {for (let i = 0; i < 30; i++) await Promise.resolve();};
  try {
    const document = parseKml('<kml xmlns="http://www.opengis.net/kml/2.2"><Document><NetworkLink id="live"><name>Live</name><Link><href>https://data.example.org/live.kml</href><refreshMode>onInterval</refreshMode><refreshInterval>4</refreshInterval></Link></NetworkLink></Document></kml>', {DOMParser: dom.window.DOMParser}).document;
    shell = WorkbenchView({workspace: {workspaceId: 'local-activity', title: 'Activity'},
      project: {mapViews: [{id: 'primary', center: [0, 0], zoom: 2}], kmlPlaces: document},
      layers: [], role: 'owner', initialPanel: 'layers', persistenceMode: 'local', restoreBrowserDraft: false,
      refreshKmlNetworkLink: async request => {
        calls++;
        const bodyText = '<kml xmlns="http://www.opengis.net/kml/2.2"><Document/></kml>';
        return {requestUrl: request.requestUrl, finalUrl: request.requestUrl, status: 200,
          redirects: 0, dnsPinned: true, allAddressesPublic: true, tlsVerified: true, credentialsSent: false,
          mediaType: 'application/vnd.google-earth.kml+xml', byteLength: new TextEncoder().encode(bodyText).length,
          fetchedAt: new Date().toISOString(), bodyText};
      }});
    dom.window.document.body.append(shell);
    const edit = [...shell.querySelectorAll('button')].find(button => button.textContent.trim() === 'Edit Live');
    assert.ok(edit, 'The actual KML editor must be available'); edit.click();
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: Date.now()});
    shell.querySelector('[data-kml-network-link-action="authorize"]').click();
    shell.suspend(); t.mock.timers.tick(1000); await settle();
    assert.equal(calls, 0, 'A queued initial refresh must pause with the facet');
    shell.resume(); t.mock.timers.tick(0); await settle();
    assert.equal(calls, 1); assert.equal(shell.dataset.kmlNetworkReceipts, '1');
    t.mock.timers.tick(1000); shell.suspend(); t.mock.timers.tick(1000); shell.resume();
    t.mock.timers.tick(1999); await settle(); assert.equal(calls, 1, 'Return must preserve the original four-second deadline');
    t.mock.timers.tick(1); await settle(); assert.equal(calls, 2);
    visibility = 'hidden'; dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    t.mock.timers.tick(16 * 60 * 1000); await settle(); assert.equal(calls, 2);
    shell.resume(); t.mock.timers.tick(0); await settle(); assert.equal(calls, 2, 'A hidden browser cannot resume provider work');
    visibility = 'visible'; dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
    t.mock.timers.tick(10000); await settle(); assert.equal(calls, 2, 'Returning must not extend the original approval');
  } finally {
    shell?.dispose(); t.mock.timers.reset();
    for (const [key, descriptor] of previous) {if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];}
    dom.window.close();
  }
});
