import {initialCogView} from "../lib/cogInitialView.js";
import {registerArchiveProtocols, workbenchRenderer} from "../lib/maplibreAdapter.js";
import {archivePaintLayers} from "../lib/reviewedArchivePresentation.js";
import {OverviewControl} from "./OverviewControl.js";
import {mapServerTileUrl} from "../lib/mapServer.js";
import {imageServerTileUrl} from "../lib/imageServer.js";
import maplibregl from "../lib/mapRenderer.js";
import {geojsonBounds, geometryPaint} from "../lib/mapLayers.js";
import {graduatedColorExpression} from "../lib/thematicStyle.js";
import {installCogMapLayer} from "../lib/cogMapLayer.js";
import {CogIdentifyResult} from "./CogIdentifyResult.js";
import {RasterViewshed} from "./RasterViewshed.js";
import {wmsTileUrl} from "../lib/wmsSource.js";
import {referencedStylePaint} from "../lib/layerStyleReference.js";

export function MapView({geojson, geometryType, height, graduated, imageServer, cog, xyz, wms, reviewedTiles, initialView} = {}) {
  if (!reviewedTiles && !imageServer && !cog && !xyz && !wms && !geojson?.features?.length) return emptyMap();
  const tiled = wms ? {endpoint: wmsTileUrl(wms.endpoint, wms.configuration),
    configuration: {...wms.configuration, minZoom: 0, maxZoom: 22, scheme: "xyz"}} : xyz;
  const chooseArea = wms ? "Choose an area to load WMS imagery." : "Choose an area to load provider tiles.";
  const start = initialView && Array.isArray(initialView.center) && initialView.center.length === 2
    && initialView.center.every(Number.isFinite) && Math.abs(initialView.center[0]) <= 180
    && Math.abs(initialView.center[1]) < 85 && Number.isFinite(initialView.zoom)
    && initialView.zoom >= 0 && initialView.zoom <= 18 ? initialView : null;

  const container = document.createElement("div");
  container.className = "map-frame";
  if (height) container.style.height = height;

  const status = document.createElement("p");
  status.setAttribute("role", "status");
  status.className = "map-preview-status";
  status.textContent = "Loading layer…";
  let basemapNote = "";
  const setStatus = message => {status.textContent = basemapNote + message;};
  container.append(status);
  let overview = null;
  let renderer = null, disposed = false, observer = null, styleGeneration = 0, styleAttempt = null;
  let paintLayerIds = [], ownedImageIds = new Set(), resolveReady, rejectReady;
  const ready = new Promise((resolve, reject) => {resolveReady = resolve; rejectReady = reject;});
  // Most previews never select a Style; disposal still settles pending callers.
  ready.catch(() => {});
  const staleStyle = () => new DOMException("Style application is no longer current", "AbortError");
  container.applyLayerStyle = async (resolved, layer, {isCurrent = () => true} = {}) => {
    if (imageServer || cog || xyz || wms || reviewedTiles) throw Error("Reusable Styles require a vector Layer");
    const generation = ++styleGeneration;
    const check = () => {if (disposed || generation !== styleGeneration || !isCurrent()) throw staleStyle();};
    check();
    const map = await ready;
    check();
    if (!map.getSource("preview")) throw Error("The Layer source is unavailable");
    const parts = referencedStylePaint(resolved, {...layer, layerId: "preview", opacity: layer.opacity ?? 1})
      .map((part, index) => ({...part, id: `preview-style-${generation}-${index}`, source: "preview"}));
    if (!parts.length) throw Error("The Style has no rendering passes");
    const candidateIds = [], newImageIds = [], nextImageIds = new Set((resolved.images ?? []).map(image => image.id));
    const attempt = {error: null}; styleAttempt = attempt;
    try {
      for (const image of resolved.images ?? []) {
        check();
        if (!map.hasImage(image.id)) {
          newImageIds.push(image.id);
          map.addImage(image.id, image.pixels, {pixelRatio: image.pixelRatio});
          if (attempt.error || !map.hasImage(image.id)) throw attempt.error ?? Error("The Style image could not be installed");
        }
      }
      for (const part of parts) {
        check(); candidateIds.push(part.id); map.addLayer(part);
        if (attempt.error || !map.getLayer(part.id)) throw attempt.error ?? Error("The Style pass could not be installed");
      }
      check();
    } catch (error) {
      if (!disposed) {
        for (const id of candidateIds.reverse()) if (map.getLayer(id)) map.removeLayer(id);
        for (const id of newImageIds) if (map.hasImage(id)) map.removeImage(id);
      }
      throw error;
    } finally {if (styleAttempt === attempt) styleAttempt = null;}
    for (const id of paintLayerIds) if (map.getLayer(id)) map.removeLayer(id);
    for (const id of ownedImageIds) if (!nextImageIds.has(id) && map.hasImage(id)) map.removeImage(id);
    ownedImageIds = new Set([...ownedImageIds, ...newImageIds].filter(id => nextImageIds.has(id)));
    paintLayerIds = candidateIds;
    return true;
  };
  container.dispose = () => {
    if (disposed) return;
    disposed = true; styleGeneration++; clearTimeout(initialization); observer?.disconnect();
    rejectReady(staleStyle());
    delete container.__opengeoMap; delete container.__resize; delete container.__view;
    delete container.__reviewedArchiveStats; reviewedTiles?.dispose();
    container.__cogSession?.dispose(); delete container.__cogSession;
    overview?.dispose(); overview = null;
    renderer?.remove(); renderer = null;
  };
  // Allow an asynchronously constructed preview panel to attach before WebGL
  // initialization; a microtask can run before its caller inserts the panel.
  const initialization = setTimeout(() => {
    if (disposed) return;
    if (!container.isConnected) {container.dispose(); return;}
    let map;
    try {map = new maplibregl.Map({
      container,
      transformRequest: url => ({url, credentials: "omit"}),
      style: "https://tiles.openfreemap.org/styles/positron",
      center: start?.center ?? [0, 0],
      zoom: start?.zoom ?? 1
    });} catch (error) {rejectReady(error); container.dispose(); return;}
    renderer = map;
    container.__opengeoMap = map;
    container.__resize = () => map.resize();
    container.__view = () => ({center: map.getCenter().toArray(), zoom: map.getZoom(), pitch: map.getPitch(), bearing: map.getBearing()});
    map.addControl(new maplibregl.NavigationControl({showCompass: false}), "top-left");
    map.addControl(new maplibregl.ScaleControl());
    overview = OverviewControl(() => disposed ? null : renderer, {
      getGeography: () => geojson ? [geojson] : [],
      createMap: options => new maplibregl.Map({...options, transformRequest: url => ({url, credentials: "omit"})}),
      disposeMap: map => map.remove()
    });
    overview.element.classList.add("gis-preview-overview");
    container.append(overview.element);
    let previewStarted = false, blankBasemap = false;
    const blank = document.createElement("button");
    blank.type = "button"; blank.className = "platform-button secondary";
    blank.textContent = "Use blank basemap";
    Object.assign(blank.style, {position: "absolute", bottom: "4.5rem", left: ".5rem", zIndex: "3"});
    const useBlankBasemap = unavailable => {
      if (disposed || previewStarted || blankBasemap) return;
      blankBasemap = true; blank.remove();
      basemapNote = unavailable ? "Basemap unavailable. Showing a blank background. " : "Blank basemap selected. ";
      setStatus("Loading layer…");
      map.setStyle({version: 8, sources: {}, layers: [{id: "preview-background", type: "background", paint: {"background-color": "#f3f4f6"}}]}, {diff: false});
    };
    blank.addEventListener("click", () => useBlankBasemap(false));
    container.append(blank);
    let tiledActive = false, areaButton;
    const activateTiled = () => {
      if (map.getSource("preview")) return;
      const c = tiled.configuration;
      map.addSource("preview", {type: "raster", tiles: [tiled.endpoint], tileSize: c.tileSize, scheme: c.scheme,
        minzoom: c.minZoom, maxzoom: c.maxZoom, attribution: c.attribution});
      map.addLayer({id: "preview-image", type: "raster", source: "preview"});
    };
    if (tiled) {
      const form = document.createElement("form"); form.className = "map-preview-area";
      const controls = [
        ["Longitude", -180, 180, start?.center[0] ?? 0], ["Latitude", -85, 85, start?.center[1] ?? 0],
        ["Zoom", tiled.configuration.minZoom, tiled.configuration.maxZoom, start?.zoom ?? Math.max(1, tiled.configuration.minZoom)]
      ].map(([name, min, max, value]) => {
        const label = document.createElement("label"); label.textContent = name;
        const input = document.createElement("input"); input.type = "number"; input.min = min; input.max = max; input.step = "any"; input.value = value; input.required = true; input.setAttribute("aria-label", name);
        label.append(input); form.append(label); return input;
      });
      const go = document.createElement("button"); go.type = "submit"; go.textContent = "View area"; go.disabled = true; areaButton = go; form.append(go);
      form.addEventListener("submit", event => {
        event.preventDefault(); if (!form.reportValidity()) return;
        const values = controls.map(input => Number(input.value)); if (!values.every(Number.isFinite)) return;
        failed = false; tiledActive = true;
        map.jumpTo({center: values.slice(0, 2), zoom: values[2]}); activateTiled();
      });
      container.append(form);
    }
    let failed = false;
    map.on("error", event => {
      if (disposed) return;
      if (styleAttempt) {styleAttempt.error = event?.error ?? Error("The Style could not be rendered"); return;}
      if (!previewStarted && !blankBasemap) {useBlankBasemap(true); return;}
      failed = true; setStatus("Some layer imagery could not load. Pan or zoom to try another area, or reopen the preview.");
    });
    // The bounded COG reader owns its loading/ready/error state. Canvas source
    // uploads can emit dataloading after it has reported readiness and warnings.
    map.on("dataloading", () => {if (!disposed && !failed && !cog) setStatus("Loading visible layer area…");});
    map.on("idle", () => {if (!disposed && !failed && !cog) setStatus(tiled && !tiledActive ? chooseArea : "Layer view ready. Pan and zoom to explore.");});

    map.on("load", () => {
      if (disposed || previewStarted) return;
      previewStarted = true; blank.remove();
      if (tiled) {
        areaButton.disabled = false;
        if (start) {tiledActive = true; activateTiled(); setStatus("Loading selected example area…");}
        else setStatus(chooseArea);
        return;
      }
      if (cog) {
        const initial = initialCogView(cog), bounds = initial.bounds;
        map.fitBounds([[bounds[0], bounds[1]], [bounds[2], bounds[3]]], {padding: 24, maxZoom: 18, duration: 0});
        let inspectedPoint = null, viewshed, observerPick = null;
        const session = installCogMapLayer(map, {sourceId: "preview", layerId: "preview-cog", source: cog,
          onStatus: setStatus, onReady: () => {failed = false;renderSample();viewshed?.updateSource();}});
        const refresh = document.createElement("button"); refresh.type = "button"; refresh.textContent = "Refresh raster window";
        refresh.className = "map-preview-raster-refresh";
        refresh.style.position = "static";
        const cancel = document.createElement("button"); cancel.type = "button"; cancel.textContent = "Cancel raster read"; cancel.disabled = true;
        let appliedDisplay = initial.display, apply;
        const read = async (currentView, display = appliedDisplay) => {
          refresh.disabled = true; cancel.disabled = false; if (apply) apply.disabled = true;
          try {
            const result = await session.refresh(currentView ? map.getBounds().toArray().flat() : bounds, display);
            if (result) appliedDisplay = display;
          }
          catch {failed = true;}
          finally {refresh.disabled = false; cancel.disabled = true; if (apply) apply.disabled = false;}
        };
        refresh.addEventListener("click", () => void read(true));
        cancel.addEventListener("click", () => {session.cancel(); setStatus("Raster read cancelled. The previous view and Layer reference are preserved.");});
        const controls = document.createElement("div"); controls.className = "map-preview-raster-controls";
        controls.append(refresh, cancel); container.append(controls);
        const initialNote = document.createElement("details"); initialNote.className = "map-preview-initial-window";
        const initialSummary = document.createElement("summary"); initialSummary.textContent = "Initial view and legend";
        const initialDescription = document.createElement("p"); initialDescription.textContent = initial.note;
        initialNote.append(initialSummary, initialDescription); controls.append(initialNote);
        const inspected = document.createElement("section");inspected.setAttribute("aria-label", "Raster values");
        inspected.setAttribute("aria-live", "polite");controls.append(inspected);
        function renderSample() {if (inspectedPoint) inspected.replaceChildren(CogIdentifyResult(session.identify(inspectedPoint.lng, inspectedPoint.lat)));}
        map.on("click", event => {inspectedPoint = event.lngLat.wrap?.() ?? event.lngLat;renderSample();
          if(observerPick){const callback=observerPick;observerPick=null;callback([inspectedPoint.lng,inspectedPoint.lat]);}});
        if (cog.configuration.bands.length === 1) {
          const form = document.createElement("form"), fields = document.createElement("fieldset");
          form.className = "map-preview-raster-display";
          const legend = document.createElement("legend"); legend.textContent = "One-band raster display"; fields.append(legend);
          const inputs = ["Display minimum", "Display maximum", "Transparent value (optional)"].map((name, index) => {
            const label = document.createElement("label"); label.textContent = name;
            const input = document.createElement("input"); input.type = "number"; input.step = "any";
            input.required = index < 2; input.setAttribute("aria-label", name); label.append(input); fields.append(label); return input;
          });
          const note = document.createElement("p");
          if (initial.display.displayRange) {
            inputs[0].value = initial.display.displayRange.minimum;
            inputs[1].value = initial.display.displayRange.maximum;
            if (initial.display.noDataValue !== null) inputs[2].value = initial.display.noDataValue;
          }
          note.textContent = "Choose a minimum below the maximum for a grayscale view. Values outside the range use black or white; missing values stay transparent. These choices apply only to this temporary map.";
          fields.append(note);
          apply = document.createElement("button"); apply.type = "submit"; apply.textContent = "Apply display range"; fields.append(apply); form.append(fields);
          form.addEventListener("submit", event => {
            event.preventDefault(); if (!form.reportValidity()) return;
            const [minimum, maximum] = inputs.slice(0, 2).map(input => input.valueAsNumber);
            const noDataValue = inputs[2].value === "" ? null : inputs[2].valueAsNumber;
            if (!Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum >= maximum
              || !Number.isFinite(maximum - minimum) || noDataValue !== null && !Number.isFinite(noDataValue)) {
              setStatus("Choose a finite minimum below the maximum and a finite transparent value, or leave the transparent value empty.");
              return;
            }
            void read(true, {displayRange: {minimum, maximum}, noDataValue});
          });
          controls.append(form);
        }
        viewshed=RasterViewshed({getGrid:()=>session.grid,initialObserver:()=>map.getCenter().toArray(),
          pickObserver:callback=>{observerPick=callback;return true;},clearPick:()=>{observerPick=null;},
          onDownload:body=>{const url=URL.createObjectURL(new Blob([body],{type:"application/geo+json"}));
            const link=document.createElement("a");link.href=url;link.download="viewshed.geojson";link.click();URL.revokeObjectURL(url);}});
        controls.append(viewshed);map.on("remove",()=>viewshed.dispose());
        container.__cogSession = session; void read(false);
        return;
      }
      if (reviewedTiles) {
        try {
          if (reviewedTiles.kind !== "reviewed-archive-tiles" || reviewedTiles.source.stats().closed
            || !registerArchiveProtocols(workbenchRenderer(map))) throw Error("Reviewed tile session is unavailable.");
          if (reviewedTiles.raster) throw Error("This Catalog preview requires a reviewed vector display.");
          container.__reviewedArchiveStats = () => reviewedTiles.source.stats();
          const ranges = reviewedTiles.layerRanges ?? reviewedTiles.record.tile_layers.map(item => ({
            sourceLayer: item.source_layer, minZoom: reviewedTiles.header.minZoom, maxZoom: reviewedTiles.header.maxZoom}));
          for (const [index, item] of reviewedTiles.record.tile_layers.entries()) {
            const range = ranges.find(range => range.sourceLayer === item.source_layer);
            if (!range) throw Error("The reviewed tile layer range is unavailable.");
            const source = `preview-archive-${index}`;
            map.addSource(source, {type: "vector", url: reviewedTiles.layerRanges
              ? `${reviewedTiles.url}?source_layer=${encodeURIComponent(item.source_layer)}` : reviewedTiles.url,
              attribution: reviewedTiles.record.attribution});
            for (const part of archivePaintLayers(geometryPaint(item.geometry_type), reviewedTiles.overview, item.source_layer)) {
              const id = `${source}-${part.id}`;
              map.addLayer({...part, id, source, "source-layer": item.source_layer,
                minzoom: Math.max(part.minzoom ?? 0, range.minZoom), maxzoom: Math.min(part.maxzoom ?? 24, range.maxZoom + 1)});
              paintLayerIds.push(id);
            }
          }
          const h = reviewedTiles.header;
          map.fitBounds([[h.minLon, h.minLat], [h.maxLon, h.maxLat]], {padding: 40, maxZoom: 14, duration: 0});
          resolveReady(map);
        } catch (error) {
          reviewedTiles.dispose(); setStatus("The reviewed tiled display could not load. No original-data fallback was used."); rejectReady(error);
        }
        return;
      }
      if (imageServer) {
        const configuration = imageServer.configuration ?? {serviceKind: "imageserver", tileSize: 512,
          imageFormat: "png32", interpolation: "RSP_BilinearInterpolation", bandIds: []};
        const tile = (configuration.serviceKind === "mapserver" ? mapServerTileUrl : imageServerTileUrl)(imageServer.endpoint, configuration);
        map.addSource("preview", {type: "raster", tiles: [tile], tileSize: configuration.tileSize, attribution: imageServer.attribution,
          maxzoom: 20});
        map.addLayer({id: "preview-image", type: "raster", source: "preview"});
        const extent = imageServer.metadata.initialExtent ?? imageServer.metadata.extent ?? imageServer.metadata.fullExtent;
        const sr = extent?.spatialReference?.latestWkid ?? extent?.spatialReference?.wkid;
        if (!start && extent && [extent.xmin, extent.ymin, extent.xmax, extent.ymax].every(Number.isFinite)) {
          const point = (x, y) => [3857, 102100, 102113].includes(sr)
            ? [x / 6378137 * 180 / Math.PI, Math.atan(Math.sinh(y / 6378137)) * 180 / Math.PI] : [x, y];
          if ([4326, 3857, 102100, 102113].includes(sr)) map.fitBounds([
            point(extent.xmin, extent.ymin), point(extent.xmax, extent.ymax)
          ], {padding: 24, maxZoom: 16, duration: 0});
        }
        return;
      }
      try {
        map.addSource("preview", {type: "geojson", data: geojson});

        for (const layer of geometryPaint(geometryType)) {
          if (graduated) {
            if (layer.id === "preview-outline") layer.paint = {"line-color": "#ffffff", "line-width": 0.35};
            const property = {fill: "fill-color", circle: "circle-color", line: "line-color"}[layer.type];
            if (property && layer.id !== "preview-outline") {
              layer.paint[property] = graduatedColorExpression(graduated);
              if (layer.type === "fill") layer.paint["fill-opacity"] = 0.8;
            }
          }
          map.addLayer({...layer, source: "preview"});
          paintLayerIds.push(layer.id);
        }

        const bounds = geojsonBounds(geojson);
        if (bounds) map.fitBounds(bounds, {padding: 48, maxZoom: 18, duration: 0});
        resolveReady(map);
      } catch (error) {rejectReady(error);}
    });

    observer = observeDisconnection(container, container.dispose);
  }, 0);

  return container;
}

function observeDisconnection(element, dispose) {
  if (typeof MutationObserver === "undefined" || !element.isConnected) return null;
  const observer = new MutationObserver(() => {
    if (element.isConnected) return;
    observer.disconnect();
    dispose();
  });
  observer.observe(element.ownerDocument.documentElement, {childList: true, subtree: true});
  return observer;
}

function emptyMap() {
  const container = document.createElement("div");
  container.className = "map-empty";
  container.textContent = "No spatial preview is available for this dataset.";
  return container;
}
