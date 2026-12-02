/** Local field evidence contracts. Pins describe custody; they never grant access.
 * No fetch, upload, model execution, geolocation or automatic redaction occurs.
 */
import {zipSync, unzipSync, strToU8, strFromU8} from "fflate";
import {canonicalJson} from "./artifactCanonicalJson.js";
import {cameraRelativePath, cameraSha256, verifyCameraEvidence} from "./cameraEvidence.js";

export const FIELD_MEDIA_PROPERTY = "https://opengeo.tools/ns/fieldMediaEvidence";
export const FIELD_MEDIA_LIMITS = Object.freeze({items: 64, observations: 256, links: 256, metadataBytes: 256 * 1024, fileBytes: 64 * 1024 * 1024, archiveReferenceBytes: 5 * 1024 ** 4, packageBytes: 128 * 1024 * 1024});
const SHA = /^[a-f0-9]{64}$/, UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const enc = new TextEncoder(), kinds = ["photo", "video", "gps_track", "audio", "observation_table"];
const fail = message => {throw Object.assign(new Error(message), {code: "field_media_invalid"});};
const check = (condition, message) => {if (!condition) fail(message);};
const plain = value => value && typeof value === "object" && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value, name, max = 512) => check(typeof value === "string" && value.trim() && value.length <= max, `${name} needs nonempty text of at most ${max} characters.`);
const nullableText = (value, name, max) => {if (value !== null) text(value, name, max);};
const closed = (value, keys) => check(plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), "Field evidence has missing or unsupported fields.");
const optionalClosed = (value, keys, optional) => {check(plain(value) && keys.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...keys, ...optional].includes(key)), "Field evidence has missing or unsupported fields.");};
const unique = (values, name) => check(new Set(values).size === values.length, `${name} must be unique.`);
const iso = value => check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)), "Use an ISO timestamp with a timezone; unknown times stay null.");
const nullableIso = value => {if (value !== null) iso(value);};
const finite = (value, name, min, max) => check(typeof value === "number" && Number.isFinite(value) && value >= min && value <= max, `${name} is outside its finite bounds.`);
const boundedJson = value => {
  let nodes = 0;
  const visit = (item, depth) => {
    check(++nodes <= 32768 && depth <= 16, "Field evidence JSON is too complex.");
    if (item === null || ["boolean", "string"].includes(typeof item)) return;
    if (typeof item === "number") {check(Number.isFinite(item), "JSON numbers must be finite.");return;}
    check(Array.isArray(item) || plain(item), "Field evidence must contain JSON data only.");
    for (const [key, child] of Object.entries(item)) {check(!["__proto__", "constructor", "prototype"].includes(key), "Unsafe JSON key.");visit(child, depth + 1);}
  };
  visit(value, 0);
  const serialized = canonicalJson(value);
  check(enc.encode(serialized).length <= FIELD_MEDIA_LIMITS.metadataBytes, "Field evidence exceeds 256 KiB. Online DatasetKnowledge has a separate smaller limit; nothing was truncated.");
  return serialized;
};
const copy = value => JSON.parse(boundedJson(value));

function position(value) {
  if (value === null) return;
  closed(value, ["coordinates", "accuracyMeters", "method"]);
  check(Array.isArray(value.coordinates) && value.coordinates.length === 2, "A position needs [longitude,latitude].");
  finite(value.coordinates[0], "Longitude", -180, 180);finite(value.coordinates[1], "Latitude", -90, 90);
  if (value.accuracyMeters !== null) finite(value.accuracyMeters, "Position accuracy", 0, 40_000_000);
  text(value.method, "Position method", 240);
}

function locator(value, item) {
  const formats = {whole: ["type"], frame: ["type", "frameIndex"], clip: ["type", "startSeconds", "endSeconds"], track: ["type", "startIndex", "endIndex"], row: ["type", "rowIndex"], region: ["type", "bbox"]};
  check(plain(value) && Object.hasOwn(formats, value.type), "Unknown evidence locator.");closed(value, formats[value.type]);
  const integer = number => Number.isSafeInteger(number) && number >= 0;
  if (value.type === "frame") check(item.kind === "video" && integer(value.frameIndex), "Frame locators need a video and nonnegative frame index.");
  if (value.type === "clip") {check(["video", "audio"].includes(item.kind), "Clip locators need video or audio.");finite(value.startSeconds, "Clip start", 0, 1e9);finite(value.endSeconds, "Clip end", value.startSeconds + Number.EPSILON, 1e9);check(value.endSeconds > value.startSeconds, "Clip end must follow start.");}
  if (value.type === "track") check(item.kind === "gps_track" && integer(value.startIndex) && integer(value.endIndex) && value.endIndex >= value.startIndex, "Track locators need ordered GPS sample indices.");
  if (value.type === "row") check(item.kind === "observation_table" && integer(value.rowIndex), "Row locators need a table and nonnegative row index.");
  if (value.type === "region") {check(["photo", "video"].includes(item.kind) && Array.isArray(value.bbox) && value.bbox.length === 4, "Regions need an image/video and normalized bounding box.");value.bbox.forEach(n => finite(n, "Region coordinate", 0, 1));check(value.bbox[2] > 0 && value.bbox[3] > 0 && value.bbox[0] + value.bbox[2] <= 1 && value.bbox[1] + value.bbox[3] <= 1, "Region exceeds the image.");}
}

function validateItem(item) {
  closed(item, ["id", "kind", "path", "mimeType", "sizeBytes", "pin", "custody", "sourcePins", "capture", "rights", "sensitivity"]);
  text(item.id, "Media ID", 128);check(kinds.includes(item.kind), "Unsupported field media kind.");cameraRelativePath(item.path);
  const mime = {photo: ["image/jpeg", "image/png", "image/webp"], video: ["video/mp4", "video/webm", "video/quicktime"], gps_track: ["application/gpx+xml", "application/geo+json", "application/json", "text/csv"], audio: ["audio/wav", "audio/x-wav", "audio/mpeg", "audio/ogg", "audio/flac", "audio/mp4"], observation_table: ["text/csv", "application/json", "application/vnd.apache.parquet"]};
  check(mime[item.kind].includes(item.mimeType), "Media kind and MIME type disagree.");
  const maximumBytes = item.pin?.archiveBinding ? FIELD_MEDIA_LIMITS.archiveReferenceBytes : FIELD_MEDIA_LIMITS.fileBytes;
  check(Number.isSafeInteger(item.sizeBytes) && item.sizeBytes > 0 && item.sizeBytes <= maximumBytes, "Local field files are bounded to 64 MiB; retained Archive metadata references support up to 5 TiB without reading their bytes.");
  optionalClosed(item.pin, ["version", "sha256", "datasetId", "datasetVersionId"], ["archiveBinding"]);text(item.pin.version, "Exact media version", 1024);check(SHA.test(item.pin.sha256), "Media SHA-256 is required.");
  const local = item.pin.datasetId === null && item.pin.datasetVersionId === null;
  if (item.pin.archiveBinding !== undefined) {
    const binding = item.pin.archiveBinding;closed(binding, ["kind", "projectId", "sessionId", "ordinal", "versionId", "sha256", "sizeBytes"]);
    check(local && binding.kind === "archive" && UUID.test(binding.projectId) && UUID.test(binding.sessionId) && Number.isSafeInteger(binding.ordinal) && binding.ordinal >= 0 && binding.ordinal <= 99999, "Archive bindings need exact authorized session/project/ordinal identities, without fabricated Dataset UUIDs.");
    text(binding.versionId, "Exact archive object version", 1024);check(binding.versionId !== "null" && !/[\x00-\x1f\x7f]/.test(binding.versionId) && item.pin.version === binding.versionId && item.pin.sha256 === binding.sha256 && item.sizeBytes === binding.sizeBytes, "Archive binding must match the exact retained object version, hash and size.");
  } else check(local ? item.pin.version === `sha256:${item.pin.sha256}` : UUID.test(item.pin.datasetId) && UUID.test(item.pin.datasetVersionId), "Use an exact governed Dataset/version UUID pair or a local content-hash version, never invented UUIDs.");
  check(["original", "derived"].includes(item.custody) && Array.isArray(item.sourcePins) && item.sourcePins.length <= 16, "Declare original/derived custody and bounded exact source pins.");
  check(item.custody === "original" ? item.sourcePins.length === 0 : item.sourcePins.length > 0, "Derived media needs exact source pins; originals cannot silently become derivatives.");
  for (const source of item.sourcePins) {closed(source, ["mediaId", "version", "sha256"]);text(source.mediaId, "Source media ID", 128);text(source.version, "Source version", 1024);check(SHA.test(source.sha256), "Source checksum is required.");}
  unique(item.sourcePins.map(source => source.mediaId), "Source media pins");
  const capture = item.capture;closed(capture, ["observedAt", "availableAt", "clockOffsetSeconds", "position", "headingDegrees", "visitId", "siteId", "sequenceFamilyId", "samplingEffort"]);
  nullableIso(capture.observedAt);nullableIso(capture.availableAt);
  if (capture.clockOffsetSeconds !== null) finite(capture.clockOffsetSeconds, "Clock offset", -315576000, 315576000);
  if (capture.headingDegrees !== null) finite(capture.headingDegrees, "Heading", 0, 359.999999999);
  position(capture.position);for (const key of ["visitId", "siteId", "sequenceFamilyId"]) nullableText(capture[key], key, 128);
  if (capture.samplingEffort !== null) {closed(capture.samplingEffort, ["value", "unit", "method"]);finite(capture.samplingEffort.value, "Sampling effort", 0, 1e15);text(capture.samplingEffort.unit, "Effort unit", 80);text(capture.samplingEffort.method, "Effort method", 512);}
  closed(item.rights, ["license", "accessRights", "attribution", "sourceUrl"]);
  for (const [key, value] of Object.entries(item.rights)) nullableText(value, `Rights ${key}`, 2000);
  if (item.rights.sourceUrl !== null) {const url = new URL(item.rights.sourceUrl);check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash, "Source links must not contain credentials or signed/query locators.");}
  closed(item.sensitivity, ["ecological", "cultural", "personal"]);for (const value of Object.values(item.sensitivity)) check(value === null || typeof value === "boolean", "Sensitivity must be explicit true/false or unknown null.");
}

/** Helper defaults preserve unknown knowledge; no location/time/permission inference. */
export function createFieldMediaItem(input) {
  const item = {id: input.id, kind: input.kind, path: input.path, mimeType: input.mimeType, sizeBytes: input.sizeBytes,
    pin: {version: input.version ?? input.archiveBinding?.versionId ?? `sha256:${input.sha256}`, sha256: input.sha256, datasetId: input.datasetId ?? null, datasetVersionId: input.datasetVersionId ?? null, ...(input.archiveBinding ? {archiveBinding: input.archiveBinding} : {})},
    custody: input.custody ?? "original", sourcePins: input.sourcePins ?? [],
    capture: {observedAt: null, availableAt: null, clockOffsetSeconds: null, position: null, headingDegrees: null, visitId: null, siteId: null, sequenceFamilyId: null, samplingEffort: null, ...input.capture},
    rights: {license: null, accessRights: null, attribution: null, sourceUrl: null, ...input.rights}, sensitivity: {ecological: null, cultural: null, personal: null, ...input.sensitivity}};
  boundedJson(item);validateItem(item);return copy(item);
}

export function validateFieldMediaEvidence(value) {
  boundedJson(value);closed(value, ["schemaVersion", "items", "observations", "links"]);check(value.schemaVersion === 1, "Unsupported field evidence schema.");
  for (const [key, max] of [["items", FIELD_MEDIA_LIMITS.items], ["observations", FIELD_MEDIA_LIMITS.observations], ["links", FIELD_MEDIA_LIMITS.links]]) {check(Array.isArray(value[key]) && value[key].length <= max, `${key} exceeds its field evidence limit.`);unique(value[key].map(item => item.id), `${key} IDs`);}
  value.items.forEach(validateItem);unique(value.items.map(item => item.path), "Media paths");
  const items = new Map(value.items.map(item => [item.id, item]));
  for (const item of value.items) for (const source of item.sourcePins) {const parent = items.get(source.mediaId);check(parent && parent !== item && parent.pin.sha256 === source.sha256 && parent.pin.version === source.version, "A derived source pin must match a retained exact source.");}
  const visiting = new Set(), visited = new Set();
  const ancestry = id => {check(!visiting.has(id), "Derived custody contains a cycle.");if (visited.has(id)) return;visiting.add(id);items.get(id).sourcePins.forEach(source => ancestry(source.mediaId));visiting.delete(id);visited.add(id);};
  value.items.forEach(item => ancestry(item.id));
  const observations = new Map();
  for (const event of value.observations) {
    closed(event, ["id", "layer", "mediaId", "locator", "observedAt", "availableAt", "createdAt", "method", "uncertainty", "value", "parentId", "review"]);
    text(event.id, "Observation ID", 128);check(["source", "raw", "proposal", "review"].includes(event.layer) && items.has(event.mediaId), "Observation layer/media reference is invalid.");
    locator(event.locator, items.get(event.mediaId));nullableIso(event.observedAt);nullableIso(event.availableAt);iso(event.createdAt);
    closed(event.method, ["id", "version", "kind", "parameters"]);text(event.method.id, "Method ID", 240);text(event.method.version, "Method version", 240);check(["source", "manual", "model"].includes(event.method.kind) && plain(event.method.parameters), "Declare the observation method and preserve its parameters.");
    if (event.method.parameters.qualification !== undefined) validateFieldMethodQualification(event.method.parameters.qualification);
    closed(event.uncertainty, ["status", "description"]);check(["unknown", "declared"].includes(event.uncertainty.status), "Observation uncertainty is unknown or declared.");text(event.uncertainty.description, "Uncertainty description", 2000);
    const parent = observations.get(event.parentId);
    if (event.parentId !== null) check(parent && parent.mediaId === event.mediaId, "Observation parent must be a prior retained event for the same media.");
    if (["source", "raw"].includes(event.layer)) check(event.parentId === null && event.review === null, "Source/raw observations remain independent of proposals and reviews.");
    if (plain(event.value) && event.value.kind === "capture-context") {
      closed(event.value, ["kind", "context", "priorContextObservationId", "actorId"]);
      check(event.layer === "raw" && event.method.kind === "manual" && UUID.test(event.value.actorId), "Capture context needs an attributed manual raw event.");
      validateItem({...items.get(event.mediaId), capture: event.value.context});
      const prior = observations.get(event.value.priorContextObservationId);
      check(event.value.priorContextObservationId === null || prior && prior.mediaId === event.mediaId && prior.value?.kind === "capture-context", "Context revisions must reference a prior context event for the same media.");
    }
    if (event.layer === "proposal") check(parent && ["source", "raw"].includes(parent.layer) && event.review === null, "Proposals need source/raw evidence and cannot become reviews.");
    if (event.layer === "review") {
      closed(event.review, ["purpose", "decision", "reviewerId", "reason"]);check(UUID.test(event.review.reviewerId), "A review needs its authenticated reviewer UUID.");text(event.review.reason, "Review reason", 2000);
      check(event.method.kind === "manual", "A machine observation cannot pose as a manual review.");
      check(event.review.purpose === "annotation" ? parent && ["source", "raw", "proposal"].includes(parent.layer) && ["accept", "correct", "reject", "unresolved"].includes(event.review.decision) : event.review.purpose === "disclosure" && event.parentId === null && ["approved", "rejected", "unresolved"].includes(event.review.decision), "Review purpose, parent or decision is invalid.");
      if (event.review.purpose === "disclosure") validateDisclosure(event.value);
    } else check(event.review === null, "Only review events may contain a reviewer decision.");
    observations.set(event.id, event);
  }
  for (const link of value.links) {closed(link, ["id", "fromObservationId", "toObservationId", "relation", "reason", "createdAt"]);text(link.id, "Evidence link ID", 128);check(observations.has(link.fromObservationId) && observations.has(link.toObservationId) && link.fromObservationId !== link.toObservationId && ["supports", "contradicts"].includes(link.relation), "Evidence links must connect distinct retained observations with supports/contradicts.");text(link.reason, "Evidence link reason", 2000);iso(link.createdAt);}
  return copy(value);
}

function validateDisclosure(value) {
  closed(value, ["derivativeSha256", "coordinates", "faces", "plates", "rights"]);check(SHA.test(value.derivativeSha256), "Disclosure review must pin exact derivative bytes.");
  closed(value.coordinates, ["decision", "position"]);check(["omit", "generalize", "retain"].includes(value.coordinates.decision), "Coordinate disclosure needs an explicit decision.");position(value.coordinates.position);
  check(value.coordinates.decision === "omit" ? value.coordinates.position === null : value.coordinates.position !== null, "Coordinate disclosure decision and released position disagree.");
  for (const key of ["faces", "plates"]) {closed(value[key], ["decision"]);check(["not-present", "redacted", "withheld", "unreviewed"].includes(value[key].decision), "Face/plate disclosure needs an explicit manual review decision.");}
  closed(value.rights, ["decision"]);check(["approved", "unreviewed", "denied"].includes(value.rights.decision), "Sharing rights need explicit review.");
}

export const createFieldMediaEvidence = ({items, observations = [], links = []}) => validateFieldMediaEvidence({schemaVersion: 1, items, observations, links});
export const fieldEvidenceSnapshotSha256 = value => cameraSha256(boundedJson(validateFieldMediaEvidence(value)));
export function latestFieldCaptureContext(value, mediaId) {const evidence = validateFieldMediaEvidence(value);check(evidence.items.some(item => item.id === mediaId), "Unknown context media item.");return evidence.observations.filter(event => event.mediaId === mediaId && event.value?.kind === "capture-context").at(-1) ?? null;}
/** Qualified is a complete declared descriptor, not runtime or scientific acceptance. */
export function validateFieldMethodQualification(value) {
  boundedJson(value);check(plain(value) && ["qualified", "unknown", "unqualified"].includes(value.status), "Declare method qualification status.");
  if (value.status !== "qualified") return copy(value);
  closed(value, ["status", "code", "components"]);
  const pin = item => {closed(item, ["id", "version", "sha256", "license"]);text(item.id, "Qualified component ID", 240);text(item.version, "Qualified component version", 240);check(SHA.test(item.sha256), "Qualified components require exact SHA-256.");text(item.license, "Separate component licence", 2000);};
  pin(value.code);check(Array.isArray(value.components) && value.components.length === 4, "Qualified methods must declare classifier, detector, taxonomy and weights separately.");
  unique(value.components.map(item => item.role), "Qualified component roles");
  for (const item of value.components) {check(["classifier", "detector", "taxonomy", "weights"].includes(item.role), "Unknown qualified component role.");if (item.notApplicable === true) {closed(item, ["role", "notApplicable", "reason"]);text(item.reason, "Component applicability reason", 1000);} else {closed(item, ["role", "id", "version", "sha256", "license"]);const {role, ...component} = item;pin(component);}}
  return copy(value);
}
/** Local event creation time is real; the authenticated API owns its server stamp. */
export function createFieldObservation(input) {
  return copy({id: input.id ?? crypto.randomUUID(), layer: input.layer ?? "source", mediaId: input.mediaId, locator: input.locator ?? {type: "whole"}, observedAt: input.observedAt ?? null, availableAt: input.availableAt ?? null, createdAt: input.createdAt ?? new Date().toISOString(), method: input.method ?? {id: "field-manual-observation", version: "1", kind: "manual", parameters: {}}, uncertainty: input.uncertainty ?? {status: "unknown", description: "Uncertainty has not been independently assessed."}, value: input.value ?? null, parentId: input.parentId ?? null, review: input.review ?? null});
}
export function appendFieldObservation(value, event) {const result = validateFieldMediaEvidence(value);check(!result.observations.some(item => item.id === event.id), "Observation IDs are immutable; append a new event.");result.observations.push(copy(event));return validateFieldMediaEvidence(result);}
export function appendFieldEvidenceLink(value, link) {const result = validateFieldMediaEvidence(value);check(!result.links.some(item => item.id === link.id), "Evidence links are append-only.");result.links.push(copy(link));return validateFieldMediaEvidence(result);}

/** A reviewed claim is a gate, never proof that computer vision removed identities. */
export function fieldMediaShareReadiness(value, {mediaIds} = {}) {
  const evidence = validateFieldMediaEvidence(value);check(Array.isArray(mediaIds) && mediaIds.length > 0, "Select an explicit sharing allowlist.");unique(mediaIds, "Sharing media IDs");
  const results = mediaIds.map(id => {
    const item = evidence.items.find(item => item.id === id);check(item, "Sharing selection contains unknown media.");const blockers = [];
    if (item.custody !== "derived") blockers.push("Supply a separate shareable derivative; preserve the original privately.");
    if (item.sourcePins.some(source => source.sha256 === item.pin.sha256)) blockers.push("Derivative bytes still match a source original; make a separate reviewed derivative.");
    const review = evidence.observations.filter(event => event.mediaId === id && event.layer === "review" && event.review.purpose === "disclosure").at(-1);
    if (!review || review.review.decision !== "approved" || review.value.derivativeSha256 !== item.pin.sha256) blockers.push("An approved manual disclosure review must match the exact derivative hash.");
    else {
      const decision = review.value;
      if (!item.rights.license || decision.rights.decision !== "approved") blockers.push("Record distribution-specific rights and approve sharing rights.");
      if (["faces", "plates"].some(key => !["not-present", "redacted"].includes(decision[key].decision))) blockers.push("Review faces and plates; withhold or make and review a redacted derivative.");
      const ancestry = new Set();const visit = current => {if (ancestry.has(current)) return;ancestry.add(current);current.sourcePins.forEach(pin => visit(evidence.items.find(parent => parent.id === pin.mediaId)));};visit(item);
      if (decision.coordinates.decision === "retain" && [...ancestry].some(source => Object.values(source.sensitivity).some(flag => flag !== false))) blockers.push("Sensitive or unknown source/derivative coordinate disclosure requires omission or a reviewed generalized position.");
      if (decision.coordinates.decision === "generalize" && !(decision.coordinates.position.accuracyMeters >= 1000)) blockers.push("Generalized public positions must explicitly represent uncertainty of at least 1000 metres.");
    }
    return {mediaId: id, allowed: blockers.length === 0, blockers, automaticRedactionPerformed: false};
  });
  return {allowed: results.every(item => item.allowed), items: results, scope: "Local manual-review gates only; metadata never grants access and no redaction or public upload was performed."};
}

function historicalReason(item, cutoff) {
  if (!cutoff) return null;
  if (item.capture.availableAt === null) return "availability-time-unknown";
  if (Date.parse(item.capture.availableAt) > Date.parse(cutoff)) return "not-available-at-cutoff";
  if (item.capture.observedAt === null) return "observation-time-unknown";
  if (item.capture.clockOffsetSeconds === null) return "clock-offset-unknown";
  if (Date.parse(item.capture.observedAt) + item.capture.clockOffsetSeconds * 1000 > Date.parse(cutoff)) return "observation-after-cutoff";
  return null;
}

/** ESIA evidence provenance only: no policy-compliance, impact or ESAP conclusion. */
export async function exportFieldMediaEsia(value, {scope, questionReferences, actionReferences = [], cutoff = null} = {}) {
  const evidence = validateFieldMediaEvidence(value);text(scope, "Assessment scope", 2000);check(Array.isArray(questionReferences) && questionReferences.length > 0 && questionReferences.length <= 32 && Array.isArray(actionReferences) && actionReferences.length <= 32, "Select assessment-question and action references.");
  [...questionReferences, ...actionReferences].forEach(ref => text(ref, "Assessment reference", 512));if (cutoff !== null) iso(cutoff);
  const excluded = evidence.items.map(item => ({mediaId: item.id, reason: historicalReason(item, cutoff)})).filter(item => item.reason);
  const retained = new Set(evidence.items.filter(item => !excluded.some(row => row.mediaId === item.id)).map(item => item.id));
  let changed = true;while (changed) {changed = false;for (const item of evidence.items) if (retained.has(item.id) && item.sourcePins.some(pin => !retained.has(pin.mediaId))) {retained.delete(item.id);excluded.push({mediaId: item.id, reason: "source-unavailable-at-cutoff"});changed = true;}}
  const eligibleEvents = new Set(), availableObservations = [], excludedObservations = [];
  for (const event of evidence.observations) {
    const reason = !retained.has(event.mediaId) ? "media-excluded-at-cutoff" : cutoff && event.availableAt === null ? "availability-time-unknown" : cutoff && Date.parse(event.availableAt) > Date.parse(cutoff) ? "not-available-at-cutoff" : event.parentId !== null && !eligibleEvents.has(event.parentId) ? "parent-unavailable-at-cutoff" : null;
    if (reason) excludedObservations.push({observationId: event.id, mediaId: event.mediaId, reason});else {eligibleEvents.add(event.id);availableObservations.push(event);}
  }
  const report = {kind: "opengeo-field-media-esia-evidence", schemaVersion: 1, visibility: "private", scope, questionReferences: copy(questionReferences), actionReferences: copy(actionReferences), historicalAvailabilityCutoff: cutoff,
    method: "Exact source/version/hash evidence export with observation/availability times; clock correction is observedAt plus clockOffsetSeconds. No policy-breach, impact, legal or ESAP determination is derived.",
    inputEvidenceSha256: await fieldEvidenceSnapshotSha256(evidence), sourcePins: evidence.items.filter(item => retained.has(item.id)).map(item => ({mediaId: item.id, ...item.pin})), items: evidence.items.filter(item => retained.has(item.id)), observations: availableObservations, links: evidence.links.filter(link => eligibleEvents.has(link.fromObservationId) && eligibleEvents.has(link.toObservationId)), excluded, excludedObservations,
    limits: "Private evidence report; share only separately approved derivative projections. Unknown positioning, availability, clock correction, sampling effort and review remain explicit."};
  return {...report, outputSha256: await cameraSha256(canonicalJson(report))};
}

/** Verify report integrity and, when supplied, the exact complete input snapshot. */
export async function verifyFieldMediaEsia(value, evidence = null) {
  boundedJson(value);check(plain(value) && value.kind === "opengeo-field-media-esia-evidence" && value.schemaVersion === 1 && value.visibility === "private" && SHA.test(value.outputSha256), "Unsupported private ESIA evidence report.");
  const {outputSha256, ...report} = value;check(await cameraSha256(canonicalJson(report)) === outputSha256, "ESIA output checksum differs.");
  check(Array.isArray(report.items) && Array.isArray(report.sourcePins) && Array.isArray(report.observations) && Array.isArray(report.excludedObservations), "ESIA report must retain item, source and observation exclusion receipts.");
  if (evidence !== null) {
    const input = validateFieldMediaEvidence(evidence);check(await fieldEvidenceSnapshotSha256(input) === report.inputEvidenceSha256, "ESIA report belongs to a different field evidence snapshot.");
    for (const item of report.items) check(input.items.some(source => source.id === item.id && canonicalJson(source) === canonicalJson(item)), "ESIA media differs from the packaged source inventory.");
    check(canonicalJson(report.sourcePins) === canonicalJson(report.items.map(item => ({mediaId: item.id, ...item.pin}))), "ESIA source pins differ from included media.");
    for (const event of report.observations) check(input.observations.some(source => source.id === event.id && canonicalJson(source) === canonicalJson(event)), "ESIA observation differs from the packaged snapshot.");
  }
  return copy(value);
}

/** Explicit site/family isolation and nonoverlapping time windows; missing context blocks a clean result. */
export function checkFieldMediaTrainingSplit(value, {assignments, timeWindows, cutoff = null, embargoSeconds = 0} = {}) {
  const evidence = validateFieldMediaEvidence(value);check(Array.isArray(assignments) && assignments.length > 0 && assignments.length <= FIELD_MEDIA_LIMITS.items, "Select bounded training assignments.");if (cutoff !== null) iso(cutoff);finite(embargoSeconds, "Training temporal embargo", 0, 31557600);unique(assignments.map(row => row.mediaId), "Training assignments");
  const issues = [], rows = [], contextSelections = [], partitions = ["train", "validation", "test"];
  for (const row of assignments) {
    optionalClosed(row, ["mediaId", "split"], ["contextObservationId"]);const original = evidence.items.find(item => item.id === row.mediaId);check(original && partitions.includes(row.split), "Training assignment has an unknown media ID/split.");let item = original;
    if (row.contextObservationId !== undefined) {
      const event = evidence.observations.find(event => event.id === row.contextObservationId);check(event?.mediaId === row.mediaId && event.value?.kind === "capture-context", "Training context selection must identify an attributed context event for the same media.");
      item = {...original, capture: event.value.context};contextSelections.push({mediaId: original.id, observationId: event.id, actorId: event.value.actorId, availableAt: event.availableAt});
      if (cutoff && (event.availableAt === null || Date.parse(event.availableAt) > Date.parse(cutoff))) issues.push({code: "context-not-available-at-cutoff", mediaIds: [item.id], observationId: event.id});
    }
    rows.push({item, split: row.split});
    for (const key of ["siteId", "sequenceFamilyId"]) if (item.capture[key] === null) issues.push({code: `${key}-unknown`, mediaIds: [item.id]});
    const historical = historicalReason(item, cutoff);if (historical) issues.push({code: historical, mediaIds: [item.id]});
    const window = timeWindows?.[row.split];
    if (!window || item.capture.observedAt === null || item.capture.clockOffsetSeconds === null) issues.push({code: "time-split-unqualified", mediaIds: [item.id]});
    else {closed(window, ["start", "end"]);iso(window.start);iso(window.end);check(Date.parse(window.start) < Date.parse(window.end), "Training time windows must have positive duration.");const corrected = Date.parse(item.capture.observedAt) + item.capture.clockOffsetSeconds * 1000;if (corrected < Date.parse(window.start) || corrected >= Date.parse(window.end)) issues.push({code: "outside-time-window", mediaIds: [item.id]});}
  }
  const used = [...new Set(rows.map(row => row.split))];
  for (let a = 0; a < used.length; a++) for (let b = a + 1; b < used.length; b++) {const left = timeWindows?.[used[a]], right = timeWindows?.[used[b]];if (left && right) {const gap = Math.max(Date.parse(right.start) - Date.parse(left.end), Date.parse(left.start) - Date.parse(right.end)) / 1000;if (gap < 0) issues.push({code: "time-window-leakage", splits: [used[a], used[b]]});else if (gap < embargoSeconds) issues.push({code: "temporal-embargo-leakage", splits: [used[a], used[b]], gapSeconds: gap, requiredSeconds: embargoSeconds});}}
  const hashes = item => {const result = new Set(), visit = source => {if (result.has(source.pin.sha256)) return;result.add(source.pin.sha256);source.sourcePins.forEach(pin => visit(evidence.items.find(parent => parent.id === pin.mediaId)));};visit(item);return result;};
  if (cutoff) for (const {item} of rows) {const visited = new Set();const visit = current => {if (visited.has(current.id)) return;visited.add(current.id);for (const pin of current.sourcePins) {const source = evidence.items.find(parent => parent.id === pin.mediaId), reason = historicalReason(source, cutoff);if (reason) issues.push({code: "source-unavailable-at-cutoff", mediaIds: [item.id, source.id], reason});visit(source);}};visit(item);}
  for (let a = 0; a < rows.length; a++) for (let b = a + 1; b < rows.length; b++) {const left = rows[a], right = rows[b];if (left.split === right.split) continue;for (const key of ["siteId", "sequenceFamilyId"]) if (left.item.capture[key] !== null && left.item.capture[key] === right.item.capture[key]) issues.push({code: `${key}-leakage`, mediaIds: [left.item.id, right.item.id]});if ([...hashes(left.item)].some(hash => hashes(right.item).has(hash))) issues.push({code: "source-bytes-leakage", mediaIds: [left.item.id, right.item.id]});}
  return {eligible: issues.length === 0, issues, assignments: copy(assignments), contextSelections, temporalEmbargoSeconds: embargoSeconds, historicalAvailabilityCutoff: cutoff, interpretation: "Checks declared site/family/time/byte relationships; selected curated context stays attributed and never overwrites source facts. No accuracy or ecological representativeness claim."};
}

/** A training manifest selects pinned evidence, never promotes model labels to truth. */
export async function exportFieldMediaTraining(value, options = {}) {
  const evidence = validateFieldMediaEvidence(value), qualification = checkFieldMediaTrainingSplit(evidence, options);
  check(qualification.eligible, `Training export is blocked: ${[...new Set(qualification.issues.map(issue => issue.code))].join(", ")}.`);
  const ids = new Set(qualification.assignments.map(row => row.mediaId)), observations = evidence.observations.filter(row => ids.has(row.mediaId)), eventIds = new Set(observations.map(row => row.id));
  const contextPins = await Promise.all(qualification.contextSelections.map(async selection => ({...selection, sha256: await cameraSha256(canonicalJson(evidence.observations.find(event => event.id === selection.observationId)))})));
  const manifest = {kind: "opengeo-field-media-training-manifest", schemaVersion: 1, visibility: "private", inputEvidenceSha256: await fieldEvidenceSnapshotSha256(evidence), qualification, contextPins, items: evidence.items.filter(item => ids.has(item.id)), observations, links: evidence.links.filter(link => eventIds.has(link.fromObservationId) && eventIds.has(link.toObservationId)), interpretation: "Source labels, raw model output, proposals and reviewer annotations remain separate. No label is certified as ground truth. Media bytes are supplied separately through the private offline package."};
  return {...manifest, outputSha256: await cameraSha256(canonicalJson(manifest))};
}

const localBytes = async value => {check(value instanceof Blob || value instanceof Uint8Array, "Supply local bytes, never remote URLs.");check((value.size ?? value.byteLength) <= FIELD_MEDIA_LIMITS.fileBytes, "Field media file exceeds 64 MiB.");return value instanceof Blob ? new Uint8Array(await value.arrayBuffer()) : value;};
const retainedOriginal = item => item.custody === "original" && (item.pin.archiveBinding?.kind === "archive" || UUID.test(item.pin.datasetId) && UUID.test(item.pin.datasetVersionId));
function validateReference(row, evidence) {
  closed(row, ["id", "pin", "sizeBytes", "mimeType", "reason"]);const item = evidence.items.find(item => item.id === row.id);
  check(item && retainedOriginal(item), "Reference-only media must be independently retained Dataset/Archive originals, never unretained local files or derivatives.");
  check(row.reason === "referenced-not-bundled" && row.sizeBytes === item.sizeBytes && row.mimeType === item.mimeType && canonicalJson(row.pin) === canonicalJson(item.pin), "A referenced original must match its exact retained pin, size and MIME type.");
}

/** Private, bounded offline ZIP. No cloud destination or public-export mode exists. */
export async function exportFieldMediaPackage(value, {files, esia = null, referenceOnlyIds = []} = {}) {
  const evidence = validateFieldMediaEvidence(value), entries = {"evidence.json": strToU8(boundedJson(evidence))}, records = [];
  check(Array.isArray(referenceOnlyIds) && referenceOnlyIds.length <= FIELD_MEDIA_LIMITS.items, "Choose an explicit bounded reference-only allowlist.");unique(referenceOnlyIds, "Reference-only media IDs");
  const references = referenceOnlyIds.map(id => {const item = evidence.items.find(item => item.id === id);check(item, "Reference-only selection contains unknown media.");const row = {id, pin: copy(item.pin), sizeBytes: item.sizeBytes, mimeType: item.mimeType, reason: "referenced-not-bundled"};validateReference(row, evidence);return row;});
  const referenced = new Set(referenceOnlyIds);
  let total = entries["evidence.json"].length;
  for (const [index, item] of evidence.items.entries()) {if (referenced.has(item.id)) continue;const bytes = await localBytes(files instanceof Map ? files.get(item.id) : files?.[item.id]);total += bytes.length;check(total <= FIELD_MEDIA_LIMITS.packageBytes, "Offline field package exceeds 128 MiB.");check(bytes.length === item.sizeBytes && await cameraSha256(bytes) === item.pin.sha256, "Local media bytes differ from the exact pinned source.");const path = `media/item-${index + 1}.bin`;entries[path] = bytes;records.push({id: item.id, path, sizeBytes: bytes.length, sha256: item.pin.sha256});}
  const manifest = {kind: "opengeo-field-media-package", schemaVersion: esia === null && references.length === 0 ? 1 : 2, visibility: "private", evidenceSha256: await cameraSha256(entries["evidence.json"]), files: records};
  if (references.length) manifest.references = references;
  if (esia !== null) {
    const report = await verifyFieldMediaEsia(esia, evidence), path = "esia/report.json", bytes = strToU8(boundedJson(report));entries[path] = bytes;
    manifest.esia = {path, sizeBytes: bytes.length, sha256: await cameraSha256(bytes), outputSha256: report.outputSha256, inputEvidenceSha256: report.inputEvidenceSha256};
  }
  entries["manifest.json"] = strToU8(canonicalJson(manifest));
  entries["checksums.sha256"] = strToU8(`${await cameraSha256(entries["manifest.json"])}  manifest.json\n${manifest.evidenceSha256}  evidence.json\n${records.map(row => `${row.sha256}  ${row.path}\n`).join("")}${manifest.esia ? `${manifest.esia.sha256}  ${manifest.esia.path}\n` : ""}`);
  const zip = zipSync(Object.fromEntries(Object.entries(entries).map(([path, bytes]) => [path, [bytes, {level: 0, mtime: new Date(1980, 0, 1)}]])));check(zip.length <= FIELD_MEDIA_LIMITS.packageBytes, "Offline ZIP exceeds 128 MiB.");return new Blob([zip], {type: "application/zip"});
}

export async function importFieldMediaPackage(input) {
  check(input instanceof Blob || input instanceof Uint8Array, "Choose a local offline ZIP.");check((input.size ?? input.byteLength) <= FIELD_MEDIA_LIMITS.packageBytes, "Offline ZIP exceeds its limit.");const bytes = input instanceof Blob ? new Uint8Array(await input.arrayBuffer()) : input;
  let count = 0, total = 0;const names = new Set();const entries = unzipSync(bytes, {filter: file => {cameraRelativePath(file.name);check(!names.has(file.name), "Duplicate offline ZIP entry.");names.add(file.name);check(++count <= FIELD_MEDIA_LIMITS.items + 4 && (total += file.originalSize) <= FIELD_MEDIA_LIMITS.packageBytes, "Expanded offline package exceeds its limits.");check(file.originalSize <= (file.name.startsWith("media/") ? FIELD_MEDIA_LIMITS.fileBytes : FIELD_MEDIA_LIMITS.metadataBytes), "Offline entry exceeds its bounded size.");return true;}});
  check(entries["manifest.json"] && entries["evidence.json"] && entries["checksums.sha256"], "Offline package is missing its inventory/checksums.");
  const manifest = JSON.parse(strFromU8(entries["manifest.json"]));optionalClosed(manifest, ["kind", "schemaVersion", "visibility", "evidenceSha256", "files"], manifest.schemaVersion === 2 ? ["esia", "references"] : []);check(manifest.kind === "opengeo-field-media-package" && [1, 2].includes(manifest.schemaVersion) && manifest.visibility === "private" && Array.isArray(manifest.files) && manifest.files.length <= FIELD_MEDIA_LIMITS.items, "Unknown offline field package.");
  check(manifest.esia === undefined || plain(manifest.esia), "A bound ESIA descriptor must be an explicit object.");
  const references = manifest.references ?? [];check(Array.isArray(references) && references.length <= FIELD_MEDIA_LIMITS.items && (manifest.schemaVersion === 1 || manifest.esia !== undefined || references.length > 0), "A version2 package needs its bound report or explicit retained references.");
  check(await cameraSha256(entries["evidence.json"]) === manifest.evidenceSha256, "Offline evidence checksum differs.");const evidence = validateFieldMediaEvidence(JSON.parse(strFromU8(entries["evidence.json"])));check(manifest.files.length + references.length === evidence.items.length && Object.keys(entries).length === manifest.files.length + (manifest.esia ? 4 : 3), "Offline package contains missing/undeclared files or references.");unique([...manifest.files, ...references].map(row => row.id), "Packaged media/reference IDs");unique(manifest.files.map(row => row.path), "Packaged media paths");references.forEach(row => validateReference(row, evidence));
  const files = new Map();for (const row of manifest.files) {closed(row, ["id", "path", "sizeBytes", "sha256"]);check(/^media\/item-[1-9][0-9]*\.bin$/.test(row.path) && entries[row.path], "Unexpected packaged media path.");const item = evidence.items.find(item => item.id === row.id), raw = entries[row.path];check(item && raw.length === item.sizeBytes && raw.length === row.sizeBytes && row.sha256 === item.pin.sha256 && await cameraSha256(raw) === row.sha256, "Packaged media checksum/source pin differs.");files.set(item.id, new Blob([raw], {type: item.mimeType}));}
  let esia = null;
  if (manifest.esia) {const receipt = manifest.esia;closed(receipt, ["path", "sizeBytes", "sha256", "outputSha256", "inputEvidenceSha256"]);check(receipt.path === "esia/report.json" && entries[receipt.path] && entries[receipt.path].length === receipt.sizeBytes && await cameraSha256(entries[receipt.path]) === receipt.sha256, "Packaged ESIA report checksum differs.");esia = await verifyFieldMediaEsia(JSON.parse(strFromU8(entries[receipt.path])), evidence);check(esia.outputSha256 === receipt.outputSha256 && esia.inputEvidenceSha256 === receipt.inputEvidenceSha256, "Packaged ESIA source/output pins differ.");}
  const expected = `${await cameraSha256(entries["manifest.json"])}  manifest.json\n${manifest.evidenceSha256}  evidence.json\n${manifest.files.map(row => `${row.sha256}  ${row.path}\n`).join("")}${manifest.esia ? `${manifest.esia.sha256}  ${manifest.esia.path}\n` : ""}`;check(strFromU8(entries["checksums.sha256"]) === expected, "Offline checksum inventory differs.");return {evidence, files, manifest, esia, referenceOnlyIds: references.map(row => row.id)};
}

/** Adapter preserves the existing governed camera evidence rather than minting IDs. */
export async function fieldMediaFromCameraEvidence(value, {availableAt = null, createdAt = new Date().toISOString(), rights = {}} = {}) {
  const camera = await verifyCameraEvidence(value), observations = [], rawIds = new Map();iso(createdAt);nullableIso(availableAt);
  for (const run of camera.runs) for (const image of run.inputPin.images) {
    const current = camera.input.images.find(item => item.id === image.id);
    check(current && current.path === image.path && current.sha256 === image.sha256 && (image.mediaDatasetId ?? run.inputPin.mediaDatasetId) === (current.mediaDatasetId ?? camera.input.mediaDatasetId) && (image.mediaVersionId ?? run.inputPin.mediaVersionId) === (current.mediaVersionId ?? camera.input.mediaVersionId), "Camera adapter requires matching retained media versions; select the historical pinned inventory before adapting older runs.");
  }
  const items = camera.input.images.map(image => createFieldMediaItem({id: image.id, kind: "photo", path: image.path, mimeType: image.mimeType, sizeBytes: image.sizeBytes, sha256: image.sha256, version: image.mediaVersionId ?? camera.input.mediaVersionId, datasetId: image.mediaDatasetId ?? camera.input.mediaDatasetId, datasetVersionId: image.mediaVersionId ?? camera.input.mediaVersionId,
    capture: {observedAt: image.capturedAt ?? null, availableAt, sequenceFamilyId: image.sourceSequenceId ?? null, position: image.location ? {coordinates: image.location.coordinates, accuracyMeters: null, method: "Retained camera source; accuracy unknown"} : null, samplingEffort: image.effort ? {...image.effort, method: "Retained camera source effort"} : null}, rights}));
  for (const image of camera.input.images) if (image.sourceLabels !== undefined) observations.push({id: `source-${await cameraSha256(image.id)}`, layer: "source", mediaId: image.id, locator: {type: "whole"}, observedAt: image.capturedAt ?? null, availableAt, createdAt, method: {id: "camera-source-labels", version: camera.input.inventoryVersion, kind: "source", parameters: {}}, uncertainty: {status: "declared", description: "Labels are source sequence annotations, not per-frame verified ground truth."}, value: {labels: image.sourceLabels, labelScope: "sequence", sourceSequenceId: image.sourceSequenceId ?? null, sourceMetadata: image.sourceMetadata ?? null}, parentId: null, review: null});
  for (const run of camera.runs) for (const prediction of run.predictions) {const id = `raw-${await cameraSha256(`${run.id}:${prediction.imageId}`)}`;rawIds.set(`${run.id}:${prediction.imageId}`, id);observations.push({id, layer: "raw", mediaId: prediction.imageId, locator: {type: "whole"}, observedAt: camera.input.images.find(item => item.id === prediction.imageId)?.capturedAt ?? null, availableAt: prediction.importedAt, createdAt: prediction.importedAt, method: {id: run.recipe.name, version: run.recipe.version, kind: "model", parameters: {...run.recipe.parameters, model: run.recipe.model, modelVersion: run.recipe.modelVersion, components: prediction.components}}, uncertainty: {status: "unknown", description: "Imported model output; confidence is not an independent accuracy estimate."}, value: prediction.raw, parentId: null, review: null});}
  for (const review of camera.reviews) {const parent = rawIds.get(`${review.runId}:${review.imageId}`);if (!parent) continue;observations.push({id: review.id, layer: "review", mediaId: review.imageId, locator: {type: "whole"}, observedAt: camera.input.images.find(item => item.id === review.imageId)?.capturedAt ?? null, availableAt: review.createdAt, createdAt: review.createdAt, method: {id: "camera-manual-review", version: "1", kind: "manual", parameters: {}}, uncertainty: {status: "unknown", description: "Retained reviewer decision; no independent validation inferred."}, value: {labels: review.labels ?? []}, parentId: parent, review: {purpose: "annotation", decision: review.decision, reviewerId: review.reviewerId, reason: review.reason}});}
  return createFieldMediaEvidence({items, observations});
}
