import {publicSourceCatalog} from "./publicSourceCatalog.js";

// Source families discussed in the public Data library. These references do not
// copy data, create Projects, or grant access to private editions. PAD-US, WDPA,
// KBA and World Heritage designations are deliberately outside this inventory.
const references = [
  ["copernicus-dem", "Copernicus DEM", "Surface elevation; retain the source's vertical reference and licence.", "https://registry.opendata.aws/copernicus-dem/"],
  ["era5-land", "ERA5-Land", "Climate reanalysis, not local station observations. Choose variables, dates and an area at the provider.", "https://cds.climate.copernicus.eu/datasets/reanalysis-era5-land"],
  ["worldcover", "ESA WorldCover", "2021 v200 land-cover classes. Select native tiles for your study area; browser access depends on the distribution.", "https://esa-worldcover.org/en/data-access"],
  ["icimod-bhutan", "ICIMOD land cover of Bhutan, 1990–2010", "Select a dated classification and retain its class dictionary and distribution terms.", "https://rds.icimod.org/"],
  ["icimod-nepal", "ICIMOD land cover of Nepal, 2000–2019", "Annual classifications; available years and class compatibility govern comparisons.", "https://rds.icimod.org/"],
  ["infrastructure", "Infrastructure", "Choose a dated roads, power or facilities inventory. Missing records do not establish absence.", "https://www.openstreetmap.org/copyright"],
  ["intact-forest-landscapes", "Intact Forest Landscapes", "Dated landscape-integrity polygons; this ecological classification does not establish legal protection.", "https://intactforests.org/data.ifl.html"],
  ["massgis", "MassGIS", "Select a Massachusetts dataset or use the curated MassEnviroScreen example.", "https://www.mass.gov/orgs/massgis-bureau-of-geographic-information"],
  ["noaa-coastal-imagery", "NOAA coastal imagery", "Dated coastal imagery; inspect the acquisition, coverage and distribution before choosing an image.", "https://coast.noaa.gov/dataviewer/"],
  ["worldpop", "WorldPop", "Modelled population grids. Select geography, reference year and population definition.", "https://www.worldpop.org/" ]
];

const DC_VIEW = {center: [-77.035, 38.905], zoom: 12, pitch: 0, bearing: 0};
const ndfd = (id, title, layer) => ({id, title, description: "Updated NOAA/NWS gridded forecast. Regional model guidance does not resolve street-level airflow or urban heat. The provider selects the default forecast time; consult its time legend.",
  sourceUrl: "https://digital.weather.gov/ndfd/wms", region: "Washington, DC and surrounding region", protocol: "WMS",
  attribution: "NOAA / National Weather Service — National Digital Forecast Database",
  termsUrl: "https://www.weather.gov/disclaimer",
  preview: {initialView: DC_VIEW, wms: {endpoint: "https://digital.weather.gov/ndfd/wms", configuration: {
    version: "1.3.0", layers: [layer], styles: [""], crs: "EPSG:3857", transparent: true,
    imageFormat: "image/png", tileSize: 256, minZoom: 0, maxZoom: 16}}}});

export const citySourceExamples = [
  ndfd("dc-temperature", "DC · forecast air temperature", "ndfd.conus.t"),
  ndfd("dc-wind", "DC · forecast wind direction and speed", "ndfd.conus.windspd.windbarbs.metric"),
  {id: "dc-heat-2018", title: "DC · afternoon urban heat, 2018", protocol: "XYZ", region: "Washington, DC",
    description: "Historical afternoon heat assessment, 28 August 2018 at 3 pm. This is a dated heat pattern, not today's temperature.",
    sourceUrl: "https://tiles.arcgis.com/tiles/neT9SoYxizqTHZPH/arcgis/rest/services/COS_OSF_DC_UHI_2018_3pm/MapServer/tile/{z}/{y}/{x}",
    attribution: "DC Urban Heat Island Assessment (2018) / COS / OSF; hosted by DC GIS",
    termsUrl: "https://osf.io/eb4tw/", preview: {initialView: DC_VIEW, xyz: {
      endpoint: "https://tiles.arcgis.com/tiles/neT9SoYxizqTHZPH/arcgis/rest/services/COS_OSF_DC_UHI_2018_3pm/MapServer/tile/{z}/{y}/{x}",
      configuration: {scheme: "xyz", tileSize: 256, minZoom: 12, maxZoom: 18}}}},
  {id: "copernicus-bhutan", title: "Copernicus DEM · central Bhutan", protocol: "COG", region: "27–28°N, 90–91°E",
    description: "Referenced GLO-30 surface elevation tile. The initial display uses a small central Bhutan window.",
    sourceUrl: "https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/Copernicus_DSM_COG_10_N27_00_E090_00_DEM/Copernicus_DSM_COG_10_N27_00_E090_00_DEM.tif",
    attribution: "Copernicus DEM / DLR / Airbus / European Union / ESA",
    termsUrl: "https://registry.opendata.aws/copernicus-dem/", preview: {cog: {
      sourceUrl: "https://copernicus-dem-30m.s3.eu-central-1.amazonaws.com/Copernicus_DSM_COG_10_N27_00_E090_00_DEM/Copernicus_DSM_COG_10_N27_00_E090_00_DEM.tif",
      configuration: {bands: [1], bounds: [90, 27, 91, 28]}}}}
];

export function defaultDatasetOfferings(publicSources = []) {
  const layers = publicSourceCatalog([...publicSources, ...citySourceExamples.filter(entry => !entry.id.startsWith("dc-temperature") && !entry.id.startsWith("dc-wind"))]);
  const weather = citySourceExamples.filter(entry => ["dc-temperature", "dc-wind"].includes(entry.id)).map(example => ({
    id: `default-${example.id}`, title: example.title, description: `${example.description} Open the provider map for current forecasts. Studio's direct weather display remains unavailable.`,
    source: {sourceUrl: "https://digital.weather.gov/", termsUrl: "https://digital.weather.gov/", attribution: example.attribution},
    requiresSelection: true
  }));
  const represented = new Set(["copernicus-dem", "era5-land", "worldcover", "icimod-nepal", "icimod-bhutan", "infrastructure", "worldpop"]);
  const sourceReferences = references.filter(([id]) => !represented.has(id)).map(([id, title, description, sourceUrl]) => ({
    id: `default-${id}`, title, description,
    source: {sourceUrl, url: sourceUrl, termsUrl: sourceUrl},
    guideUrl: `https://opengeo.tools/datasets/${id}/`, requiresSelection: true
  }));
  return [...layers, ...sourceReferences, ...weather].map(entry => ({...entry, defaultOffering: true}));
}

export function dcDemoPresentation(community, entries) {
  const selected = ["public-source-dc-heat-2018", "public-source-usgs-naip-wms", "public-source-nlcd-2021-wms", "public-source-usgs-3dep-imageserver"];
  const layers = selected.flatMap(id => {
    const entry = entries.find(item => item.id === id);
    if (!entry?.layer) return [];
    return [{...structuredClone(entry.layer), visible: id === selected[0], opacity: id === selected[0] ? .8 : 1,
      metadata: {...structuredClone(entry.layer.metadata), curated: {previewView: structuredClone(DC_VIEW)}}}];
  }).map((layer, order) => ({...layer, order}));
  const sourceFiles = selected.flatMap(id => {
    const entry = entries.find(item => item.id === id);
    return entry ? [{...structuredClone(entry.source), license: "See provider terms"}] : [];
  });
  return {...community, pageId: "washington-dc", draftScopeId: "washington-dc", layers,
    publication: {id: "public-dc-environment", title: "Washington, DC · heat and landscape", sourceFiles},
    source: {license: "Terms differ by Layer", attribution: sourceFiles.map(source => source.attribution).filter(Boolean).join(" · ")},
    officialUrls: {program: "https://osf.io/eb4tw/"},
    workspace: {...community.workspace, workspaceId: "public-dc-environment", title: "Washington, DC · heat and landscape"},
    project: {...community.project, workspaceId: "public-dc-environment", title: "Washington, DC · heat and landscape", layers, activeLayerId: layers[0]?.layerId,
      mapViews: [{...DC_VIEW, id: "dc", title: "Washington, DC"}], bookmarks: []},
    datasets: layers.map(layer => ({datasetId: layer.datasetId, title: layer.title, name: layer.title, geometryType: "Raster", format: layer.sourceType.replace(/-raster$/, ""), classification: "public", schema: {fields: []}})),
    geojsonByLayerId: new Map(), noticeTitle: "Washington, DC · heat and landscape",
    noticeSummary: "Compare the 2018 afternoon heat assessment with false-colour aerial imagery, 2021 land cover and elevation. Toggle Layers to compare their different dates and measurements. Current weather is available through the NOAA provider link; direct forecast rendering remains unavailable."};
}

// The complete catalog remains available to saved Projects even after an
// offering is removed from discovery. Removing a default never removes a Layer.
const KEY = "opengeo.default-dataset-offerings.removed.v1";
export function offeringPreferences({storage, scope = "browser"} = {}) {
  if (storage === undefined) {try {storage = globalThis.localStorage;} catch {storage = null;}}
  const key = `${KEY}:${scope}`;
  const removed = () => {try {
    const raw = storage?.getItem(key);
    if (!raw || raw.length > 32_000) return new Set();
    const value = JSON.parse(raw);
    return new Set(Array.isArray(value) ? value.filter(id => typeof id === "string" && id.length <= 200).slice(0, 100) : []);
  } catch {return new Set();}};
  return {
    includes: entry => !entry.defaultOffering || !removed().has(entry.id),
    setRegistered(id, registered) {
      const next = removed(); registered ? next.delete(id) : next.add(id);
      try {if (!storage) return false;storage.setItem(key, JSON.stringify([...next]));return true;} catch {return false;}
    }
  };
}

export function offeringSourceRegistration(entry) {
  if (!entry.layer) throw new TypeError("Choose a provider distribution before registering this source.");
  const layer = entry.layer;
  return {name: entry.title, description: `${entry.description} Source terms: ${entry.source.termsUrl}`,
    classification: "internal", tags: [], source: {
      ...structuredClone(layer.sourceConfiguration), type: entry.source.format,
      url: layer.sourceUrl, attribution: entry.source.attribution,
      ...(entry.source.format === "geojson" ? {geometryType: layer.geometryType} : {}),
      ...(entry.source.format === "cog" ? {referenceMetadata: structuredClone(layer.metadata)} : {})
    }};
}
