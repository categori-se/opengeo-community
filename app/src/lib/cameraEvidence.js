import {validateEvidenceArchiveBinding} from "./analysisEvidence.js";

/** Bounded camera evidence. Source labels, machine proposals and human reviews never overwrite each other. */
export const CAMERA_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/cameraEvidence";
export const CAMERA_EVIDENCE_LIMITS = Object.freeze({images: 24, runs: 24, reviews: 192, failures: 96, bytes: 32 * 1024, predictionBytes: 16 * 1024});
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHA = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const decisions = ["accept", "correct", "reject", "unresolved"];
const fail = message => {throw Object.assign(new Error(message), {code: "camera_evidence_invalid"});};
const check = (condition, message) => {if (!condition) fail(message);};
const text = (value, name, limit = 512) => check(typeof value === "string" && value.trim().length > 0 && value.length <= limit, `${name} must be nonempty text of at most ${limit} characters.`);
const timestamp = value => check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)), "An evidence timestamp must be an ISO date with a timezone.");
const now = value => value ?? new Date().toISOString();
const clone = value => JSON.parse(cameraCanonicalJson(value));
const unique = values => new Set(values).size === values.length;
const fields = (value, required, optional = []) => check(value && typeof value === "object" && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key)), "Evidence has missing or unsupported fields.");

export function cameraCanonicalJson(value) {
  let count = 0;
  const visit = (item, depth) => {
    check(++count <= 3072 && depth <= 16, "Evidence JSON is too deeply nested or complex.");
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number") {check(Number.isFinite(item), "Evidence numbers must be finite.");return item;}
    if (typeof item === "string") {check(item.length <= CAMERA_EVIDENCE_LIMITS.bytes, "An evidence string is too large.");return item;}
    check(typeof item === "object" && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null), "Evidence must contain JSON data only.");
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    const output = {};
    for (const key of Object.keys(item).sort()) {
      check(!["__proto__", "prototype", "constructor"].includes(key), "Evidence contains an unsafe JSON key.");
      output[key] = visit(item[key], depth + 1);
    }
    return output;
  };
  return JSON.stringify(visit(value, 0));
}

export async function cameraSha256(value) {
  const bytes = value instanceof Blob ? await value.arrayBuffer() : typeof value === "string" ? encoder.encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

export function cameraRelativePath(path) {
  text(path, "Image path", 240);
  check(!path.startsWith("/") && !/[\\\x00-\x1f:%?#]/.test(path) && path.split("/").every(part => part && part !== "." && part !== ".."), "Image paths must be safe relative file names, never URLs.");
  return path;
}

function labels(value) {
  check(Array.isArray(value) && value.length <= 32, "Labels must be a list of at most 32 values.");
  for (const label of value) text(label, "Label", 512);
}

function validateInput(input, pin = false) {
  fields(input, ["inventoryVersion", "mediaDatasetId", "mediaVersionId", "images", ...(pin ? ["inventorySha256"] : [])], ["sourceProvenance", "notice", "archiveBinding"]);
  text(input.inventoryVersion, "Inventory version", 128);
  if (input.archiveBinding !== undefined) {check(input.mediaDatasetId === null && input.mediaVersionId === null, "Archive input custody must remain distinct from dataset custody.");validateEvidenceArchiveBinding(input.archiveBinding);}
  else check(UUID.test(input.mediaDatasetId) && UUID.test(input.mediaVersionId), "Pin the media dataset and exact version UUIDs.");
  check(Array.isArray(input.images) && input.images.length > 0 && input.images.length <= CAMERA_EVIDENCE_LIMITS.images, "An inventory must contain 1–24 images.");
  check(unique(input.images.map(image => image.id)) && unique(input.images.map(image => image.path)), "Image identifiers and paths must be unique.");
  for (const image of input.images) {
    fields(image, ["id", "path", "sha256", "mimeType", "sizeBytes"], ["archiveBinding", "mediaDatasetId", "mediaVersionId", "sourceSequenceId", "sourceLabels", "location", "effort", "capturedAt", "sourceMetadata"]);
    text(image.id, "Image identifier", 128);cameraRelativePath(image.path);
    check(SHA.test(image.sha256), "Each image needs its exact SHA-256 checksum.");
    check(["image/jpeg", "image/png", "image/webp"].includes(image.mimeType), "Only JPEG, PNG and WebP images are supported.");
    check(Number.isSafeInteger(image.sizeBytes) && image.sizeBytes > 0, "Each image needs its exact positive byte count.");
    if (image.archiveBinding !== undefined) {
      check(image.mediaDatasetId === null && image.mediaVersionId === null, "Archive image custody must remain distinct from dataset custody.");validateEvidenceArchiveBinding(image.archiveBinding);
      check(image.archiveBinding.sha256 === image.sha256 && image.archiveBinding.sizeBytes === image.sizeBytes, "The image bytes must match its exact Archive binding.");
    } else if (image.mediaDatasetId !== undefined || image.mediaVersionId !== undefined) check(UUID.test(image.mediaDatasetId) && UUID.test(image.mediaVersionId), "Each image media dataset/version pin must be a complete UUID pair.");
    if (image.sourceSequenceId !== undefined) text(image.sourceSequenceId, "Source sequence", 128);
    if (image.sourceLabels !== undefined) labels(image.sourceLabels);
    if (image.capturedAt != null) timestamp(image.capturedAt);
    if (image.location != null) {
      fields(image.location, ["type", "coordinates"]);
      check(image.location.type === "Point" && Array.isArray(image.location.coordinates) && image.location.coordinates.length === 2, "Known locations must be explicit GeoJSON points; unknown locations stay null.");
      const [longitude, latitude] = image.location.coordinates;
      check(Number.isFinite(longitude) && Math.abs(longitude) <= 180 && Number.isFinite(latitude) && Math.abs(latitude) <= 90, "Image coordinates are invalid.");
    }
    if (image.effort != null) {
      fields(image.effort, ["value", "unit"]);
      check(Number.isFinite(image.effort.value) && image.effort.value >= 0, "Known sampling effort must be nonnegative.");text(image.effort.unit, "Effort unit", 80);
    }
  }
}

function validateRecipe(recipe) {
  fields(recipe, ["name", "version", "model", "modelVersion", "parameters"]);
  for (const key of ["name", "version", "model", "modelVersion"]) text(recipe[key], `Recipe ${key}`, 240);
  check(recipe.parameters && typeof recipe.parameters === "object" && !Array.isArray(recipe.parameters), "Recipe parameters must be a JSON object.");
}

export function validateCameraEvidence(value) {
  const serialized = cameraCanonicalJson(value);
  check(encoder.encode(serialized).length <= CAMERA_EVIDENCE_LIMITS.bytes, "Camera evidence exceeds 32 KiB. Keep a smaller inventory or fewer prediction details; nothing was truncated.");
  fields(value, ["schemaVersion", "input", "runs", "reviews", "activeRunId"], ["inputStates"]);
  check(value.schemaVersion === 1, "Unsupported camera evidence schema.");validateInput(value.input);
  check(Array.isArray(value.runs) && value.runs.length <= CAMERA_EVIDENCE_LIMITS.runs && unique(value.runs.map(run => run.id)), "Camera run identities must be unique; at most 24 runs are retained.");
  check(Array.isArray(value.reviews) && value.reviews.length <= CAMERA_EVIDENCE_LIMITS.reviews && unique(value.reviews.map(review => review.id)), "Review identities must be unique; at most 192 reviews are retained.");
  check(Array.isArray(value.inputStates ?? []), "Input states must be an array.");
  for (const state of value.inputStates ?? []) {
    fields(state, ["imageId", "state", "reason"]);
    check(value.input.images.some(image => image.id === state.imageId), "An input state refers to an unknown image.");
    check(["available", "unavailable", "not-acquired"].includes(state.state), "Unknown input availability state.");text(state.reason, "Availability reason", 1000);
  }
  check(unique((value.inputStates ?? []).map(state => state.imageId)), "Input availability states must be unique.");
  for (const run of value.runs) {
    fields(run, ["id", "inputPin", "recipe", "predictions", "completedImageIds", "failures", "createdAt"]);
    check(/^sha256:[a-f0-9]{64}$/.test(run.id), "A run must have a content hash identity.");validateInput(run.inputPin, true);validateRecipe(run.recipe);timestamp(run.createdAt);
    check(SHA.test(run.inputPin.inventorySha256), "The inventory hash pin is missing.");
    const imageIds = run.inputPin.images.map(image => image.id);
    check(Array.isArray(run.predictions) && unique(run.predictions.map(prediction => prediction.imageId)), "An image can have only one immutable prediction in a run.");
    for (const prediction of run.predictions) {
      fields(prediction, ["imageId", "raw", "components", "importedAt"]);
      check(imageIds.includes(prediction.imageId) && prediction.raw && typeof prediction.raw === "object" && !Array.isArray(prediction.raw), "A prediction must map to an inventory image and retain its raw result.");
      const image = run.inputPin.images.find(item => item.id === prediction.imageId), raw = prediction.raw;
      check(raw.filepath === image.path && (raw.imageId === undefined || raw.imageId === image.id) && (raw.sha256 === undefined || raw.sha256 === image.sha256), "Prediction image mapping does not match its pinned identity.");
      check(raw.prediction !== undefined || raw.classifications !== undefined || raw.detections !== undefined, "A SpeciesNet result must retain prediction, classifications or detections.");
      check(!raw.error && (!raw.failures || Array.isArray(raw.failures) && raw.failures.length === 0), "Failed predictions must remain unfinished.");
      fields(prediction.components, [], ["detectorVersion", "classifierVersion", "ensembleVersion"]);
      for (const version of Object.values(prediction.components)) text(version, "Component version", 240);
      timestamp(prediction.importedAt);
    }
    check(Array.isArray(run.completedImageIds) && unique(run.completedImageIds) && run.completedImageIds.every(id => imageIds.includes(id) && run.predictions.some(prediction => prediction.imageId === id)), "Completed images must have retained predictions.");
    check(run.predictions.every(prediction => run.completedImageIds.includes(prediction.imageId)), "Every retained prediction must be checkpointed as completed.");
    check(Array.isArray(run.failures) && run.failures.length <= CAMERA_EVIDENCE_LIMITS.failures, "Run failures must be an append-only list of at most 96 events.");
    for (const failure of run.failures) {
      fields(failure, ["imageId", "reason", "createdAt"], ["raw"]);
      check(imageIds.includes(failure.imageId), "A processing failure refers to an unknown image.");text(failure.reason, "Failure reason", 1000);timestamp(failure.createdAt);
      if (failure.raw !== undefined) check(failure.raw && typeof failure.raw === "object" && !Array.isArray(failure.raw) && failure.raw.filepath === run.inputPin.images.find(image => image.id === failure.imageId).path, "A raw processing failure must match its pinned image.");
    }
  }
  check(value.activeRunId === null || value.runs.some(run => run.id === value.activeRunId), "The active run is missing.");
  if (value.activeRunId) {
    const pin = {...value.runs.find(run => run.id === value.activeRunId).inputPin};delete pin.inventorySha256;
    check(cameraCanonicalJson(pin) === cameraCanonicalJson(value.input), "The active run belongs to a different pinned inventory.");
  }
  for (const review of value.reviews) {
    fields(review, ["id", "runId", "imageId", "decision", "reason", "reviewerId", "createdAt"], ["labels"]);
    const run = value.runs.find(item => item.id === review.runId);
    check(run?.completedImageIds.includes(review.imageId), "Only completed predictions can be reviewed.");
    text(review.id, "Review identifier", 128);check(decisions.includes(review.decision), "Unknown review decision.");
    text(review.reason, "Review reason", 1000);check(UUID.test(review.reviewerId), "A review needs its authenticated reviewer UUID.");timestamp(review.createdAt);
    if (review.labels !== undefined) labels(review.labels);
    check(review.decision !== "correct" || review.labels?.length > 0, "A correction needs replacement labels.");
  }
  return clone(value);
}

export async function verifyCameraEvidence(value) {
  const evidence = validateCameraEvidence(value);
  for (const run of evidence.runs) {
    const input = {...run.inputPin};delete input.inventorySha256;
    check(await cameraSha256(cameraCanonicalJson(input)) === run.inputPin.inventorySha256, "A pinned inventory checksum does not match.");
    check(`sha256:${await cameraSha256(cameraCanonicalJson({inputPin: run.inputPin, recipe: run.recipe}))}` === run.id, "A run identity does not match its inventory and recipe.");
  }
  return evidence;
}

export async function createCameraEvidence(input) {
  return validateCameraEvidence({schemaVersion: 1, input: clone(input), inputStates: [], runs: [], reviews: [], activeRunId: null});
}

export function replaceCameraInventory(evidence, input) {
  const next = validateCameraEvidence(evidence);next.input = clone(input);next.inputStates = [];next.activeRunId = null;return validateCameraEvidence(next);
}

export async function startCameraRun(evidence, {recipe, createdAt} = {}) {
  const next = await verifyCameraEvidence(evidence);validateRecipe(recipe);
  const inputPin = {...clone(next.input), inventorySha256: await cameraSha256(cameraCanonicalJson(next.input))};
  const id = `sha256:${await cameraSha256(cameraCanonicalJson({inputPin, recipe}))}`;
  if (!next.runs.some(run => run.id === id)) next.runs.push({id, inputPin, recipe: clone(recipe), predictions: [], completedImageIds: [], failures: [], createdAt: now(createdAt)});
  next.activeRunId = id;return validateCameraEvidence(next);
}

function selectedRun(evidence, runId) {
  const run = evidence.runs.find(item => item.id === (runId ?? evidence.activeRunId));check(run, "Choose a retained camera run first.");return run;
}

export function setCameraInputState(evidence, {imageId, state, reason}) {
  const next = validateCameraEvidence(evidence);next.inputStates = [...(next.inputStates ?? []).filter(item => item.imageId !== imageId), {imageId, state, reason}];return validateCameraEvidence(next);
}

export function pendingCameraImages(evidence, runId) {
  const next = validateCameraEvidence(evidence), run = selectedRun(next, runId);
  return run.inputPin.images.filter(image => !run.completedImageIds.includes(image.id));
}

export function cameraImageResult(evidence, imageId, runId) {
  const next = validateCameraEvidence(evidence), run = next.runs.find(item => item.id === (runId ?? next.activeRunId));
  return run?.predictions.find(prediction => prediction.imageId === imageId) ?? null;
}

export function cameraImageReview(evidence, imageId, runId) {
  const next = validateCameraEvidence(evidence);
  return next.reviews.filter(review => review.runId === (runId ?? next.activeRunId) && review.imageId === imageId).at(-1) ?? null;
}

export function recordCameraProcessingFailure(evidence, {runId, imageId, reason, createdAt}) {
  const next = validateCameraEvidence(evidence), run = selectedRun(next, runId);
  check(!run.completedImageIds.includes(imageId), "A completed image cannot be marked failed.");run.failures.push({imageId, reason, createdAt: now(createdAt)});return validateCameraEvidence(next);
}

/** Import data only. File paths must map exactly; completed results are idempotent, never replaced. */
export async function importSpeciesNetPredictions(evidence, runId, input, {importedAt} = {}) {
  const next = await verifyCameraEvidence(evidence), run = selectedRun(next, runId);
  if (typeof input === "string") {
    check(encoder.encode(input).length <= CAMERA_EVIDENCE_LIMITS.predictionBytes, "Prediction JSON exceeds the 16 KiB import limit.");
    try {input = JSON.parse(input);} catch {fail("Prediction input is not valid JSON.");}
  }
  check(encoder.encode(cameraCanonicalJson(input)).length <= CAMERA_EVIDENCE_LIMITS.predictionBytes, "Prediction JSON exceeds the 16 KiB import limit.");
  check(input && Array.isArray(input.predictions) && input.predictions.length > 0 && input.predictions.length <= CAMERA_EVIDENCE_LIMITS.images, "SpeciesNet JSON must contain a nonempty predictions array of at most 24 images.");
  for (const version of [input.model_version, input.speciesnet_version].filter(value => value !== undefined)) check(version === run.recipe.modelVersion, "Prediction model version does not match the pinned recipe. Start a new run for a different model.");
  const seen = new Set();
  for (const raw of input.predictions) {
    check(raw && typeof raw === "object" && typeof raw.filepath === "string", "Each SpeciesNet result needs its exact inventory filepath.");
    const image = run.inputPin.images.find(item => item.path === raw.filepath);
    check(image, `Prediction path is not in the pinned inventory: ${String(raw.filepath).slice(0, 160)}`);
    check(!seen.has(image.id), "Prediction input contains a duplicate image.");seen.add(image.id);
    if (raw.imageId !== undefined) check(raw.imageId === image.id, "Prediction image identifier and path disagree.");
    if (raw.sha256 !== undefined) check(raw.sha256 === image.sha256, "Prediction checksum does not match its pinned image.");
    for (const version of [raw.model_version, raw.speciesnet_version].filter(value => value !== undefined)) check(version === run.recipe.modelVersion, "Prediction model version does not match the pinned recipe.");
    const components = {};
    for (const [key, version] of [["detectorVersion", raw.detector_version ?? input.detector_version], ["classifierVersion", raw.classifier_version ?? input.classifier_version], ["ensembleVersion", raw.ensemble_version ?? input.ensemble_version]]) if (version !== undefined) {text(version, key, 240);components[key] = version;}
    const previous = run.predictions.find(prediction => prediction.imageId === image.id);
    if (previous) {check(cameraCanonicalJson(previous.raw) === cameraCanonicalJson(raw) && cameraCanonicalJson(previous.components) === cameraCanonicalJson(components), "A completed prediction is immutable. Use a new recipe/model version to create another run.");continue;}
    if (raw.error || Array.isArray(raw.failures) && raw.failures.length > 0 || raw.failures && !Array.isArray(raw.failures)) {run.failures.push({imageId: image.id, reason: String(raw.error ?? cameraCanonicalJson(raw.failures)).slice(0, 1000), raw: clone(raw), createdAt: now(importedAt)});continue;}
    check(raw.prediction !== undefined || raw.classifications !== undefined || raw.detections !== undefined, "A SpeciesNet result must retain prediction, classifications or detections.");
    run.predictions.push({imageId: image.id, raw: clone(raw), components, importedAt: now(importedAt)});run.completedImageIds.push(image.id);
  }
  return validateCameraEvidence(next);
}

export async function appendCameraReview(evidence, {runId, imageId, decision, labels: reviewedLabels, reason, reviewerId, createdAt, id} = {}) {
  const next = await verifyCameraEvidence(evidence), run = selectedRun(next, runId);
  const event = {id: id ?? crypto.randomUUID(), runId: run.id, imageId, decision, reason, reviewerId, createdAt: now(createdAt)};
  if (reviewedLabels !== undefined) event.labels = clone(reviewedLabels);
  next.reviews.push(event);return validateCameraEvidence(next);
}

export function cameraEvidenceCoverage(evidence, runId) {
  const next = validateCameraEvidence(evidence), run = next.runs.find(item => item.id === (runId ?? next.activeRunId));
  const images = run?.inputPin.images ?? next.input.images, total = images.length;
  const states = new Map((next.inputStates ?? []).map(item => [item.imageId, item.state]));
  const latest = new Map(next.reviews.filter(review => review.runId === run?.id).map(review => [review.imageId, review]));
  const count = decision => [...latest.values()].filter(review => review.decision === decision).length;
  return {input: {total, available: images.filter(image => !states.has(image.id) || states.get(image.id) === "available").length,
    unavailable: images.filter(image => states.get(image.id) === "unavailable").length, notAcquired: images.filter(image => states.get(image.id) === "not-acquired").length,
    located: images.filter(image => image.location != null).length, effortKnown: images.filter(image => image.effort != null).length},
  processing: {total, completed: run?.completedImageIds.length ?? 0, unfinished: total - (run?.completedImageIds.length ?? 0),
    failed: new Set((run?.failures ?? []).filter(failure => !run.completedImageIds.includes(failure.imageId)).map(failure => failure.imageId)).size},
  review: {total, reviewed: [...latest.values()].filter(review => review.decision !== "unresolved").length, accepted: count("accept"), corrected: count("correct"), rejected: count("reject"), unresolved: count("unresolved")}};
}
