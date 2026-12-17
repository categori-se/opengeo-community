/** Independent, retained map panels. No renderer, data fetch or shared state. */
export const MAP_LAYOUT_VERSION = 'opengeo.map-layout/1';

const KEYS = ['title', 'map', 'controls', 'legend', 'inset', 'inspector', 'notes', 'sources'];
const LABELS = {title: 'Title', map: 'Map', controls: 'Layers and controls', legend: 'Legend',
  inset: 'Overview map', inspector: 'Feature details', notes: 'Reading notes', sources: 'Sources'};
const THRESHOLDS = {title: 0, map: 0, controls: 0, legend: 480, inset: 760, inspector: 960, notes: 620, sources: 0};
const REQUIRED = new Set(['map', 'sources']);
const PRESETS = ['balanced', 'map-first', 'compare'];
const CSS = `
.og-map-view{box-sizing:border-box;min-width:0;max-width:100%;font:inherit;color:inherit;--og-map-border:var(--theme-foreground-faint,#ccd6da);--og-map-muted:var(--theme-foreground-muted,#516773)}
.og-map-view *, .og-map-view *::before, .og-map-view *::after{box-sizing:border-box}
.og-map-view [hidden]{display:none!important}
.og-map-view h2,.og-map-view h3{margin:0 0 .65rem;line-height:1.25}
.og-map-view p{max-width:75ch;overflow-wrap:anywhere}
.og-map-view-toolbar{margin-block:.75rem}
.og-map-view-menu>summary{width:fit-content;min-height:44px;padding:.65rem .85rem;border:1px solid var(--og-map-border);border-radius:.4rem;cursor:pointer}
.og-map-view-menu[open]>summary{margin-bottom:.75rem}
.og-map-view-choices{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,16rem),1fr));gap:.65rem 1rem;padding:1rem;border:1px solid var(--og-map-border);border-radius:.4rem}
.og-map-view-choices label{display:grid;grid-template-columns:minmax(0,1fr) minmax(6.5rem,auto);gap:.6rem;align-items:center;min-width:0}
.og-map-view :is(button,select,input,textarea){max-width:100%;font:inherit;color:inherit}
.og-map-view :is(button,select){min-height:44px;border:1px solid var(--og-map-border);border-radius:.3rem;padding:.4rem .65rem;background:var(--theme-background,transparent)}
.og-map-view option{background:var(--theme-background,Canvas);color:var(--theme-foreground,CanvasText)}
.og-map-view :focus-visible{outline:2px solid var(--theme-foreground-focus,#326d98);outline-offset:3px}
.og-map-view-content{display:grid;grid-template-columns:minmax(0,1fr) minmax(15rem,20rem);gap:1rem;align-items:start}
.og-map-panel{min-width:0;max-width:100%;overflow-wrap:anywhere}
.og-map-view-content>.og-map-panel{grid-column:2;border-top:1px solid var(--og-map-border);padding-top:.75rem}
.og-map-view-content>.og-map-panel[data-component=map]{grid-column:1;grid-row:1/span 8;border:0;padding:0;position:sticky;top:.5rem}
.og-map-panel :is(svg,img,canvas){max-width:100%}
.og-map-panel table{max-width:100%}
.og-map-view-sources{margin-top:1rem;padding-top:.75rem;border-top:1px solid var(--og-map-border);font-size:.875em}
.og-map-view-sources summary{cursor:pointer;min-height:44px;padding-block:.6rem}
.og-map-view[data-size=stacked]>.og-map-view-content{grid-template-columns:repeat(2,minmax(0,1fr))}
.og-map-view[data-size=stacked]>.og-map-view-content>.og-map-panel{grid-column:auto}
.og-map-view[data-size=stacked]>.og-map-view-content>.og-map-panel[data-component=map]{grid-column:1/-1;grid-row:auto;position:static}
.og-map-view[data-size=compact]>.og-map-view-content{grid-template-columns:minmax(0,1fr)}
.og-map-view[data-size=compact]>.og-map-view-content>.og-map-panel{grid-column:1;grid-row:auto;position:static}
`;

const clone = value => JSON.parse(JSON.stringify(value));
function visibility(value) {
  if (value === true) return 'show';
  if (value === false) return 'hide';
  if (value === null) return 'auto';
  if (!['auto', 'show', 'hide'].includes(value)) throw new TypeError('Panel visibility must be Auto, Show or Hide.');
  return value;
}
function normalize(current, patch, available) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new TypeError('Map layout options must be an object.');
  for (const key of Object.keys(patch)) if (!['layout', 'components'].includes(key)) throw new TypeError(`Unknown map layout option: ${key}`);
  const next = clone(current);
  if (Object.hasOwn(patch, 'layout')) {
    if (!PRESETS.includes(patch.layout)) throw new TypeError('Unknown map layout preset.');
    next.layout = patch.layout;
  }
  if (Object.hasOwn(patch, 'components')) {
    if (!patch.components || typeof patch.components !== 'object' || Array.isArray(patch.components)) throw new TypeError('Components must be an object.');
    for (const [key, value] of Object.entries(patch.components)) {
      if (!available.has(key)) throw new TypeError(`Unavailable map component: ${key}`);
      const mode = visibility(value);
      if (REQUIRED.has(key) && mode === 'hide') throw new TypeError(`${LABELS[key]} must remain available.`);
      next.components[key] = mode;
    }
  }
  return next;
}

/**
 * Components are DOM nodes or {element, ready?, suspend?, resume?, resize?, dispose?}.
 * User overrides > host options > saved options > defaults. Missing fields retain
 * state; null resets a component to Auto; false explicitly hides it. Required
 * attribution remains available. Nodes are never recreated on layout changes.
 */
export function createMapLayout({components, saved = {}, options = {}, invalidation, signal,
  document: doc = globalThis.document, ResizeObserver: Observer = globalThis.ResizeObserver} = {}) {
  if (!doc?.createElement || !components || typeof components !== 'object') throw new TypeError('Map components and a browser document are required.');
  for (const key of Object.keys(components)) if (!KEYS.includes(key)) throw new TypeError(`Unknown map component: ${key}`);
  for (const key of REQUIRED) if (!components[key]) throw new TypeError(`${LABELS[key]} component is required.`);
  const available = new Set(Object.keys(components));
  const defaults = {layout: 'balanced', components: Object.fromEntries([...available].map(key => [key, 'auto']))};
  let state = normalize(normalize(defaults, saved, available), options, available);
  let width = 1024, disposed = false, suspended = false;
  const records = new Map(), selectors = new Map();
  const root = doc.createElement('section'); root.className = 'og-map-view'; root.dataset.mapLayout = MAP_LAYOUT_VERSION;
  const make = (tag, cls, text) => {const el = doc.createElement(tag); if (cls) el.className = cls; if (text != null) el.textContent = text; return el;};
  const style = make('style'); style.textContent = CSS; root.append(style);
  const toolbar = make('div', 'og-map-view-toolbar'), menu = make('details', 'og-map-view-menu');
  const summary = make('summary', '', 'View panels'), choices = make('div', 'og-map-view-choices');
  menu.append(summary, choices); toolbar.append(menu);
  const content = make('div', 'og-map-view-content');
  for (const key of KEYS.filter(key => available.has(key))) {
    const component = components[key], element = component.element ?? component;
    if (!element?.nodeType || element.ownerDocument !== doc) throw new TypeError(`${LABELS[key]} must be a DOM element in this document.`);
    const panel = make(key === 'title' ? 'header' : key === 'sources' ? 'footer' : 'section', 'og-map-panel');
    panel.dataset.component = key; panel.setAttribute('aria-label', LABELS[key]); panel.append(element);
    records.set(key, {component, element, panel, visible: true});
    if (key === 'title') root.append(panel);
    else if (key === 'sources') panel.classList.add('og-map-view-sources');
    else content.append(panel);
  }
  root.append(toolbar, content, records.get('sources').panel);
  const presetLabel = make('label', '', 'Layout'), preset = make('select'); preset.setAttribute('aria-label', 'Map panel layout');
  for (const [value, text] of [['balanced', 'Balanced'], ['map-first', 'Map first'], ['compare', 'Map and overview']]) {
    const option = make('option', '', text); option.value = value; preset.append(option);
  }
  presetLabel.append(preset); choices.append(presetLabel);
  const emit = (name, detail) => root.dispatchEvent(new (doc.defaultView?.CustomEvent ?? globalThis.CustomEvent)(name, {detail}));
  const active = key => {
    if (REQUIRED.has(key)) return true;
    const mode = state.components[key];
    if (mode !== 'auto') return mode === 'show';
    if (state.layout === 'map-first') return ['title', 'controls'].includes(key);
    if (state.layout === 'compare' && key === 'inset') return true;
    return width >= THRESHOLDS[key];
  };
  function synchronize() {
    root.dataset.size = width >= 900 ? 'wide' : width >= 620 ? 'stacked' : 'compact';
    root.dataset.preset = state.layout; preset.value = state.layout;
    let hidden = 0;
    for (const [key, record] of records) {
      const show = active(key);
      record.panel.hidden = !show;
      if (record.visible !== show) {
        record.visible = show;
        if (!show) record.component.suspend?.();
        else if (!suspended) {record.component.resume?.(); record.component.resize?.();}
      }
      if (!show) hidden++;
      if (selectors.has(key)) selectors.get(key).value = state.components[key];
    }
    summary.textContent = `View panels${hidden ? ` · ${hidden} hidden` : ''}`;
  }
  function update(patch) {
    if (disposed) throw new Error('This map layout is disposed.');
    const next = normalize(state, patch, available); // Validate the entire change before applying it.
    if (JSON.stringify(next) === JSON.stringify(state)) return root;
    state = next; synchronize(); emit('viewchange', root.getState()); return root;
  }
  root.validate = patch => normalize(state, patch, available);
  preset.addEventListener('change', () => update({layout: preset.value}));
  for (const key of KEYS.filter(key => available.has(key) && !REQUIRED.has(key))) {
    const label = make('label', '', LABELS[key]), select = make('select'); select.setAttribute('aria-label', `${LABELS[key]} panel`);
    for (const [value, text] of [['auto', 'Auto'], ['show', 'Show'], ['hide', 'Hide']]) {const option = make('option', '', text); option.value = value; select.append(option);}
    select.addEventListener('change', () => update({components: {[key]: select.value}}));
    label.append(select); choices.append(label); selectors.set(key, select);
  }
  const reset = make('button', '', 'Reset layout'); reset.type = 'button'; reset.addEventListener('click', () => update(defaults)); choices.append(reset);
  root.getState = () => ({version: MAP_LAYOUT_VERSION, ...clone(state), size: root.dataset.size,
    effective: Object.fromEntries([...records].map(([key, record]) => [key, record.visible]))});
  root.update = update;
  root.getComponent = key => records.get(key)?.element;
  root.setComponentVisible = (key, value) => update({components: {[key]: value}});
  root.resize = () => {
    if (disposed || suspended) return;
    const measured = root.getBoundingClientRect().width;
    if (measured > 0) width = measured;
    synchronize();
    for (const record of records.values()) if (record.visible) record.component.resize?.();
  };
  root.suspend = () => {if (disposed || suspended) return; suspended = true; for (const r of records.values()) if (r.visible) r.component.suspend?.();};
  root.resume = () => {if (disposed || !suspended) return; suspended = false; for (const r of records.values()) if (r.visible) r.component.resume?.(); root.resize();};
  let observer;
  root.dispose = () => {
    if (disposed) return;
    disposed = true; observer?.disconnect(); signal?.removeEventListener('abort', root.dispose);
    for (const r of records.values()) r.component.dispose?.();
    root.remove();
  };
  observer = Observer ? new Observer(() => root.resize()) : null;
  observer?.observe(root);
  root.ready = Promise.all([...records.values()].map(r => r.component.ready)).then(() => {
    if (disposed) throw new DOMException('Map layout disposed before it was ready.', 'AbortError');
    root.resize(); emit('viewready', root.getState()); return root;
  });
  // A caller may use only the DOM interface; cancellation must not cause an unhandled rejection.
  root.ready.catch(() => {});
  if (signal?.aborted) root.dispose(); else signal?.addEventListener('abort', root.dispose, {once: true});
  if (invalidation) Promise.resolve(invalidation).then(root.dispose, root.dispose);
  synchronize();
  return root;
}

// Keep exported viewers self-contained while using the exact same layout code.
export function mapLayoutRuntimeSource() {
  return `const createMapLayout=(()=>{const MAP_LAYOUT_VERSION=${JSON.stringify(MAP_LAYOUT_VERSION)};
const KEYS=${JSON.stringify(KEYS)},LABELS=${JSON.stringify(LABELS)},THRESHOLDS=${JSON.stringify(THRESHOLDS)},PRESETS=${JSON.stringify(PRESETS)};
const REQUIRED=new Set(${JSON.stringify([...REQUIRED])}),CSS=${JSON.stringify(CSS)};
const clone=${clone.toString()};${visibility.toString()}\n${normalize.toString()}\nreturn ${createMapLayout.toString()};})();`;
}
