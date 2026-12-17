/** Isolated retained HTML. A transferred port grants only bounded viewer controls. */
export function createView({html, title, height = 560, width = "100%", invalidation,
  signal, layerSelections = [], camera, layers, layout, components, notes, viewId, showPanelMenu,
  document: ownerDocument = globalThis.document} = {}) {
  if (typeof html !== "string" || !html) throw TypeError("Map HTML must be non-empty text.");
  if (!ownerDocument?.createElement) throw Error("A browser document is required.");
  const root = ownerDocument.createElement("div"), frame = ownerDocument.createElement("iframe");
  frame.title = String(title ?? 'Map');
  frame.setAttribute("sandbox", "allow-scripts");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.style.border = "0";
  const configurable = html.includes('opengeo.viewer.connect.2');
  const interactive = configurable || html.includes('"opengeo.viewer.connect.1"');
  let disposed = false, port = null, nextId = 0, resolveReady, rejectReady;
  let logicalLayers = [], deadline = null, presentationState = null, layoutState = null;
  const pending = new Map();
  const ready = new Promise((resolve, reject) => {resolveReady = resolve; rejectReady = reject;});
  ready.catch(() => {});
  const capabilities = Object.freeze({version: configurable ? 3 : 2, presentation: configurable, namedViews: configurable, camera: interactive, layers: interactive,
    resize: true, readiness: interactive ? "map" : "document"});
  const check = () => {if (disposed) throw Error("This map is disposed.");};
  const dimensions = options => {
    if (!options || Object.keys(options).some(key => !["width", "height"].includes(key)))
      throw TypeError("Use width and height for resize.");
    for (const value of Object.values(options)) {
      if (!(typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 32768)
        && !(value === "auto" || typeof value === "string"
          && /^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:px|%|vh|vw|rem|em)$/.test(value)))
        throw TypeError("Invalid viewer dimensions.");
    }
  };
  const resize = (options = {}) => {
    check(); dimensions(options);
    for (const key of Object.keys(options)) frame.style[key] = typeof options[key] === "number"
      ? `${options[key]}px` : options[key];
    if (port) port.postMessage({type: "resize"});
    return root;
  };
  const update = (options = {}) => {
    check();
    if (!options || Object.keys(options).some(key =>
      !["camera", "layers", "width", "height", ...(configurable ? ["layout", "components", "title", "notes", "viewId", "showPanelMenu"] : [])].includes(key)))
      throw TypeError("Unsupported viewer option.");
    const size = Object.fromEntries(["width", "height"].filter(key => options[key] !== undefined)
      .map(key => [key, options[key]]));
    dimensions(size);
    const controls = Object.fromEntries(["camera", "layers", ...(configurable ? ["layout", "components", "title", "notes", "viewId", "showPanelMenu"] : [])]
      .filter(key => options[key] !== undefined)
      .map(key => [key, structuredClone(options[key])]));
    if (Object.keys(controls).length && !interactive)
      throw Error("This retained viewer does not support camera or Layer updates.");
    if (Object.keys(size).length) resize(size);
    if (!Object.keys(controls).length) return Promise.resolve(root);
    return ready.then(() => {
      check();
      if (pending.size >= 64) throw Error("Too many pending viewer updates.");
      const id = ++nextId;
      return new Promise((resolve, reject) => {
        pending.set(id, {resolve, reject});
        port.postMessage({type: "update", id, options: controls});
      });
    });
  };
  const acceptState = data => {
    if (!configurable || !data.presentation || !data.layout) return;
    if (JSON.stringify([data.presentation, data.layout]).length > 49152) throw Error('Map display state exceeds its limit.');
    presentationState = structuredClone(data.presentation); layoutState = structuredClone(data.layout);
  };
  const loaded = () => {
    if (disposed) return;
    if (!interactive) {resolveReady(root); return;}
    if (port) {dispose(); return;}
    const Channel = ownerDocument.defaultView?.MessageChannel ?? globalThis.MessageChannel;
    if (!Channel) {rejectReady(Error("MessageChannel is required for this viewer.")); return;}
    const channel = new Channel(); port?.close(); port = channel.port1;
    port.onmessage = ({data}) => {
      if (disposed || !data || typeof data !== "object") return;
      if (data.type === "ready") {
        try {acceptState(data);} catch (error) {rejectReady(error); return;}
        const layers = data.layers ?? [];
        if (!Array.isArray(layers) || layers.length > 128 || layers.some(layer =>
          !layer || typeof layer.id !== "string" || layer.id.length > 200
          || typeof layer.title !== "string" || layer.title.length > 300)) {
          rejectReady(Error("Invalid logical Layer identities.")); return;
        }
        logicalLayers = layers.map(({id, title}) => ({id, title,
          binding: layerSelections.find(item => item.layerId === id)?.reusableLayer ?? null}));
        clearTimeout(deadline); resolveReady(root);
      }
      else if (data.type === "error") {
        clearTimeout(deadline); rejectReady(Error("The retained map could not open."));
      }
      else if (data.type === "updated" || data.type === "rejected") {
        const operation = pending.get(data.id); if (!operation) return;
        pending.delete(data.id);
        if (data.type === "updated") {
          try {acceptState(data); operation.resolve(root);} catch (error) {operation.reject(error);}
        }
        else operation.reject(Error("The retained viewer rejected this update."));
      }
      else if (data.type === 'state') {
        try {acceptState(data);} catch {return;}
        root.dispatchEvent(new (ownerDocument.defaultView?.CustomEvent ?? globalThis.CustomEvent)('viewchange', {detail: structuredClone(presentationState)}));
      }
    };
    deadline = setTimeout(() => {
      rejectReady(Error("The retained viewer did not become ready.")); port?.close();
    }, 30000);
    deadline?.unref?.();
    frame.contentWindow.postMessage({type: configurable ? "opengeo.viewer.connect.2" : "opengeo.viewer.connect.1"}, "*", [channel.port2]);
  };
  const dispose = () => {
    if (disposed) return;
    disposed = true; clearTimeout(deadline); signal?.removeEventListener("abort", dispose);
    frame.removeEventListener("load", loaded); port?.close();
    rejectReady(Error("This map is disposed."));
    for (const operation of pending.values()) operation.reject(Error("This map is disposed."));
    pending.clear(); frame.srcdoc = ""; root.remove();
  };
  const initial = Object.fromEntries(Object.entries({camera, layers, layout, components, notes, viewId, showPanelMenu,
    ...(configurable ? {title} : {})}).filter(([, value]) => value !== undefined));
  const initialized = ready.then(() => Object.keys(initial).length ? update(initial) : root);
  initialized.catch(() => {});
  Object.defineProperties(root, {ready: {value: initialized}, update: {value: update},
    getPresentation: {value: () => {check(); if (!configurable) throw Error('This retained map has no presentation controls.'); return structuredClone(presentationState);}},
    getLayoutState: {value: () => {check(); if (!configurable) throw Error('This retained map has no presentation controls.'); return structuredClone(layoutState);}},
    getLogicalLayers: {value: () => structuredClone(logicalLayers)},
    resize: {value: resize}, dispose: {value: dispose}, capabilities: {value: capabilities}});
  resize({width, height}); frame.addEventListener("load", loaded); frame.srcdoc = html;
  root.append(frame);
  if (signal?.aborted) dispose(); else signal?.addEventListener("abort", dispose, {once: true});
  if (invalidation) Promise.resolve(invalidation).then(dispose, dispose);
  return root;
}
