import {validateMapFilter, combineMapFilters} from "./mapFilter.js";
import {validateLayerStyleReference, referencedStylePaint} from "./layerStyleReference.js";
import {canonicalJson} from "./artifactCanonicalJson.js";
import {POINT_SYMBOLS, pointSymbolImageId, pointSymbolImages, pointSymbolStyleParts} from "./pointSymbols.js";
import {normalizeExportPresentation, exportViewRuntimeSource, nativeExportFactorySource} from './exportMapView.js';
// A publication is data + style + a viewer, never a serialized Studio session.
const paintTypes = new Set(["fill", "line", "circle", "raster", "heatmap", "fill-extrusion"]);
const sourceKeys = ["type", "data", "tiles", "tileSize", "scheme", "minzoom", "maxzoom", "bounds", "attribution", "cluster", "clusterRadius", "clusterMaxZoom", "generateId", "promoteId", "lineMetrics", "tolerance", "buffer"];
const escapeHtml = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;", "<":"&lt;", ">":"&gt;", '"':"&quot;", "'":"&#39;"}[c]));
const json = value => JSON.stringify(value).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const localTextSymbol = item => item.type === "symbol" && item.layout?.["text-field"] !== undefined
  && item.layout?.["icon-image"] === undefined
  && !JSON.stringify(item.layout["text-field"]).includes('"image"');
const builtInPointImageIds = new Set(POINT_SYMBOLS.map(({id}) => pointSymbolImageId(id)));
const symbolLayout = part => Object.fromEntries(Object.entries(part.layout ?? {}).filter(([key]) => key !== "visibility"));

function packagedPointSymbols(layer, paints, boundStyle) {
  const displayed = paints.filter(part => part.type === "symbol" && part.layout?.["icon-image"] !== undefined);
  if (!displayed.length) return {ids: new Set(), images: []};
  if (!["Point", "MultiPoint"].includes(layer.geometryType)
    || (layer.styleReference && !boundStyle?.pointSymbolStyle)) {
    throw Error("This layer needs viewer features or symbol assets not yet packaged.");
  }
  const style = boundStyle?.pointSymbolStyle ?? layer.style;
  const expected = boundStyle
    ? referencedStylePaint(boundStyle, layer).filter(part => part.type === "symbol")
    : pointSymbolStyleParts(layer).map(part => ({...part, id: `${layer.layerId}-${part.id}`,
      paint: {...part.paint, "icon-opacity": (part.paint?.["icon-opacity"] ?? 1) * (layer.opacity ?? 1)}}));
  if (expected.length !== displayed.length || expected.some(part => {
    const actual = displayed.find(item => item.id === part.id);
    return !actual || canonicalJson(symbolLayout(actual)) !== canonicalJson(symbolLayout(part))
      || canonicalJson(actual.paint ?? {}) !== canonicalJson(part.paint ?? {});
  })) throw Error("Displayed point symbols differ from the Project. Reapply the symbols before exporting.");
  const neededImages = new Set(expected.flatMap(part => {
    const image = part.layout["icon-image"];
    return typeof image === "string" ? [image]
      : [...image.slice(3, -1).filter((_, index) => index % 2 === 0), image.at(-1)];
  }));
  const images = pointSymbolImages(style).filter(image => neededImages.has(image.id)).map(image => {
    const {pixels} = image;
    if (!builtInPointImageIds.has(image.id) || pixels?.width !== 64 || pixels?.height !== 64
      || pixels.data?.length !== 16384 || image.pixelRatio !== 2) throw Error("Built-in point symbol image is invalid.");
    const data = Array.from(pixels.data);
    if (!data.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) throw Error("Built-in point symbol pixels are invalid.");
    return {id: image.id, width: 64, height: 64, data, pixelRatio: 2};
  });
  if (images.length !== neededImages.size) throw Error("Built-in point symbol image is unavailable.");
  return {ids: new Set(expected.map(part => part.id)), images};
}

function packagedPatternImages(paints, boundStyle) {
  const ids = new Set();
  for (const part of paints) for (const [key, value] of Object.entries(part.paint ?? {})) {
    if (!key.endsWith("-pattern")) continue;
    if (key !== "fill-pattern" || typeof value !== "string" || !boundStyle?.pattern) throw Error("Pattern images are not yet packaged.");
    ids.add(value);
  }
  return [...ids].map(id => {
    const image = boundStyle.images?.find(item => item.id === id);
    const pixels = image?.pixels;
    if (!pixels || pixels.width !== 64 || pixels.height !== 64 || pixels.data?.length !== 16384
      || !Number.isFinite(image.pixelRatio) || image.pixelRatio < 1 || image.pixelRatio > 8) throw Error("Pattern image is unavailable or invalid.");
    const data = Array.from(pixels.data);
    if (!data.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) throw Error("Pattern pixels are invalid.");
    return {id, width:64, height:64, data, pixelRatio:image.pixelRatio};
  });
}

export function publicTileOrigin(value) {
  const url = new URL(value);
  const credentialKeys = [...url.searchParams.keys()].some(raw => {
    let key = raw;
    for (let round = 0; round < 3; round++) {
      let decoded; try {decoded = decodeURIComponent(key);} catch {return true;}
      if (decoded === key) break; key = decoded;
    }
    return /[%\x00-\x1f\x7f]/.test(key) || /token|key|secret|signature|credential|authorization|session/i.test(key);
  });
  if (credentialKeys || url.protocol !== "https:" || url.username || url.password || url.hash
    || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname)
    || /^[\d.]+$/.test(url.hostname) || url.hostname.includes(":")
    || /(?:^|\.)(?:studio|preview\.studio|source)\.opengeo\.tools$/.test(url.hostname)
    || /(?:token|key|secret|signature|credential|authorization|session)/i.test(url.search)
    || /\/api(?:\/|$)/i.test(url.pathname)) {
    throw Error("Use a public HTTPS tile URL without account credentials or signed access.");
  }
  return url.origin;
}

export function inspectStaticMapLayers({style, layers, handles, mode = "offline", includeLabels = true}) {
  return layers.map(layer => {
    const handle = handles.get(layer.layerId);
    const source = style.sources?.[handle?.sourceId];
    const displayed = (style.layers ?? []).filter(item => handle?.layerIds?.includes(item.id));
    const omittedLabels = includeLabels ? [] : displayed.filter(item => localTextSymbol(item) && item.source === handle?.sourceId);
    const paints = displayed.filter(item => !omittedLabels.includes(item));
    let reason = null;
    let pointSymbols = {ids: new Set(), images: []}, pointSymbolError = null;
    try { pointSymbols = packagedPointSymbols(layer, paints, layer.styleReference ? handle?.boundStyle : null); }
    catch (error) { pointSymbolError = error.message; }
    if (!source || !paints.length) reason = "Layer is not loaded in this view.";
    else if (pointSymbolError) reason = pointSymbolError;
    else if (paints.some(item => (!paintTypes.has(item.type) && !localTextSymbol(item) && !pointSymbols.ids.has(item.id)) || item.source !== handle.sourceId)) reason = "This layer needs viewer features or label assets not yet packaged.";
    else if (source.type === "geojson" && source.data && typeof source.data === "object") {
      if (!["FeatureCollection", "Feature"].includes(source.data.type)) reason = "Inline GeoJSON is required.";
    } else if (mode === "live" && source.type === "raster" && source.tiles?.length) {
      try { source.tiles.forEach(publicTileOrigin); } catch (error) { reason = error.message; }
    } else reason = mode === "offline" ? "Requires network data; not an offline layer." : "Only inline GeoJSON and public raster tile layers are supported in this export.";
    let images = [];
    try { images = [...packagedPatternImages(paints, layer.styleReference ? handle?.boundStyle : null), ...pointSymbols.images]; }
    catch (error) { reason = error.message; }
    if (layer.filter != null || handle?.baseFilters) {
      try {
        if (layer.filter != null) validateMapFilter(layer.filter);
        for (const part of paints) {
          const expected = combineMapFilters(handle?.baseFilters?.[part.id], layer.filter);
          if (canonicalJson(part.filter ?? null) !== canonicalJson(expected)) {
            throw Error("Displayed filtering differs from the Project. Reapply the filter before exporting.");
          }
        }
      } catch (error) { reason = error.message; }
    }
    if (layer.styleReference) {
      try {
        const reference = validateLayerStyleReference(layer.styleReference);
        if (!handle?.boundStyle || canonicalJson(handle.boundStyle.reference) !== canonicalJson(reference)) {
          throw Error("The pinned Style is not resolved in this view.");
        }
        const expected = referencedStylePaint(handle.boundStyle, layer).filter(item => includeLabels || !localTextSymbol(item));
        if (expected.length !== paints.length || expected.some(part => {
          const displayed = paints.find(item => item.id === part.id);
          return !displayed || displayed.type !== part.type || canonicalJson(displayed.paint) !== canonicalJson(part.paint)
            || canonicalJson(symbolLayout(displayed)) !== canonicalJson(symbolLayout(part));
        })) throw Error("Displayed styling differs from the pinned Style. Reload it before exporting.");
      } catch (error) { reason = error.message; }
    }
    if (layer.pointClustering?.enabled) reason = "Point clustering is not supported in interactive HTML exports. Disable clustering for this Layer or capture it in Print Studio.";
    const plain = value => typeof value === "string" ? value.replace(/<[^>]*>/g, "") : null;
    const recordedMetadata = {datasetId: plain(layer.datasetId), datasetVersionId: plain(layer.datasetVersionId),
      sourceType: plain(layer.sourceType), geometryType: plain(layer.geometryType),
      sourceVersion: ["string", "number"].includes(typeof layer.sourceVersion) ? String(layer.sourceVersion) : null,
      license: plain(layer.license), sourceAttribution: plain(layer.attribution ?? source?.attribution),
      curatedAttribution: plain(layer.metadata?.curated?.attribution ?? layer.curatedAttribution)};
    return {recordedMetadata, ...(layer.styleReference ? {styleReference: structuredClone(layer.styleReference)} : {}), id: layer.layerId, title: layer.title ?? layer.layerId, visible: layer.visible !== false, reason, source,
      attribution: source?.attribution ?? layer.attribution ?? "", paints, images, omittedLabelCount: omittedLabels.length,
      paintOrder: Object.fromEntries((style.layers ?? []).map((item, index) => [item.id, index])), sourceId: handle?.sourceId};
  });
}

export function staticMapDocument(options) {
  return compileStaticMapDocument(options).html;
}

export function compileStaticMapDocument({title, view, candidates, selectedIds, mode = "offline", runtimeJs, runtimeCss, runtimeLicense, storyChapters = null, nativeRuntime, presentation}) {
  if (!["live", "offline"].includes(mode)) throw Error("Choose live or offline output.");
  const selected = candidates.filter(item => selectedIds.includes(item.id));
  if (!selected.length || selected.length !== new Set(selectedIds).size || selected.some(item => item.reason)) throw Error("Select supported layers before exporting.");
  if (!runtimeJs || !runtimeCss || !runtimeLicense) throw Error("The packaged viewer is unavailable.");
  const origins = new Set();
  const style = {version: 8, sources: {}, layers: [{id: "export-background", type: "background", paint: {"background-color": "#e7ecef"}}]};
  const controls = [];
  for (const item of selected) {
    const source = Object.fromEntries(sourceKeys.filter(key => item.source[key] !== undefined).map(key => [key, structuredClone(item.source[key])]));
    if (source.type === "raster") {
      if (mode !== "live") throw Error("Offline editions cannot use network sources.");
      source.tiles.forEach(url => origins.add(publicTileOrigin(url)));
    } else if (source.type !== "geojson" || typeof source.data !== "object") throw Error("Unsupported source.");
    if (item.attribution) source.attribution = escapeHtml(String(item.attribution).replace(/<[^>]*>/g, ""));
    style.sources[item.sourceId] = source;
    for (const paint of item.paints) {
      const {metadata, ...spec} = paint;
      style.layers.push({...structuredClone(spec), layout: {...spec.layout, visibility: item.visible ? "visible" : "none"}});
    }
    controls.push({logicalId: item.id, title: item.title, ids: item.paints.map(paint => paint.id), visible: item.visible});
  }
  const order = Object.assign({}, ...selected.map(item => item.paintOrder));
  style.layers.sort((a, b) => (a.id === "export-background" ? -1 : order[a.id]) - (b.id === "export-background" ? -1 : order[b.id]));
  const camera = {center: view?.center ?? [0, 0], zoom: view?.zoom ?? 2, pitch: view?.pitch ?? 0, bearing: view?.bearing ?? 0};
  if (!Array.isArray(camera.center) || camera.center.length !== 2 || ![...camera.center, camera.zoom, camera.pitch, camera.bearing].every(Number.isFinite)) throw Error("Map view is invalid.");
  const images = [], imageIds = new Map();
  for (const image of selected.flatMap(item => item.images ?? [])) {
    const previous = imageIds.get(image.id);
    if (previous) {
      if (builtInPointImageIds.has(image.id) && canonicalJson(previous) === canonicalJson(image)) continue;
      throw Error("Map image identities conflict.");
    }
    imageIds.set(image.id, image);images.push(image);
  }
  let chapterViews = null;
  if (storyChapters !== null) {
    if (!Array.isArray(storyChapters) || !storyChapters.length) throw Error("Story chapters are invalid.");
    const ids = new Set();
    chapterViews = storyChapters.map(chapter => {
      const location = chapter?.location;
      if (typeof chapter?.id !== "string" || !chapter.id || ids.has(chapter.id)
        || !["flyTo", "easeTo", "jumpTo"].includes(chapter.mapAnimation)
        || !Array.isArray(location?.center) || location.center.length !== 2
        || ![...location.center, location.zoom, location.pitch, location.bearing].every(Number.isFinite)
        || Math.abs(location.center[0]) > 180 || Math.abs(location.center[1]) > 90
        || location.zoom < 0 || location.zoom > 24 || location.pitch < 0 || location.pitch > 85) throw Error("Story chapter camera is invalid.");
      ids.add(chapter.id);
      return {id: chapter.id, mapAnimation: chapter.mapAnimation,
        location: {center: [...location.center], zoom: location.zoom, pitch: location.pitch, bearing: location.bearing}};
    });
  }
  const payload = {title: String(title), mode, view: camera, style, controls, images,
    ...(chapterViews ? {storyChapters: chapterViews} : {})};
  if (JSON.stringify(payload).length > 20 * 1024 * 1024) throw Error("Selected map exceeds the 20 MB export limit.");
  if (presentation && !nativeRuntime) throw Error('Configurable map export requires the packaged native viewer.');
  if (nativeRuntime) return configurableMapDocument({payload, selected, origins, runtimeJs, runtimeCss, runtimeLicense, nativeRuntime, presentation});
  const inlineRuntime = runtimeJs.replace(/<\/script/gi, match => match.replace('/', '\\/'));
  const policy = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src blob:; child-src blob:; img-src data: blob: ${[...origins].join(" ")}; connect-src blob: ${[...origins].join(" ")}; base-uri 'none'; form-action 'none'`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}"><title>${escapeHtml(title)}</title>
<style>${runtimeCss.replace(/<\/style/gi, "<\\/style")}
html,body{height:100%;margin:0;font:14px system-ui,sans-serif}#map{position:absolute;inset:0}#panel{position:absolute;top:10px;left:10px;max-width:min(310px,calc(100vw - 90px));max-height:60vh;overflow:auto;background:#fff;color:#222;padding:10px 14px;border-radius:5px;box-shadow:0 1px 5px #0004}h1{font-size:16px;margin:0 0 6px}label{display:block;margin:8px 0}summary{cursor:pointer}#status{font-size:12px;max-width:35em}#license{white-space:pre-wrap;font-size:11px} @media(prefers-color-scheme:dark){#panel{background:#202020;color:#eee}}</style></head>
<body><div id="map" aria-label="Interactive map"></div><section id="panel"><h1>${escapeHtml(title)}</h1><details open><summary>Layers</summary><div id="layers"></div></details><button id="reset">Reset view</button><p id="status" role="status">Opening map…</p><details><summary>Viewer license</summary><pre id="license">${escapeHtml(runtimeLicense)}</pre></details></section>
<script>${inlineRuntime}</script>
<script>const publication=${json(payload)};
const status=document.getElementById('status');
try {
 const map=new maplibregl.Map({container:'map',style:{...publication.style,layers:publication.style.layers.filter(layer=>layer.id==='export-background')},...publication.view,attributionControl:true,transformRequest:url=>({url,credentials:'omit'})});
 map.addControl(new maplibregl.NavigationControl(),'top-right');
 (${viewerBridge.toString()})(map,publication);
 document.getElementById('reset').onclick=()=>map.jumpTo(publication.view);
 map.on('load',()=>{
 for(const image of publication.images)map.addImage(image.id,{width:image.width,height:image.height,data:new Uint8Array(image.data)},{pixelRatio:image.pixelRatio});
 for(const layer of publication.style.layers)if(layer.id!=='export-background')map.addLayer(layer);
 status.textContent=publication.mode==='offline'?'Offline edition · selected vector data included · labels use local fonts':'Live services · internet required · no archive fallback';
 for(const layer of publication.controls){const label=document.createElement('label'),input=document.createElement('input');input.type='checkbox';input.checked=layer.visible;input.onchange=()=>layer.ids.forEach(id=>map.setLayoutProperty(id,'visibility',input.checked?'visible':'none'));label.append(input,document.createTextNode(' '+layer.title));document.getElementById('layers').append(label);}});
 if(publication.storyChapters){
 let chapter=publication.storyChapters[0];
 const showChapter=()=>map[chapter.mapAnimation]({...chapter.location,essential:false});
 window.addEventListener('message',event=>{
 const value=event.data;
 if(event.source!==window.parent||!value||typeof value!=='object'||Array.isArray(value)
 ||value.schema!=='opengeo.story-chapter.1'||typeof value.id!=='string'
 ||Object.keys(value).some(key=>!['schema','id'].includes(key)))return;
 const next=publication.storyChapters.find(item=>item.id===value.id);if(!next)return;
 chapter=next;if(map.getStyle())showChapter();});
 map.once('load',showChapter);}
 map.on('error',()=>{status.textContent='A map resource could not load. No alternate data source was substituted.';});
} catch(error){status.textContent='Map viewer unavailable. This browser needs WebGL support.';}
</script></body></html>`;
  return {html, payload};
}

function configurableMapDocument({payload, selected, origins, runtimeJs, runtimeCss, runtimeLicense, nativeRuntime, presentation}) {
  const display = normalizeExportPresentation(presentation, {title: payload.title,
    views: [{id: 'current', title: 'Exported view', camera: payload.view}], viewId: 'current'});
  if (display.viewId !== null) payload.view = structuredClone(display.views.find(view => view.id === display.viewId).camera);
  const clean = value => String(value ?? '').replace(/<[^>]*>/g, '');
  const artifact = {title: payload.title,
    attribution: [...new Set(selected.map(item => clean(item.recordedMetadata?.curatedAttribution ?? item.attribution)).filter(Boolean))].join(' · '),
    license: [...new Set(selected.map(item => clean(item.recordedMetadata?.license)).filter(Boolean))].join(' · ') || 'Rights not recorded',
    layerSelections: []};
  const script = `${nativeExportFactorySource(nativeRuntime)}\n${exportViewRuntimeSource()}`;
  const policy = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; worker-src blob:; child-src blob:; img-src data: blob: ${[...origins].join(' ')}; connect-src blob: ${[...origins].join(' ')}; base-uri 'none'; form-action 'none'`;
  const inline = text => text.replace(/<\/script/gi, match => match.replace('/', '\\/'));
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="${escapeHtml(policy)}"><title>${escapeHtml(display.title)}</title>
<style>${runtimeCss.replace(/<\/style/gi, '<\\/style')}
html,body{margin:0;font:14px system-ui,sans-serif;color:#182231;background:#fff}body{padding:1rem}.opengeo-native-map-controls label{display:block;margin:.5rem 0}.og-map-panel dl{overflow-wrap:anywhere}.og-map-panel dd{margin:0 0 .6rem 1rem}#license{white-space:pre-wrap;font-size:11px}#status{font-size:12px}@media(prefers-color-scheme:dark){body{background:#202020;color:#eee}}</style></head>
<body><main id="export-root"></main><p id="status" role="status">Opening map…</p><details><summary>Viewer license</summary><pre id="license">${escapeHtml(runtimeLicense)}</pre></details>
<script>${inline(runtimeJs)}</script>
<script>const publication=${json(payload)};
const status=document.getElementById('status');
const artifact=${json(artifact)};
const presentation=${json(display)};
${inline(script)}
try {
 const options=exportFragmentOptions(globalThis.location.hash);
 const checked=normalizeExportPresentation(options,presentation);
 const nativeView=createNativeView({maplibre:globalThis.maplibregl,height:checked.height,width:'100%'});
 let view;
 try {view=createExportMapView({nativeView,publication,presentation,options,createMapLayout});}
 catch(error){nativeView.dispose();throw error;}
 document.getElementById('export-root').append(view);
 exportViewerBridge(view);
 view.ready.then(()=>{status.textContent=publication.mode==='offline'?'Offline edition · selected vector data included · labels use local fonts':'Live services · internet required · no archive fallback';},()=>{status.textContent='A map resource could not load. No alternate data source was substituted.';});
 view.addEventListener('maperror',()=>{status.textContent='A map resource could not load. No alternate data source was substituted.';});
} catch(error){status.textContent='Map viewer unavailable: '+error.message;}
</script></body></html>`;
  return {html, payload, presentation: display};
}

// Opaque child endpoint. A port is accepted only from this frame's actual parent.
function viewerBridge(map, publication) {
  let port = null, loaded = false, failed = false;
  const layers = new Map(publication.controls.map(control =>
    [control.logicalId ?? control.ids[0], control.ids]));
  const send = value => port?.postMessage(value);
  const ready = () => send({type: "ready", layers: publication.controls.map(control =>
    ({id: control.logicalId ?? control.ids[0], title: control.title}))});
  map.on("load", () => {loaded = true; ready();});
  map.on("error", () => {if (!loaded) {failed = true; send({type: "error"});}});
  globalThis.addEventListener("message", event => {
    if (event.source !== globalThis.parent || event.data?.type !== "opengeo.viewer.connect.1"
      || event.ports?.length !== 1 || port) return;
    port = event.ports[0];
    port.onmessage = ({data}) => {
      if (!data || typeof data !== "object") return;
      if (data.type === "resize") {map.resize(); return;}
      if (data.type !== "update" || !Number.isSafeInteger(data.id) || !loaded) return;
      try {
        const options = data.options;
        if (!options || Object.keys(options).some(key => !["camera", "layers"].includes(key)))
          throw Error("Unsupported option");
        const changes = options.layers ?? [];
        if (!Array.isArray(changes) || changes.length > layers.size) throw Error("Invalid Layers");
        for (const change of changes) {
          if (!change || !layers.has(change.id) || Object.keys(change).some(key =>
            !["id", "visible", "filter"].includes(key))
            || (change.visible !== undefined && typeof change.visible !== "boolean")
            || (change.filter !== undefined && change.filter !== null
              && !Array.isArray(change.filter))) throw Error("Invalid Layer");
        }
        const camera = options.camera;
        if (camera !== undefined) {
          if (!camera || Object.keys(camera).some(key =>
            !["center", "zoom", "pitch", "bearing"].includes(key))
            || (camera.center !== undefined && (!Array.isArray(camera.center)
              || camera.center.length !== 2 || !camera.center.every(Number.isFinite)))
            || ["zoom", "pitch", "bearing"].some(key =>
              camera[key] !== undefined && !Number.isFinite(camera[key])))
            throw Error("Invalid camera");
          map.jumpTo(camera);
        }
        for (const change of changes) for (const id of layers.get(change.id)) {
          if (change.visible !== undefined)
            map.setLayoutProperty(id, "visibility", change.visible ? "visible" : "none");
          if (change.filter !== undefined) map.setFilter(id, change.filter);
        }
        const inputs = document.querySelectorAll('#layers input[type="checkbox"]');
        publication.controls.forEach((control, index) => {
          if (!inputs[index]) return;
          const visible = control.ids.filter(id => map.getLayoutProperty(id, "visibility") !== "none");
          inputs[index].checked = visible.length === control.ids.length;
          inputs[index].indeterminate = visible.length > 0 && !inputs[index].checked;
        });
        send({type: "updated", id: data.id});
      } catch {send({type: "rejected", id: data.id});}
    };
    if (failed) send({type: "error"}); else if (loaded) ready();
  });
}
