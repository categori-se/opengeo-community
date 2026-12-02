import {zipSync, unzipSync, strToU8, strFromU8} from "fflate";
import {cameraCanonicalJson, cameraSha256, cameraRelativePath} from "./cameraEvidence.js";
import {verifyAnalysisEvidence} from "./analysisEvidence.js";

export const SCIENTIFIC_EVIDENCE_PROFILE = Object.freeze({id: "opengeo.scientific-evidence", version: "1.0.0", stacVersion: "1.1.0"});
const MAX_BYTES = 64 * 1024 * 1024, MAX_FILES = 160;
const REQUIRED = ["catalog.json", "metadata/assets.json", "metadata/evidence.json", "metadata/validation.json", "README.md", "checksums.sha256"];
const MANIFEST_PATHS = {analysis: "metadata/analysis-evidence.json", esia: "metadata/esia-evidence.json", field: "metadata/field-evidence.json"};
const requireValue = (ok, message) => {if (!ok) throw Error(message);};
const json = value => strToU8(cameraCanonicalJson(value));
const safeId = value => typeof value === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(value);
const assetKinds = ["raster", "vector", "table", "image", "audio", "video", "document"];
const representations = ["analytical", "source-original", "display-overview"];
function assetDescription(asset) {
  requireValue(asset && safeId(asset.id) && assetKinds.includes(asset.kind), "Asset identity or scientific kind is invalid.");
  requireValue(cameraRelativePath(asset.path).startsWith("data/"), "An analytical asset path must be below data/.");
  requireValue(Number.isSafeInteger(asset.sizeBytes) && asset.sizeBytes > 0 && /^[a-f0-9]{64}$/.test(asset.sha256), "An analytical asset needs its exact byte count and checksum.");
  requireValue(typeof asset.mediaType === "string" && asset.mediaType.trim() && asset.mediaType.length <= 160, "Record the asset media type.");
  requireValue(representations.includes(asset.representation) && !(asset.representation === "display-overview" && asset.kind === "raster"), "A display overview cannot stand in for a scientific raster. Include the analytical raster as a raster and the overview separately as an image.");
  requireValue(asset.metadata && typeof asset.metadata === "object" && !Array.isArray(asset.metadata), "Analytical metadata must be a JSON object.");
  cameraCanonicalJson(asset);
}
function itemFor(asset) {
  return {type: "Feature", stac_version: "1.1.0", id: asset.id, geometry: null,
    properties: {datetime: asset.metadata.observedAt, "opengeo:metadata": asset.metadata}, links: [{rel: "root", href: "../catalog.json", type: "application/json"}],
    assets: {data: {href: `../${asset.path}`, type: asset.mediaType, roles: ["data"], title: asset.id}}};
}
const observationKnown = asset => typeof asset.metadata.observedAt === "string" && Number.isFinite(Date.parse(asset.metadata.observedAt));
function catalogFor(title, assets) {
  return {type: "Catalog", stac_version: "1.1.0", id: "scientific-evidence", description: title,
    links: [...assets.filter(observationKnown).map(asset => ({rel: "item", href: `catalog/${asset.id}.json`, type: "application/geo+json"})),
      {rel: "describedby", href: "metadata/assets.json", type: "application/json"}]};
}
function validateProfile(profile) {
  requireValue(profile?.id === SCIENTIFIC_EVIDENCE_PROFILE.id && profile.version === "1.0.0" && profile.stacVersion === "1.1.0", "Unsupported scientific export profile.");
  const report = profile.portolan;
  requireValue(report && ["not-evaluated", "externally-reported-pass", "externally-reported-fail"].includes(report.status), "An unverified package cannot assert normative conformance.");
  if (report.status === "not-evaluated") requireValue(report.specificationVersion === null && report.validatorVersion === null && report.rulesSha256 === null, "An unevaluated profile must retain unknown validator pins.");
  else requireValue(report.verified === false && typeof report.specificationVersion === "string" && report.specificationVersion && typeof report.validatorVersion === "string" && report.validatorVersion && /^[a-f0-9]{64}$/.test(report.rulesSha256)
    && Array.isArray(report.errors) && (report.errors.length === 0) === (report.status === "externally-reported-pass"), "External validation must retain its exact pins and truthful reported errors.");
}

function matchesSource(asset, pin) {
  if (asset.sha256 !== pin.sha256 || !asset.source || typeof asset.source !== "object") return false;
  if (pin.archiveBinding) return asset.source.archiveBinding && cameraCanonicalJson(asset.source.archiveBinding) === cameraCanonicalJson(pin.archiveBinding);
  return asset.source.datasetId === pin.datasetId && (asset.source.datasetVersionId ?? asset.source.versionId) === (pin.datasetVersionId ?? pin.versionId);
}

async function verifyEsiaBinding(report, field, assets) {
  const {verifyFieldMediaEsia} = await import("./fieldMediaEvidence.js");
  const checked = await verifyFieldMediaEsia(report, field);
  requireValue(cameraCanonicalJson(checked.sourcePins) === cameraCanonicalJson(checked.items.map(item => ({mediaId: item.id, ...item.pin}))), "ESIA source pins differ from the included media inventory.");
  requireValue(checked.sourcePins.every(pin => assets.some(asset => matchesSource(asset, pin))), "Every ESIA source must bind to exact retained package bytes and source custody.");
  return checked;
}

/** Preserve analytical bytes unchanged. Exporting is never permission to fetch or publish an asset. */
export async function exportScientificEvidencePackage({title, scope, assets, coverage = null, reviews = [], lineage = [], uncertainty = [], validation = null, analysisEvidence = null, esiaEvidence = null, fieldEvidence = null}) {
  requireValue(typeof title === "string" && title.length > 0 && title.length <= 240, "Give the evidence package a title.");
  requireValue(Array.isArray(assets) && assets.length > 0 && assets.length <= 48, "Choose 1–48 retained assets.");
  const files = {}, descriptions = [], ids = new Set(), errors = [];
  let total = 0;
  for (const asset of assets) {
    requireValue(safeId(asset.id) && !ids.has(asset.id), "Asset identities must be unique safe names."); ids.add(asset.id);
    requireValue(["raster", "vector", "table", "image", "audio", "video", "document"].includes(asset.kind), "Unsupported scientific asset kind.");
    const path = cameraRelativePath(asset.path); requireValue(path.startsWith("data/") && !Object.hasOwn(files, path), "Each asset needs a unique path below data/.");
    requireValue(asset.bytes instanceof Blob || asset.bytes instanceof Uint8Array, "Supply retained local bytes; remote links are not offline assets.");
    const size = asset.bytes.size ?? asset.bytes.length; total += size; requireValue(size > 0 && total <= MAX_BYTES, "Scientific evidence exceeds the 64 MiB browser package limit.");
    const bytes = asset.bytes instanceof Blob ? new Uint8Array(await asset.bytes.arrayBuffer()) : asset.bytes;
    const sha256 = await cameraSha256(bytes); requireValue(!asset.sha256 || asset.sha256 === sha256, "An analytical asset checksum differs.");
    requireValue(typeof asset.mediaType === "string" && asset.mediaType.length <= 160, "Record the asset media type.");
    files[path] = bytes;
    requireValue(asset.metadata == null || typeof asset.metadata === "object" && !Array.isArray(asset.metadata) && [Object.prototype, null].includes(Object.getPrototypeOf(asset.metadata)), "Analytical metadata must be a JSON object.");
    const metadata = {crs: null, verticalDatum: null, units: null, gridSemantics: null, nodata: null, observedAt: null, ...structuredClone(asset.metadata ?? {})};
    const description = {id: asset.id, path, kind: asset.kind, mediaType: asset.mediaType, sha256, sizeBytes: bytes.length,
      representation: asset.representation ?? "analytical", source: asset.source ?? null, metadata,
      // These properties remain separate; unknown values are never inferred from access.
      license: asset.license ?? null, accessRights: asset.accessRights ?? null, rights: asset.rights ?? null,
      columnDictionary: asset.columnDictionary ?? null, categoricalLegend: asset.categoricalLegend ?? null};
    assetDescription(description);descriptions.push(description);
    if (observationKnown(description)) {
      const itemPath = `catalog/${asset.id}.json`;
      files[itemPath] = json(itemFor(description));
    } else errors.push({assetId: asset.id, code: "unknown_observation_time", detail: "Retained in the asset dictionary; no STAC Item was invented for an unknown observation time."});
  }
  const retainedManifests = {};
  const retain = async (key, manifest) => {
    const path = MANIFEST_PATHS[key], bytes = json(manifest);files[path] = bytes;
    retainedManifests[key] = {path, sha256: await cameraSha256(bytes)};
  };
  if (analysisEvidence !== null) await retain("analysis", await verifyAnalysisEvidence(analysisEvidence));
  if (fieldEvidence !== null) {const {validateFieldMediaEvidence} = await import("./fieldMediaEvidence.js");await retain("field", validateFieldMediaEvidence(fieldEvidence));}
  if (esiaEvidence !== null) await retain("esia", await verifyEsiaBinding(esiaEvidence, fieldEvidence, descriptions));
  const profile = {...SCIENTIFIC_EVIDENCE_PROFILE, portolan: {status: "not-evaluated", specificationVersion: null, validatorVersion: null, rulesSha256: null}};
  if (validation) {
    requireValue(Object.keys(validation).sort().join() === "errors,rulesSha256,specificationVersion,validatorVersion", "External validation may contain only its pinned versions, rules checksum and reported errors.");
    requireValue(typeof validation.specificationVersion === "string" && typeof validation.validatorVersion === "string" && /^[a-f0-9]{64}$/.test(validation.rulesSha256), "External validation must pin specification, validator and applied rules.");
    requireValue(Array.isArray(validation.errors), "Retain external validator errors.");
    profile.portolan = {...structuredClone(validation), status: validation.errors.length ? "externally-reported-fail" : "externally-reported-pass", verified: false};
  }
  validateProfile(profile);
  files["catalog.json"] = json(catalogFor(title, descriptions));
  files["metadata/assets.json"] = json({profile, title, scope: scope ?? null, assets: descriptions, ...(Object.keys(retainedManifests).length ? {retainedManifests} : {})});
  files["metadata/evidence.json"] = json({coverage, reviews, lineage, uncertainty});
  files["metadata/validation.json"] = json({profile, errors, note: "This is an OpenGeo export profile; STAC or Portolan conformance is not inferred from file generation."});
  files["README.md"] = strToU8(`# ${title}\n\nRetained analytical bytes are in data/. metadata/assets.json records CRS/datum, units, grid semantics, NoData, dictionaries, legends, dates and independently recorded rights where known. Missing values remain unknown. metadata/evidence.json retains coverage, review, lineage and uncertainty. catalog.json uses a static STAC structure; STAC and Portolan conformance have not been validated. Assets with unknown observation times remain in the dictionary. No server or signed URL is required to read the retained files.\n`);
  const hashes = []; for (const [path, bytes] of Object.entries(files)) hashes.push(`${await cameraSha256(bytes)}  ${path}`);
  files["checksums.sha256"] = strToU8(hashes.join("\n") + "\n");
  requireValue(Object.values(files).reduce((sum, bytes) => sum + bytes.length, 0) <= MAX_BYTES, "The evidence package exceeds its byte limit.");
  const zipped = zipSync(files, {level: 0, mtime: new Date(1980, 0, 1)});requireValue(zipped.length <= MAX_BYTES, "The evidence ZIP exceeds its byte limit.");
  return new Blob([zipped], {type: "application/zip"});
}

export async function importScientificEvidencePackage(blob) {
  requireValue(blob instanceof Blob && blob.size <= MAX_BYTES, "Choose a scientific evidence ZIP of at most 64 MiB.");
  let count = 0, expanded = 0;const seen = new Set();
  const files = unzipSync(new Uint8Array(await blob.arrayBuffer()), {filter(file) {
    cameraRelativePath(file.name);requireValue(!seen.has(file.name), "The evidence ZIP contains duplicate entries.");seen.add(file.name);
    requireValue(REQUIRED.includes(file.name) || Object.values(MANIFEST_PATHS).includes(file.name) || file.name.startsWith("data/") || /^catalog\/[a-zA-Z0-9_-]{1,80}\.json$/.test(file.name), "The evidence ZIP contains an unsupported entry.");
    requireValue(file.name.startsWith("data/") || file.originalSize <= 512 * 1024, "An evidence metadata entry exceeds its size limit.");count++; expanded += file.originalSize;
    requireValue(count <= MAX_FILES && expanded <= MAX_BYTES && file.originalSize >= 0, "The evidence ZIP exceeds its expanded limits."); return true;
  }});
  requireValue(REQUIRED.every(path => files[path]), "The scientific evidence profile is incomplete.");
  const lines = strFromU8(files["checksums.sha256"]).trim().split("\n"), checked = new Set();
  for (const line of lines) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line); requireValue(match, "An evidence checksum record is invalid.");
    const path = cameraRelativePath(match[2]); requireValue(path !== "checksums.sha256" && !checked.has(path) && files[path], "An evidence file is duplicated or missing.");
    requireValue(await cameraSha256(files[path]) === match[1], `Evidence file changed: ${path}`); checked.add(path);
  }
  requireValue(Object.keys(files).every(path => path === "checksums.sha256" || checked.has(path)), "The evidence ZIP contains unchecked files.");
  const readJson = path => {const value = JSON.parse(strFromU8(files[path]));cameraCanonicalJson(value);return value;};
  const metadata = readJson("metadata/assets.json"), validation = readJson("metadata/validation.json"), evidence = readJson("metadata/evidence.json");
  validateProfile(metadata.profile);requireValue(Array.isArray(metadata.assets) && metadata.assets.length > 0 && metadata.assets.length <= 48, "Unsupported scientific export profile.");
  requireValue(typeof metadata.title === "string" && metadata.title.length > 0 && metadata.title.length <= 240, "The evidence title is invalid.");
  requireValue(cameraCanonicalJson(metadata.profile) === cameraCanonicalJson(validation.profile), "The evidence validation profiles disagree.");
  const ids = new Set(), paths = new Set(), expected = new Set(REQUIRED);
  for (const asset of metadata.assets) {
    assetDescription(asset);requireValue(!ids.has(asset.id) && !paths.has(asset.path), "Asset dictionary identities and paths must be unique.");ids.add(asset.id);paths.add(asset.path);expected.add(asset.path);
    requireValue(files[asset.path]?.length === asset.sizeBytes && await cameraSha256(files[asset.path]) === asset.sha256, "Asset dictionary differs from the retained bytes.");
    if (observationKnown(asset)) {const path = `catalog/${asset.id}.json`;requireValue(files[path] && cameraCanonicalJson(readJson(path)) === cameraCanonicalJson(itemFor(asset)), "A catalog item differs from its retained analytical asset.");expected.add(path);}
  }
  const manifests = {};
  if (metadata.retainedManifests !== undefined) {
    requireValue(metadata.retainedManifests && typeof metadata.retainedManifests === "object" && !Array.isArray(metadata.retainedManifests) && Object.keys(metadata.retainedManifests).every(key => Object.hasOwn(MANIFEST_PATHS, key)), "Unsupported retained evidence manifest.");
    for (const [key, record] of Object.entries(metadata.retainedManifests)) {
      requireValue(record && Object.keys(record).sort().join() === "path,sha256" && record.path === MANIFEST_PATHS[key] && files[record.path] && await cameraSha256(files[record.path]) === record.sha256, "A retained evidence manifest differs from its declared checksum.");
      manifests[key] = readJson(record.path);expected.add(record.path);
    }
  }
  if (manifests.analysis) manifests.analysis = await verifyAnalysisEvidence(manifests.analysis);
  if (manifests.field) {const {validateFieldMediaEvidence} = await import("./fieldMediaEvidence.js");manifests.field = validateFieldMediaEvidence(manifests.field);}
  if (manifests.esia) manifests.esia = await verifyEsiaBinding(manifests.esia, manifests.field ?? null, metadata.assets);
  requireValue(Object.keys(files).every(path => expected.has(path)), "The evidence ZIP contains undeclared assets.");
  requireValue(cameraCanonicalJson(readJson("catalog.json")) === cameraCanonicalJson(catalogFor(metadata.title, metadata.assets)), "The static catalog differs from its asset dictionary.");
  return {metadata, evidence, files, analysisEvidence: manifests.analysis ?? null, esiaEvidence: manifests.esia ?? null, fieldEvidence: manifests.field ?? null};
}
