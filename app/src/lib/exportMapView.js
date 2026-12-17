import {mapLayoutRuntimeSource} from './mapViewLayout.js';

export function normalizeExportCamera(value, partial = false) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).some(key => !['center', 'zoom', 'pitch', 'bearing'].includes(key))) throw TypeError('Use center, zoom, pitch and bearing for a map view.');
  const camera = structuredClone(value);
  if ((!partial || camera.center !== undefined) && (!Array.isArray(camera.center) || camera.center.length !== 2
    || !camera.center.every(Number.isFinite) || Math.abs(camera.center[0]) > 180 || Math.abs(camera.center[1]) > 90)) throw TypeError('Map center must be longitude and latitude.');
  for (const [key, min, max] of [['zoom', 0, 24], ['pitch', 0, 85], ['bearing', -Infinity, Infinity]]) {
    if (camera[key] === undefined && partial) continue;
    if (!Number.isFinite(camera[key]) || camera[key] < min || camera[key] > max) throw TypeError(`Invalid map ${key}.`);
  }
  return camera;
}

export function normalizeExportPresentation(value = {}, defaults = {}) {
  const keys = ['version', 'title', 'notes', 'layout', 'components', 'showPanelMenu', 'width', 'height', 'views', 'viewId'];
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !keys.includes(key))) throw TypeError('Unsupported map presentation option.');
  const next = {...{version: 1, title: 'Map', notes: '', layout: 'balanced', components: {}, showPanelMenu: true,
    width: '100%', height: 560, views: [], viewId: null}, ...structuredClone(defaults), ...structuredClone(value)};
  next.components = {...defaults.components, ...value.components};
  if (next.version !== 1) throw TypeError('Unsupported map presentation version.');
  for (const [key, max] of [['title', 2000], ['notes', 4000]]) if (typeof next[key] !== 'string' || next[key].length > max) throw TypeError(`Map ${key} exceeds ${max} characters.`);
  if (!['balanced', 'map-first', 'compare'].includes(next.layout)) throw TypeError('Choose a supported map layout.');
  if (typeof next.showPanelMenu !== 'boolean') throw TypeError('Panel menu visibility must be boolean.');
  for (const key of ['width', 'height']) {
    const size = next[key];
    if (!(typeof size === 'number' && Number.isFinite(size) && size > 0 && size <= 32768)
      && !(typeof size === 'string' && /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:px|%|vh|vw|rem|em)$/.test(size)
        && parseFloat(size) > 0 && parseFloat(size) <= 32768)) throw TypeError('Invalid map dimensions.');
  }
  if (value.components !== undefined && (!value.components || typeof value.components !== 'object' || Array.isArray(value.components))) throw TypeError('Map components must be an object.');
  for (const [key, mode] of Object.entries(next.components)) {
    if (!['title', 'map', 'controls', 'legend', 'inset', 'inspector', 'notes', 'sources'].includes(key)) throw TypeError(`Unknown map component: ${key}`);
    const normalized = mode === true ? 'show' : mode === false ? 'hide' : mode === null ? 'auto' : mode;
    if (!['auto', 'show', 'hide'].includes(normalized)) throw TypeError('Panel visibility must be Auto, Show or Hide.');
    if (['map', 'sources'].includes(key) && normalized === 'hide') throw TypeError('Map and sources must remain available.');
    next.components[key] = normalized;
  }
  if (!Array.isArray(next.views) || next.views.length > 32) throw TypeError('Choose at most 32 named map views.');
  const ids = new Set();
  next.views = next.views.map(view => {
    if (!view || Object.keys(view).some(key => !['id', 'title', 'camera'].includes(key))
      || typeof view.id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(view.id) || ids.has(view.id)
      || typeof view.title !== 'string' || !view.title.trim() || view.title.length > 200) throw TypeError('Map views need unique IDs, names and cameras.');
    ids.add(view.id);
    return {id: view.id, title: view.title, camera: normalizeExportCamera(view.camera)};
  });
  if (next.viewId !== null && !ids.has(next.viewId)) throw TypeError('Unknown named map view.');
  return next;
}

// No renderer or network access is created here. The same retained native map
// supplies every panel and every host instance has independent display state.
export function createExportMapView({nativeView, publication, presentation = {}, options = {}, createMapLayout}) {
  const doc = nativeView.ownerDocument;
  const displayKeys = ['title', 'notes', 'layout', 'components', 'showPanelMenu', 'width', 'height', 'viewId'];
  if (!options || Object.keys(options).some(key => ![...displayKeys, 'camera', 'layers', 'maplibre', 'document', 'signal', 'invalidation'].includes(key))) throw TypeError('Unsupported viewer option.');
  if (options.camera !== undefined) normalizeExportCamera(options.camera, true);
  if (options.layers !== undefined) {
    const logical = nativeView.getLogicalLayers();
    if (!Array.isArray(options.layers) || options.layers.length > logical.length || options.layers.some(change =>
      !change || Object.keys(change).some(key => !['id', 'visible', 'filter'].includes(key)) || !logical.some(layer => layer.id === change.id)
      || (change.visible !== undefined && typeof change.visible !== 'boolean')
      || (change.filter !== undefined && change.filter !== null && !Array.isArray(change.filter)))) throw TypeError('Invalid logical Layer change.');
  }
  const initial = Object.fromEntries(displayKeys.filter(key => options[key] !== undefined).map(key => [key, options[key]]));
  let state = normalizeExportPresentation(initial, presentation), disposed = false;
  const make = (tag, text) => {const element = doc.createElement(tag); if (text !== undefined) element.textContent = text; return element;};
  const title = make('h2', state.title), notes = make('p', state.notes || 'No reading notes supplied.');
  notes.style.whiteSpace = 'pre-wrap';
  const controls = nativeView.querySelector('.opengeo-native-map-controls');
  const sources = make('div'), credit = nativeView.querySelector('small');
  if (credit) sources.append(credit);
  const sourceList = make('ul');
  for (const [id, source] of Object.entries(publication.style.sources)) {
    sourceList.append(make('li', `${id}: ${String(source.attribution || 'Attribution not recorded').replace(/<[^>]*>/g, '')}`));
  }
  sources.append(sourceList, make('p', publication.mode === 'offline'
    ? 'Offline edition · selected loaded vector data included. Display filters do not remove embedded features.'
    : 'Live edition · public provider access requires internet. No archive fallback. Display filters do not remove embedded features.'));
  const legend = make('div'); legend.append(make('h3', 'Legend'));
  const legendRows = [];
  for (const control of publication.controls) {
    const row = make('p'), paint = publication.style.layers.find(layer => control.ids.includes(layer.id));
    const color = paint?.paint?.['fill-color'] ?? paint?.paint?.['circle-color'] ?? paint?.paint?.['line-color'];
    const swatch = make('span', '■'); swatch.setAttribute('aria-hidden', 'true');
    if (typeof color === 'string') swatch.style.color = color;
    row.append(swatch, doc.createTextNode(` ${control.title}${typeof color === 'string' ? '' : ' · see mapped styling'}`));
    legend.append(row); legendRows.push({row, control});
  }
  const inspector = make('section'); inspector.append(make('h3', 'Feature details'));
  const details = make('div', 'Select a feature on the map.'); inspector.append(details);
  const inset = make('section'); inset.append(make('h3', 'Camera overview'));
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 360 180'); svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', 'Camera locations in longitude and latitude');
  const rectangle = doc.createElementNS(svg.namespaceURI, 'rect');
  for (const [key, value] of Object.entries({x: 0, y: 0, width: 360, height: 180, fill: 'none', stroke: 'currentColor'})) rectangle.setAttribute(key, value);
  svg.append(rectangle);
  const dot = doc.createElementNS(svg.namespaceURI, 'circle'); dot.setAttribute('r', '4'); dot.setAttribute('fill', 'currentColor'); svg.append(dot);
  inset.append(svg, make('small', 'Camera center only; this is not source coverage.'));
  const viewSelect = make('select'); viewSelect.setAttribute('aria-label', 'Named map view');
  viewSelect.append(Object.assign(make('option', 'Choose a saved view'), {value: ''}));
  for (const view of state.views) viewSelect.append(Object.assign(make('option', view.title), {value: view.id}));
  if (state.views.length > 1) {const label = make('label', 'Map view '); label.append(viewSelect); controls.prepend(label);}
  viewSelect.value = state.viewId ?? '';
  const mapComponent = {element: nativeView, ready: nativeView.ready, resize: () => nativeView.resize(), dispose: () => nativeView.dispose()};
  const root = createMapLayout({components: {title, map: mapComponent, controls, legend, inset, inspector, notes, sources},
    saved: {layout: state.layout, components: state.components}, document: doc,
    ResizeObserver: doc.defaultView?.ResizeObserver});
  nativeView.classList.remove('opengeo-native-map'); nativeView.classList.add('opengeo-native-map-surface');
  root.classList.add('opengeo-native-map'); root.style.width = typeof state.width === 'number' ? `${state.width}px` : state.width;
  nativeView.style.width = '100%';
  const applyPanels = next => {
    root.querySelector('.og-map-view-toolbar').hidden = !next.showPanelMenu;
    title.textContent = next.title; notes.textContent = next.notes || 'No reading notes supplied.';
    viewSelect.value = next.viewId ?? '';
  };
  const refreshCamera = () => {const camera = nativeView.getCamera(); dot.setAttribute('cx', ((camera.center[0] + 180) % 360 + 360) % 360); dot.setAttribute('cy', 90 - camera.center[1]);};
  const refreshLegend = () => {
    for (const {row, control} of legendRows) row.style.opacity = control.ids.some(id => nativeView.map.getLayoutProperty(id, 'visibility') !== 'none') ? '1' : '0.5';
  };
  const inspect = event => {
    details.replaceChildren(); const features = event.detail.features;
    if (!features.length) {details.textContent = 'No feature selected.'; return;}
    const list = make('dl');
    for (const [key, value] of Object.entries(features[0].properties ?? {}).slice(0, 32)) {
      list.append(make('dt', key), make('dd', (typeof value === 'string' ? value : JSON.stringify(value)).slice(0, 1000)));
    }
    details.append(list, make('small', `${features.length} selected features; showing the first feature, up to 32 properties. Values longer than 1,000 characters are shortened here; the embedded data is unchanged.`));
  };
  const layoutUpdate = root.update, layoutDispose = root.dispose, layoutResize = root.resize;
  const check = () => {if (disposed) throw Error('This map is disposed.');};
  const update = (patch = {}) => {
    check();
    if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => ![...displayKeys, 'camera', 'layers'].includes(key))) throw TypeError('Unsupported viewer option.');
    const display = Object.fromEntries(displayKeys.filter(key => patch[key] !== undefined).map(key => [key, patch[key]]));
    const currentLayout = root.getState();
    const next = normalizeExportPresentation(display, {...state, layout: currentLayout.layout, components: currentLayout.components});
    root.validate({layout: next.layout, components: next.components});
    const camera = patch.camera === undefined ? undefined : normalizeExportCamera(patch.camera, true);
    const selected = patch.viewId === undefined ? undefined : next.views.find(view => view.id === next.viewId)?.camera;
    const nativePatch = {...(selected ? {camera: selected} : {}), ...(camera ? {camera: {...selected, ...camera}} : {}),
      ...(patch.layers === undefined ? {} : {layers: patch.layers}), ...(patch.height === undefined ? {} : {height: next.height})};
    // The native API validates Layer IDs and all dimensions before applying them.
    nativeView.update(nativePatch);
    state = next;
    root.style.width = typeof state.width === 'number' ? `${state.width}px` : state.width;
    layoutUpdate({layout: state.layout, components: state.components}); applyPanels(state); layoutResize();
    return root;
  };
  root.update = update;
  root.resize = (size = {}) => {if (Object.keys(size).some(key => !['width', 'height'].includes(key))) throw TypeError('Use width and height for resize.'); update(size); return root;};
  root.getPresentation = () => ({...structuredClone(state), layout: root.getState().layout, components: {...root.getState().components}});
  root.getLayoutState = root.getState;
  root.getLogicalLayers = () => nativeView.getLogicalLayers(); root.map = nativeView.map;
  for (const key of ['getCamera', 'setCamera', 'getLayers', 'setLayerVisibility', 'setFilter', 'getSelection', 'setSelection']) root[key] = (...args) => {check(); return nativeView[key](...args);};
  root.capabilities = Object.freeze({...nativeView.capabilities, version: 3, presentation: true, namedViews: true});
  const listeners = [];
  for (const name of ['mapready', 'maperror', 'camerachange', 'layerchange', 'filterchange', 'selectionchange', 'dispose']) {
    const callback = event => {
      if (name === 'camerachange' || name === 'mapready') refreshCamera();
      if (name === 'layerchange' || name === 'mapready') refreshLegend();
      if (name === 'selectionchange') inspect(event);
      root.dispatchEvent(new (doc.defaultView?.CustomEvent ?? globalThis.CustomEvent)(name, {detail: event.detail}));
    };
    nativeView.addEventListener(name, callback); listeners.push([name, callback]);
  }
  viewSelect.onchange = () => {if (viewSelect.value) update({viewId: viewSelect.value});};
  root.dispose = () => {
    if (disposed) return;
    disposed = true; options.signal?.removeEventListener('abort', root.dispose); layoutDispose();
    for (const [name, callback] of listeners) nativeView.removeEventListener(name, callback);
  };
  applyPanels(state);
  const layoutReady = root.ready;
  root.ready = Promise.all([layoutReady, nativeView.ready]).then(() => {
    check();
    update({...initial, ...(state.viewId === null ? {} : {viewId: state.viewId}),
      ...(options.camera === undefined ? {} : {camera: options.camera}), ...(options.layers === undefined ? {} : {layers: options.layers})});
    return root;
  });
  root.ready.catch(() => {});
  if (options.signal?.aborted) root.dispose(); else options.signal?.addEventListener('abort', root.dispose, {once: true});
  if (options.invalidation) Promise.resolve(options.invalidation).then(root.dispose, root.dispose);
  return root;
}

export function exportFragmentOptions(hash) {
  if (!hash) return {};
  if (typeof hash !== 'string' || hash.length > 8192) throw TypeError('Map display parameters exceed their limit.');
  const options = {}, components = {}, seen = new Set();
  for (const [key, value] of new URLSearchParams(hash.replace(/^#/, ''))) {
    if (seen.has(key)) throw TypeError('Duplicate map display parameter.'); seen.add(key);
    if (['title', 'notes', 'layout'].includes(key)) options[key] = value;
    else if (key === 'view') options.viewId = value;
    else if (key === 'menu' && ['show', 'hide'].includes(value)) options.showPanelMenu = value === 'show';
    else if (['titlePanel', 'controls', 'legend', 'inset', 'inspector', 'notesPanel'].includes(key)
      && ['auto', 'show', 'hide'].includes(value)) components[key === 'titlePanel' ? 'title' : key === 'notesPanel' ? 'notes' : key] = value;
    else throw TypeError(`Unsupported map display parameter: ${key}`);
  }
  if (Object.keys(components).length) options.components = components;
  return options;
}

export function exportViewerBridge(view) {
  let port = null, loaded = false;
  const state = () => ({presentation: view.getPresentation(), layout: view.getLayoutState()});
  const ready = () => port?.postMessage({type: 'ready', layers: view.getLogicalLayers().map(({id, title}) => ({id, title})), ...state()});
  view.addEventListener('viewchange', () => port?.postMessage({type: 'state', ...state()}));
  view.ready.then(() => {loaded = true; ready();}, () => port?.postMessage({type: 'error'}));
  globalThis.addEventListener('message', event => {
    if (event.source !== globalThis.parent || !["opengeo.viewer.connect.1", "opengeo.viewer.connect.2"].includes(event.data?.type)
      || event.ports?.length !== 1 || port) return;
    port = event.ports[0];
    port.onmessage = ({data}) => {
      if (!data || typeof data !== 'object') return;
      if (data.type === 'resize') {view.resize(); return;}
      if (data.type !== 'update' || !Number.isSafeInteger(data.id) || !loaded) return;
      try {view.update(data.options); port.postMessage({type: 'updated', id: data.id, ...state()});}
      catch {port.postMessage({type: 'rejected', id: data.id});}
    };
    port.start?.(); if (loaded) ready();
  });
  globalThis.addEventListener('pagehide', () => {port?.close(); view.dispose();}, {once: true});
}

export function exportViewRuntimeSource() {
  return `${mapLayoutRuntimeSource()}\n${normalizeExportCamera.toString()}\n${normalizeExportPresentation.toString()}\n${createExportMapView.toString()}\n${exportFragmentOptions.toString()}\n${exportViewerBridge.toString()}`;
}

export function nativeExportFactorySource(nativeRuntime) {
  const ending = 'export {\n  createView\n};\n';
  if (!nativeRuntime?.startsWith('\nconst clone =') || !nativeRuntime.endsWith(ending)) throw Error('The native map viewer is unavailable in this Studio release.');
  return `const createNativeView=(()=>{${nativeRuntime.slice(0, -ending.length)}\nreturn createView;})();`;
}
