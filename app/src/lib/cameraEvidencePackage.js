import {zipSync, unzipSync, strToU8, strFromU8} from "fflate";
import {cameraCanonicalJson, cameraRelativePath, cameraSha256, verifyCameraEvidence} from "./cameraEvidence.js";

export const CAMERA_PACKAGE_LIMITS = Object.freeze({bytes: 64 * 1024 * 1024, mediaBytes: 12 * 1024 * 1024, files: 27});
const KIND = "opengeo-camera-evidence-package";
const PUBLIC_KIND = "opengeo-camera-evidence-public";
const check = (condition, message) => {if (!condition) throw Object.assign(new Error(message), {code: "camera_package_invalid"});};
const exactFields = (value, expected) => value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).sort().join() === [...expected].sort().join();
const safe = path => {cameraRelativePath(path);return path;};
const bytesOf = async value => {
  check(value instanceof Blob || value instanceof Uint8Array, "Supply local image files or bytes; remote URLs are not package media.");
  check((value.size ?? value.byteLength) <= CAMERA_PACKAGE_LIMITS.mediaBytes, "A package image exceeds the 12 MiB limit.");
  return value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value;
};
const entry = (map, id) => map instanceof Map ? map.get(id) : map?.[id];
const extension = mime => ({"image/png": "png", "image/jpeg": "jpg", "image/webp": "webp"})[mime];

/** Only metadata-free PNG derivatives enter public packages. Original JPEG EXIF is never copied. */
function metadataFreePng(bytes) {
  check(bytes.length > 32 && [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte), "Public media must be approved PNG derivatives.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), allowed = new Set(["IHDR", "PLTE", "IDAT", "IEND", "tRNS", "sRGB", "gAMA", "cHRM"]);
  let position = 8, image = false, end = false;
  while (position + 12 <= bytes.length) {
    const size = view.getUint32(position), type = String.fromCharCode(...bytes.subarray(position + 4, position + 8));
    check(allowed.has(type) && position + 12 + size <= bytes.length, "Public PNG contains metadata or an unsupported chunk. Export a fresh PNG from a canvas.");
    check(position !== 8 || type === "IHDR" && size === 13, "The public PNG header is invalid.");
    check(type !== "IHDR" || position === 8, "The public PNG has duplicate headers.");
    if (type === "IHDR") {
      const width = view.getUint32(position + 8), height = view.getUint32(position + 12);
      check(width > 0 && height > 0 && width * height <= 16_000_000, "Public PNG derivatives must contain at most 16 million pixels.");
    }
    if (type === "IDAT") image = true;
    position += 12 + size;
    if (type === "IEND") {check(size === 0, "The public PNG end marker is invalid.");end = true;break;}
  }
  check(image && end && position === bytes.length, "The public PNG is incomplete or contains trailing metadata.");
}

function approvedProvenance(value) {
  if (value === undefined) return undefined;
  check(value && typeof value === "object" && !Array.isArray(value), "Approved provenance must be an object.");
  const result = {};
  for (const key of ["title", "url", "license", "attribution", "notice"]) if (value[key] !== undefined) {
    check(typeof value[key] === "string" && value[key].length <= 2000, "Approved provenance text exceeds its limit.");result[key] = value[key];
  }
  if (result.url) {
    const url = new URL(result.url);
    check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash, "Approved provenance URLs must be public HTTPS links without query credentials or locators.");
  }
  check(Object.keys(value).every(key => Object.hasOwn(result, key)), "Only explicitly approved source title, URL, license, attribution and notice can be public.");
  return result;
}

// SpeciesNet labels are UUID;kingdom;phylum;class;order;family;genus;species;common name.
// Keep only binomial scientific names: camera IDs and arbitrary source/reviewer text are excluded.
function scientificLabels(rawLabels) {
  const labels = [];
  for (const value of rawLabels) {
    if (typeof value !== "string") continue;
    const parts = value.split(";");
    const candidate = parts.length >= 8 ? `${parts[6]?.slice(0, 1).toUpperCase()}${parts[6]?.slice(1)} ${parts[7]}` : value;
    if (/^[A-Z][a-z]{1,40} [a-z]{2,40}(?: [a-z]{2,40})?$/.test(candidate) && !labels.includes(candidate)) labels.push(candidate);
  }
  return labels;
}

async function publicProjection(evidence, options) {
  check(Array.isArray(options.approvedMediaIds) && options.approvedMediaIds.length > 0 && new Set(options.approvedMediaIds).size === options.approvedMediaIds.length, "Public export requires an explicit, nonempty approved media allowlist.");
  const images = [], results = [], files = new Map(), media = [];
  const run = evidence.runs.find(item => item.id === evidence.activeRunId);
  for (const [index, originalId] of options.approvedMediaIds.entries()) {
    const image = evidence.input.images.find(item => item.id === originalId);
    check(image, "An approved image is not in this inventory.");
    const derivative = entry(options.publicMedia, originalId);
    check(derivative && typeof derivative.sha256 === "string", "Supply an approved derivative and its SHA-256 for each public image.");
    const bytes = await bytesOf(derivative.blob);metadataFreePng(bytes);
    check(await cameraSha256(bytes) === derivative.sha256, "A public derivative checksum does not match.");
    check(derivative.sha256 !== image.sha256, "Public media must be separate approved derivatives, not the original files.");
    const id = `image-${index + 1}`, path = `media/${id}.png`;
    images.push({id, path, sha256: derivative.sha256, mimeType: "image/png", sizeBytes: bytes.length});files.set(path, bytes);media.push({imageId: id, path});
    const prediction = run?.predictions.find(item => item.imageId === originalId);
    const review = evidence.reviews.filter(item => item.runId === run?.id && item.imageId === originalId).at(-1);
    const result = {imageId: id};
    if (prediction) result.prediction = {labels: scientificLabels([prediction.raw.prediction]), components: Object.keys(prediction.components).filter(key => ["detectorVersion", "classifierVersion", "ensembleVersion"].includes(key))};
    if (review) result.review = {decision: review.decision, labels: scientificLabels(review.labels ?? [])};
    results.push(result);
  }
  const projection = {kind: PUBLIC_KIND, schemaVersion: 1, input: {images}, results};
  const provenance = approvedProvenance(options.approvedProvenance);if (provenance) projection.input.sourceProvenance = provenance;
  return {evidence: projection, files, media};
}

export async function exportCameraEvidencePackage(value, options = {}) {
  const evidence = await verifyCameraEvidence(value);
  let prepared;
  if (options.public === true) prepared = await publicProjection(evidence, options);
  else {
    const files = new Map(), media = [];
    for (const [index, image] of evidence.input.images.entries()) {
      const bytes = await bytesOf(entry(options.media, image.id));
      check(bytes.length === image.sizeBytes && await cameraSha256(bytes) === image.sha256, `Local image bytes do not match the pinned inventory: ${image.id}`);
      const path = `media/image-${index + 1}.${extension(image.mimeType)}`;
      files.set(path, bytes);media.push({imageId: image.id, path});
    }
    prepared = {evidence, files, media};
  }
  prepared.files.set("evidence.json", strToU8(cameraCanonicalJson(prepared.evidence)));
  const records = [];
  for (const [path, bytes] of prepared.files) records.push({path, sizeBytes: bytes.length, sha256: await cameraSha256(bytes)});
  const manifest = {kind: KIND, schemaVersion: 1, visibility: options.public === true ? "public" : "private", evidencePath: "evidence.json", files: records, media: prepared.media};
  const manifestBytes = strToU8(cameraCanonicalJson(manifest));prepared.files.set("manifest.json", manifestBytes);
  const checksums = [...records, {path: "manifest.json", sha256: await cameraSha256(manifestBytes)}];
  prepared.files.set("checksums.sha256", strToU8(checksums.map(record => `${record.sha256}  ${record.path}\n`).join("")));
  check([...prepared.files.values()].reduce((sum, bytes) => sum + bytes.length, 0) <= CAMERA_PACKAGE_LIMITS.bytes, "The evidence package exceeds 64 MiB.");
  const zipped = zipSync(Object.fromEntries([...prepared.files].map(([path, bytes]) => [path, [bytes, {level: 0, mtime: new Date(1980, 0, 1)}]])));
  check(zipped.length <= CAMERA_PACKAGE_LIMITS.bytes, "The evidence ZIP exceeds 64 MiB.");
  return new Blob([zipped], {type: "application/zip"});
}

function validatePublicProjection(evidence) {
  check(evidence?.kind === PUBLIC_KIND && evidence.schemaVersion === 1 && Object.keys(evidence).sort().join() === "input,kind,results,schemaVersion", "The public evidence projection is invalid.");
  check(Object.keys(evidence.input).every(key => ["images", "sourceProvenance"].includes(key)), "The public projection contains private input fields.");
  const images = evidence.input.images;
  check(Array.isArray(images) && images.length > 0 && images.length <= 24 && Array.isArray(evidence.results) && evidence.results.length === images.length, "Public evidence image coverage is invalid.");
  images.forEach((image, index) => {
    check(Object.keys(image).sort().join() === "id,mimeType,path,sha256,sizeBytes" && image.id === `image-${index + 1}` && image.path === `media/${image.id}.png` && image.mimeType === "image/png", "A public image includes unsupported fields or private identifiers.");
    check(/^[a-f0-9]{64}$/.test(image.sha256) && Number.isSafeInteger(image.sizeBytes) && image.sizeBytes > 0, "A public image pin is invalid.");
    const result = evidence.results[index];
    check(result.imageId === image.id && Object.keys(result).every(key => ["imageId", "prediction", "review"].includes(key)), "A public result includes unsupported fields.");
    if (result.prediction) {
      check(Object.keys(result.prediction).sort().join() === "components,labels" && Array.isArray(result.prediction.components) && result.prediction.components.every(key => ["detectorVersion", "classifierVersion", "ensembleVersion"].includes(key)), "A public prediction includes private metadata.");
      check(Array.isArray(result.prediction.labels) && cameraCanonicalJson(scientificLabels(result.prediction.labels)) === cameraCanonicalJson(result.prediction.labels), "Public labels must be scientific names.");
    }
    if (result.review) {
      check(Object.keys(result.review).sort().join() === "decision,labels" && ["accept", "correct", "reject", "unresolved"].includes(result.review.decision), "A public review includes private metadata.");
      check(Array.isArray(result.review.labels) && cameraCanonicalJson(scientificLabels(result.review.labels)) === cameraCanonicalJson(result.review.labels), "Public review labels must be scientific names.");
    }
  });
  approvedProvenance(evidence.input.sourceProvenance);
  return evidence;
}

export async function importCameraEvidencePackage(blob) {
  check(blob instanceof Blob || blob instanceof Uint8Array, "Select a local evidence ZIP.");
  check((blob.size ?? blob.byteLength) <= CAMERA_PACKAGE_LIMITS.bytes, "The evidence ZIP exceeds 64 MiB.");
  const bytes = blob instanceof Blob ? new Uint8Array(await blob.arrayBuffer()) : blob;
  let files;const seen = new Set();let expanded = 0;
  try {
    files = unzipSync(bytes, {filter: file => {
      safe(file.name);check(!seen.has(file.name) && seen.size < CAMERA_PACKAGE_LIMITS.files, "The ZIP has duplicate or excessive entries.");seen.add(file.name);
      const metadata = ["manifest.json", "evidence.json", "checksums.sha256"].includes(file.name);
      check(metadata || /^media\/image-(?:[1-9]|1[0-9]|2[0-4])\.(?:png|jpg|webp)$/.test(file.name), "The ZIP contains an undeclared entry.");
      check(file.originalSize <= (metadata ? 64 * 1024 : CAMERA_PACKAGE_LIMITS.mediaBytes), "A ZIP entry exceeds its size limit.");
      expanded += file.originalSize;check(expanded <= CAMERA_PACKAGE_LIMITS.bytes, "The expanded evidence ZIP exceeds 64 MiB.");return true;
    }});
  } catch (error) {throw Object.assign(new Error(`Cannot open this evidence ZIP: ${error.message}`), {code: "camera_package_invalid"});}
  check(files["manifest.json"] && files["evidence.json"] && files["checksums.sha256"], "The evidence ZIP is missing its manifest, evidence or checksums.");
  let manifest, evidence;
  try {manifest = JSON.parse(strFromU8(files["manifest.json"]));evidence = JSON.parse(strFromU8(files["evidence.json"]));} catch {throw Error("The evidence package JSON is invalid.");}
  check(manifest.kind === KIND && manifest.schemaVersion === 1 && ["private", "public"].includes(manifest.visibility) && manifest.evidencePath === "evidence.json", "Unsupported evidence package manifest.");
  check(exactFields(manifest, ["kind", "schemaVersion", "visibility", "evidencePath", "files", "media"]), "The evidence package manifest contains unsupported metadata.");
  check(Array.isArray(manifest.files) && manifest.files.length <= 25 && new Set(manifest.files.map(file => file.path)).size === manifest.files.length && manifest.files.some(file => file.path === "evidence.json"), "The package file inventory is invalid.");
  const expectedChecksums = new Map();
  for (const record of [...manifest.files, {path: "manifest.json", sizeBytes: files["manifest.json"].length, sha256: await cameraSha256(files["manifest.json"])}]) {
    check(exactFields(record, ["path", "sizeBytes", "sha256"]), "A package file record contains unsupported metadata.");
    safe(record.path);check(record.path !== "checksums.sha256" && files[record.path] && files[record.path].length === record.sizeBytes && await cameraSha256(files[record.path]) === record.sha256, "An evidence package checksum or file size does not match.");expectedChecksums.set(record.path, record.sha256);
  }
  check(Object.keys(files).length === expectedChecksums.size + 1, "The ZIP contains undeclared files.");
  const checksumLines = strFromU8(files["checksums.sha256"]).trim().split("\n");
  check(checksumLines.length === expectedChecksums.size, "The checksum manifest is incomplete.");
  const listed = new Set();
  for (const line of checksumLines) {
    const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
    check(match && !listed.has(match[2]) && expectedChecksums.get(match[2]) === match[1], "The checksum manifest does not match package content.");listed.add(match[2]);
  }
  evidence = manifest.visibility === "public" ? validatePublicProjection(evidence) : await verifyCameraEvidence(evidence);
  const images = evidence.input.images, media = new Map();
  check(Array.isArray(manifest.media) && manifest.media.length === images.length && new Set(manifest.media.map(item => item.imageId)).size === images.length && new Set(manifest.media.map(item => item.path)).size === images.length, "The package media mapping is incomplete or duplicated.");
  for (const image of images) {
    const mapped = manifest.media.find(item => item.imageId === image.id), content = files[mapped?.path];
    check(exactFields(mapped, ["imageId", "path"]) && manifest.files.some(record => record.path === mapped.path) && content && content.length === image.sizeBytes && await cameraSha256(content) === image.sha256, "Packaged media does not match its exact image identity.");
    if (manifest.visibility === "public") check(mapped.path === image.path, "Public media paths must match their anonymized image identities.");
    if (manifest.visibility === "public") metadataFreePng(content);
    media.set(image.id, new Blob([content], {type: image.mimeType}));
  }
  check(manifest.files.length === images.length + 1, "The evidence ZIP includes files outside its declared media inventory.");
  return {evidence, media, manifest};
}
