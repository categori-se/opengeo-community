/** Serializable evidence checkpoints for existing processing jobs; no runtime or scheduler. */
export const ANALYSIS_EVIDENCE_PROPERTY = "https://opengeo.tools/ns/analysisEvidence";
export const RETAINED_EVIDENCE_PACKAGE_PROPERTY = "https://opengeo.tools/ns/retainedEvidencePackage";
export const EVIDENCE_OPERATION_IDS = Object.freeze(["camera-speciesnet-import", "rainfall-context", "media-observation-import", "evidence-review", "evidence-export"]);
export const ANALYSIS_EVIDENCE_LIMITS = Object.freeze({bytes: 32768, runs: 24, tasks: 64, inputs: 64, events: 192, evidence: 64, denominators: 16, atoms: 256});
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const HASH = /^sha256:[a-f0-9]{64}$/;
const SHA = /^[a-f0-9]{64}$/;
const STATES = Object.freeze({acquisition: ["not-acquired", "available", "unavailable"], execution: ["not-processed", "running", "failed", "completed", "cancelled"], review: ["unreviewed", "reviewed", "rejected", "unresolved"], control: ["paused", "active"]});
const KIND_UNITS = Object.freeze({area: "m2", time: "seconds", "camera-effort": "camera-hours", "audio-duration": "seconds", items: "count"});
const check = (condition, message) => {if (!condition) throw Object.assign(new Error(message), {code: "analysis_evidence_invalid"});};
const text = (value, name, max = 512) => check(typeof value === "string" && value.trim().length > 0 && value.length <= max, `${name} must be explicit text of at most ${max} characters.`);
const fields = (value, required, optional = []) => check(value && typeof value === "object" && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key)), "Analysis evidence has missing or unsupported fields.");
const unique = values => new Set(values).size === values.length;
const timestamp = value => check(typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)), "Evidence time must be an ISO timestamp with a timezone.");
const now = () => new Date().toISOString();

function canonical(value) {
  let nodes = 0;
  const visit = (item, depth) => {
    check(++nodes <= 3072 && depth <= 16, "Analysis evidence JSON exceeds its structural limit.");
    if (item === null || typeof item === "boolean") return item;
    if (typeof item === "number") {check(Number.isFinite(item), "Analysis evidence numbers must be finite.");return item;}
    if (typeof item === "string") {
      check(item.length <= 8192 && !/^(?:data|javascript|blob):/i.test(item), "Inline data, executable locators and oversized strings are not evidence.");
      if (/^https?:/i.test(item)) {
        const url = new URL(item);
        check(!url.username && !url.password && ![...url.searchParams.keys()].some(key => /token|password|secret|signature|credential|api.?key/i.test(key)), "Evidence locators cannot contain private URL credentials.");
      }
      return item;
    }
    check(item && typeof item === "object" && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null), "Analysis evidence must contain JSON values only.");
    if (Array.isArray(item)) return item.map(child => visit(child, depth + 1));
    const result = {};
    for (const key of Object.keys(item).sort()) {
      check(!/^(?:__proto__|constructor|prototype|password|secret|authorization|cookie|credentials|access[-_]?token|api[-_]?key)$/i.test(key), "Evidence must not contain credentials or unsafe keys.");
      result[key] = visit(item[key], depth + 1);
    }
    return result;
  };
  return JSON.stringify(visit(value, 0));
}
const clone = value => JSON.parse(canonical(value));
const digest = async value => `sha256:${[...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical(value))))].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
const list = (value, maximum, name) => check(Array.isArray(value) && value.length <= maximum, `${name} exceeds its bounded list limit.`);

function validateRecipe(recipe) {
  fields(recipe, ["operationId", "version", "parameters", "models"], ["qualification"]);
  check(EVIDENCE_OPERATION_IDS.includes(recipe.operationId), "Select an allowlisted evidence operation; prose and code are not executable recipes.");text(recipe.version, "Recipe version", 128);
  check(recipe.parameters && typeof recipe.parameters === "object" && !Array.isArray(recipe.parameters), "Recipe parameters must be a JSON object.");
  list(recipe.models, 8, "Models");
  for (const model of recipe.models) {
    fields(model, ["id", "version", "provider", "qualification"]);for (const key of ["id", "version", "provider"]) text(model[key], `Model ${key}`, 240);
    fields(model.qualification, ["status", "asOf"]);check(["available", "unavailable", "unknown"].includes(model.qualification.status), "Unknown model/provider qualification state.");timestamp(model.qualification.asOf);
  }
  if (recipe.qualification !== undefined) validateScientificExecutionQualification(recipe.qualification);
}

export function validateScientificExecutionQualification(value) {
  fields(value, ["status"], ["code", "components"]);check(["qualified", "unknown", "unqualified"].includes(value.status), "Scientific execution qualification must be explicit.");
  if (value.status !== "qualified") return clone(value);
  const pin = (component, role = false) => {
    fields(component, ["id", "version", "sha256", "license"], role ? ["role"] : []);
    for (const key of ["id", "version", "license"]) text(component[key], `Component ${key}`, 512);
    check(SHA.test(component.sha256), "Qualified code, taxonomy and weights need separate exact checksums.");
  };
  check(value.code && value.components, "Qualified scientific execution needs code and separate component declarations.");pin(value.code);
  list(value.components, 16, "Qualified model components");check(unique(value.components.map(component => component.role)), "Qualified model component roles must be unique.");
  const roles = ["classifier", "detector", "taxonomy", "weights"];
  check(roles.every(role => value.components.some(component => component.role === role)), "Qualified execution must declare classifier, detector, taxonomy and weights separately.");
  for (const component of value.components) {
    check(roles.includes(component.role), "Unknown scientific component role.");
    if (component.notApplicable === true) {fields(component, ["role", "notApplicable", "reason"]);text(component.reason, "Component applicability reason", 512);} else pin(component, true);
  }
  return clone(value);
}

export function validateEvidenceArchiveBinding(binding) {
  fields(binding, ["kind", "projectId", "sessionId", "ordinal", "versionId", "sha256", "sizeBytes"]);
  check(binding.kind === "archive" && UUID.test(binding.projectId) && UUID.test(binding.sessionId), "An Archive binding needs its exact project and upload session UUIDs.");
  check(Number.isSafeInteger(binding.ordinal) && binding.ordinal >= 0 && binding.ordinal < 100000, "An Archive binding needs its exact file ordinal.");
  text(binding.versionId, "Archive object version", 1024);check(binding.versionId !== "null" && !/[\x00-\x1f\x7f]/.test(binding.versionId), "An Archive binding cannot reference an unversioned or invalid object version.");
  check(SHA.test(binding.sha256) && Number.isSafeInteger(binding.sizeBytes) && binding.sizeBytes > 0 && binding.sizeBytes <= 5 * 1024 ** 4, "An Archive binding needs its exact checksum and supported byte count.");return clone(binding);
}

export function validateAnalysisInputPin(pin) {
  fields(pin, ["id", "datasetId", "versionId", "sha256"], ["archiveBinding", "sourceVersion"]);text(pin.id, "Input identifier", 128);
  if (pin.archiveBinding !== undefined) {
    check(pin.datasetId === null && pin.versionId === null && pin.sourceVersion === undefined, "Archive custody must remain distinct from a dataset or remote source revision.");
    validateEvidenceArchiveBinding(pin.archiveBinding);check(pin.sha256 === pin.archiveBinding.sha256, "The input checksum must match its exact Archive object.");
  } else if (pin.sourceVersion !== undefined) {
    check(UUID.test(pin.datasetId) && pin.versionId === null && Number.isSafeInteger(pin.sourceVersion) && pin.sourceVersion > 0, "A referenced remote source must pin its registered dataset and positive source revision.");
    check(pin.sha256 === null || SHA.test(pin.sha256), "An unknown upstream source checksum must stay null.");
  } else check(UUID.test(pin.datasetId) && UUID.test(pin.versionId) && SHA.test(pin.sha256), "Each dataset input must pin exact dataset/version UUIDs and a SHA-256.");
  return clone(pin);
}

function validateCoverage(coverage, denominators) {
  list(coverage, ANALYSIS_EVIDENCE_LIMITS.denominators, "Task coverage");check(unique(coverage.map(item => item.denominatorId)), "A task denominator must have a single coverage record.");
  for (const record of coverage) {
    fields(record, ["denominatorId", "atomIds"], ["nodataAtomIds", "partialAtomIds"]);
    const denominator = denominators.find(item => item.id === record.denominatorId);check(denominator, "Coverage refers to an unknown denominator.");
    list(record.atomIds, ANALYSIS_EVIDENCE_LIMITS.atoms, "Coverage atoms");check(unique(record.atomIds) && record.atomIds.every(id => denominator.atoms.some(atom => atom.id === id)), "Coverage atoms must be unique known denominator atoms.");
    for (const key of ["nodataAtomIds", "partialAtomIds"]) {
      list(record[key] ?? [], ANALYSIS_EVIDENCE_LIMITS.atoms, "Coverage exclusions");check(unique(record[key] ?? []) && (record[key] ?? []).every(id => record.atomIds.includes(id)), "Coverage exclusions must belong to the selected atoms.");
    }
    check(!(record.nodataAtomIds ?? []).some(id => (record.partialAtomIds ?? []).includes(id)), "NoData and partial atoms must be distinguished.");
  }
}

function coverageSubset(child, parent) {
  return child.every(record => {
    const source = parent.find(item => item.denominatorId === record.denominatorId);
    return source && record.atomIds.every(id => source.atomIds.includes(id)
      && (!(source.nodataAtomIds ?? []).includes(id) || (record.nodataAtomIds ?? []).includes(id))
      && (!(source.partialAtomIds ?? []).includes(id) || [...(record.partialAtomIds ?? []), ...(record.nodataAtomIds ?? [])].includes(id)));
  });
}

function validateSpec(spec) {
  validateRecipe(spec.recipe);list(spec.inputPins, ANALYSIS_EVIDENCE_LIMITS.inputs, "Input pins");check(spec.inputPins.length > 0 && unique(spec.inputPins.map(pin => pin.id)), "Input pins must have unique identities.");
  for (const pin of spec.inputPins) validateAnalysisInputPin(pin);
  list(spec.denominators, ANALYSIS_EVIDENCE_LIMITS.denominators, "Denominators");check(unique(spec.denominators.map(item => item.id)), "Denominator identities must be unique.");
  let atoms = 0;
  for (const denominator of spec.denominators) {
    fields(denominator, ["id", "kind", "unit", "expected", "basis", "atoms"]);text(denominator.id, "Denominator identifier", 128);
    check(Object.hasOwn(KIND_UNITS, denominator.kind) && denominator.unit === KIND_UNITS[denominator.kind], "Denominator kind and measurement unit must agree.");
    check(denominator.basis === "declared-disjoint-atoms", "Coverage needs an explicitly declared disjoint atom basis; overlapping geometric extents are not summed.");
    check(denominator.expected === null || Number.isFinite(denominator.expected) && denominator.expected >= 0, "Expected coverage must be nonnegative or explicitly unknown.");
    list(denominator.atoms, ANALYSIS_EVIDENCE_LIMITS.atoms, "Denominator atoms");atoms += denominator.atoms.length;check(atoms <= ANALYSIS_EVIDENCE_LIMITS.atoms && unique(denominator.atoms.map(atom => atom.id)), "Denominator atoms exceed their bounded unique inventory.");
    for (const atom of denominator.atoms) {fields(atom, ["id", "measure"]);text(atom.id, "Atom identifier", 128);check(Number.isFinite(atom.measure) && atom.measure > 0, "Each disjoint atom needs a positive measure.");}
    const declared = denominator.atoms.reduce((sum, atom) => sum + atom.measure, 0);check(denominator.expected === null || declared <= denominator.expected, "Declared atoms cannot exceed the full expected denominator.");
  }
  list(spec.tasks, ANALYSIS_EVIDENCE_LIMITS.tasks, "Tasks");check(spec.tasks.length > 0 && unique(spec.tasks.map(task => task.key)), "A bounded run needs uniquely keyed tasks.");
  for (const task of spec.tasks) {
    fields(task, ["key", "kind", "inputIds", "locator", "coverage"], ["id"]);text(task.key, "Task key", 128);
    check(["tile", "window", "time-interval", "topic", "media"].includes(task.kind), "Unsupported evidence task kind.");
    list(task.inputIds, ANALYSIS_EVIDENCE_LIMITS.inputs, "Task input references");check(task.inputIds.length > 0 && unique(task.inputIds) && task.inputIds.every(id => spec.inputPins.some(pin => pin.id === id)), "Tasks must reference known pinned inputs.");
    check(task.locator && typeof task.locator === "object" && !Array.isArray(task.locator), "A task needs an explicit JSON locator.");validateCoverage(task.coverage, spec.denominators);
  }
}

const taskSpec = task => {const spec = {...task};delete spec.id;return spec;};
const runSpec = run => ({recipe: run.recipe, inputPins: run.inputPins, tasks: run.tasks.map(taskSpec), denominators: run.denominators});
const currentRun = (value, runId) => {const run = value.runs.find(item => item.id === (runId ?? value.activeRunId));check(run, "Select a retained analysis run.");return run;};
const latest = (run, taskId, stage) => run.events.filter(event => event.taskId === taskId && event.stage === stage).at(-1);
const runState = run => run.events.filter(event => event.stage === "control").at(-1)?.state ?? "active";

function validateEvents(run) {
  list(run.events, ANALYSIS_EVIDENCE_LIMITS.events, "Checkpoint events");check(unique(run.events.map(event => event.id)), "Checkpoint identities must be unique.");
  const states = new Map();let control = "active";
  for (const event of run.events) {
    fields(event, ["id", "stage", "state", "reason", "asOf", "createdAt"], ["taskId", "mode", "coverage", "reviewerId"]);
    check(UUID.test(event.id) && Object.hasOwn(STATES, event.stage) && STATES[event.stage].includes(event.state), "Checkpoint identity, stage or state is invalid.");text(event.reason, "Checkpoint reason", 1000);timestamp(event.asOf);timestamp(event.createdAt);
    if (event.stage === "control") {check(event.taskId === undefined && event.mode === undefined && event.coverage === undefined && event.reviewerId === undefined, "Run control events must not claim task coverage.");control = event.state;continue;}
    const task = run.tasks.find(item => item.id === event.taskId);check(task, "A checkpoint refers to an unknown task.");
    const state = states.get(task.id) ?? {acquisition: "not-acquired", execution: "not-processed", review: "unreviewed", coverage: {}};
    if (event.mode !== undefined) check(event.stage === "acquisition" && event.state === "available" && ["retained", "bounded-read"].includes(event.mode), "Retention mode applies only to available inputs.");
    if (event.stage === "acquisition" && event.state === "available") check(["retained", "bounded-read"].includes(event.mode), "Available input checkpoints must declare retained or bounded-read custody.");
    const parentCoverage = event.stage === "review" ? state.coverage.execution ?? task.coverage : event.stage === "execution" ? state.coverage.acquisition ?? task.coverage : task.coverage;
    const effectiveCoverage = event.coverage ?? parentCoverage;
    validateCoverage(effectiveCoverage, run.denominators);
    check(coverageSubset(effectiveCoverage, task.coverage) && coverageSubset(effectiveCoverage, parentCoverage), "Checkpoint coverage cannot expand acquired/processed scope or erase NoData and partial masks.");
    if (event.stage === "execution") {
      check(state.execution !== "completed", "A completed task is immutable and cannot run again under unchanged pins.");
      if (["running", "completed"].includes(event.state)) check(state.acquisition === "available", "Execution needs an independently available input checkpoint.");
      if (event.state === "running") check(control !== "paused", "Resume the run before starting unfinished tasks.");
      if (event.state === "completed" && control === "paused") check(state.execution === "running", "A paused run can only retain a task that was already running.");
    }
    if (event.stage === "review") {check(state.execution === "completed", "Only completed task evidence can be reviewed.");check(UUID.test(event.reviewerId), "A review requires its authenticated reviewer UUID.");}
    else check(event.reviewerId === undefined, "Reviewer identity belongs only on review checkpoints.");
    state[event.stage] = event.state;state.coverage[event.stage] = effectiveCoverage;states.set(task.id, state);
  }
}

export function validateAnalysisEvidence(value) {
  const json = canonical(value);check(new TextEncoder().encode(json).length <= ANALYSIS_EVIDENCE_LIMITS.bytes, "Analysis evidence exceeds 32 KiB. Preserve this checkpoint and start a separately retained bounded batch; nothing was truncated.");
  fields(value, ["kind", "schemaVersion", "runs", "activeRunId"]);check(value.kind === "analysis-evidence" && value.schemaVersion === 1, "Unsupported analysis evidence schema.");
  list(value.runs, ANALYSIS_EVIDENCE_LIMITS.runs, "Runs");check(value.runs.length > 0 && unique(value.runs.map(run => run.id)), "Analysis run identities must be unique.");
  for (const run of value.runs) {
    fields(run, ["id", "recipe", "inputPins", "tasks", "denominators", "events", "evidence", "createdAt"]);check(HASH.test(run.id), "A run must have an immutable content identity.");validateSpec(run);timestamp(run.createdAt);
    check(unique(run.tasks.map(task => task.id)) && run.tasks.every(task => HASH.test(task.id)), "Task identities must be unique content hashes.");validateEvents(run);
    list(run.evidence, ANALYSIS_EVIDENCE_LIMITS.evidence, "Evidence locators");check(unique(run.evidence.map(record => record.id)), "Evidence event identities must be unique.");
    for (const record of run.evidence) {
      fields(record, ["id", "stance", "locator", "availability", "asOf", "uncertainty", "createdAt"], ["taskId", "note"]);
      check(UUID.test(record.id) && ["supporting", "contradicting"].includes(record.stance) && STATES.acquisition.includes(record.availability), "Evidence identity, stance or availability is invalid.");
      if (record.taskId !== undefined) check(run.tasks.some(task => task.id === record.taskId), "Evidence refers to an unknown task.");
      fields(record.locator, ["inputId"], ["pointer"]);check(run.inputPins.some(pin => pin.id === record.locator.inputId), "Evidence must locate an immutable pinned input.");
      if (record.locator.pointer !== undefined) check(typeof record.locator.pointer === "string" && record.locator.pointer.length <= 512 && (record.locator.pointer === "" || record.locator.pointer.startsWith("/")), "Evidence pointers must be relative JSON pointers.");
      timestamp(record.asOf);timestamp(record.createdAt);fields(record.uncertainty, ["status"], ["value", "unit", "method"]);
      check(["known", "unknown"].includes(record.uncertainty.status), "Uncertainty must be known or explicitly unknown.");
      if (record.uncertainty.value !== undefined) check(record.uncertainty.status === "known" && Number.isFinite(record.uncertainty.value) && record.uncertainty.value >= 0, "Known uncertainty must be nonnegative; unknown uncertainty has no fabricated value.");
      for (const key of ["unit", "method"]) if (record.uncertainty[key] !== undefined) text(record.uncertainty[key], `Uncertainty ${key}`, 240);
      if (record.note !== undefined) text(record.note, "Evidence note", 1000);
    }
  }
  check(value.runs.some(run => run.id === value.activeRunId), "The active analysis run is missing.");return JSON.parse(json);
}

export async function verifyAnalysisEvidence(value) {
  const evidence = validateAnalysisEvidence(value);
  for (const run of evidence.runs) {
    check(await digest(runSpec(run)) === run.id, "An analysis run's pinned recipe or scope has changed.");
    for (const task of run.tasks) check(await digest({runId: run.id, task: taskSpec(task)}) === task.id, "An analysis task identity does not match its pinned scope.");
  }
  return evidence;
}

export async function createAnalysisEvidence(spec) {
  return startAnalysisRun(null, spec);
}

export async function startAnalysisRun(evidence, spec) {
  fields(spec, ["recipe", "inputPins", "tasks", "denominators"], ["createdAt"]);validateSpec(spec);
  const value = evidence ? await verifyAnalysisEvidence(evidence) : {kind: "analysis-evidence", schemaVersion: 1, runs: [], activeRunId: null};
  const pinned = clone({recipe: spec.recipe, inputPins: spec.inputPins, tasks: spec.tasks.map(taskSpec), denominators: spec.denominators});
  const id = await digest(pinned);
  if (!value.runs.some(run => run.id === id)) {
    const tasks = [];
    for (const task of pinned.tasks) tasks.push({...task, id: await digest({runId: id, task})});
    value.runs.push({id, ...pinned, tasks, events: [], evidence: [], createdAt: spec.createdAt ?? now()});
  }
  value.activeRunId = id;return validateAnalysisEvidence(value);
}

function appendEvent(evidence, stage, {runId, taskId, state, reason, asOf, createdAt, mode, coverage, reviewerId} = {}) {
  const value = validateAnalysisEvidence(evidence), run = currentRun(value, runId);
  const event = {id: crypto.randomUUID(), stage, state, reason, asOf, createdAt: createdAt ?? now()};
  if (taskId !== undefined) event.taskId = taskId;
  if (mode !== undefined) event.mode = mode;
  if (stage !== "control") {
    const task = run.tasks.find(item => item.id === taskId);check(task, "A checkpoint refers to an unknown task.");
    const parent = stage === "review" ? latest(run, taskId, "execution")?.coverage : stage === "execution" ? latest(run, taskId, "acquisition")?.coverage : undefined;
    event.coverage = clone(coverage ?? parent ?? task.coverage);
  }
  if (reviewerId !== undefined) event.reviewerId = reviewerId;
  run.events.push(event);return validateAnalysisEvidence(value);
}

export const recordAnalysisAcquisition = (evidence, event) => appendEvent(evidence, "acquisition", event);
export const recordAnalysisExecution = (evidence, event) => appendEvent(evidence, "execution", event);
export const appendAnalysisReview = (evidence, event) => appendEvent(evidence, "review", event);
export const pauseAnalysisEvidence = (evidence, event) => appendEvent(evidence, "control", {...event, state: "paused"});
export const resumeAnalysisEvidence = (evidence, event) => appendEvent(evidence, "control", {...event, state: "active"});

export function appendAnalysisEvidence(evidence, {runId, ...record}) {
  const value = validateAnalysisEvidence(evidence), run = currentRun(value, runId);
  run.evidence.push({...clone(record), id: crypto.randomUUID(), createdAt: record.createdAt ?? now()});return validateAnalysisEvidence(value);
}

export function pendingAnalysisTasks(evidence, runId) {
  const value = validateAnalysisEvidence(evidence), run = currentRun(value, runId);
  return run.tasks.filter(task => !["completed", "running"].includes(latest(run, task.id, "execution")?.state));
}

export function analysisTaskState(evidence, taskId, runId) {
  const value = validateAnalysisEvidence(evidence), run = currentRun(value, runId);check(run.tasks.some(task => task.id === taskId), "Unknown analysis task.");
  return {acquisition: latest(run, taskId, "acquisition")?.state ?? "not-acquired", execution: latest(run, taskId, "execution")?.state ?? "not-processed", review: latest(run, taskId, "review")?.state ?? "unreviewed", control: runState(run)};
}

export function analysisEvidenceCoverage(evidence, runId) {
  const value = validateAnalysisEvidence(evidence), run = currentRun(value, runId), counts = {};
  for (const stage of ["acquisition", "execution", "review"]) counts[stage] = Object.fromEntries(STATES[stage].map(state => [state, run.tasks.filter(task => (latest(run, task.id, stage)?.state ?? STATES[stage][0]) === state).length]));
  const denominators = run.denominators.map(denominator => {
    const sets = Object.fromEntries(["batch", "available", "retained", "boundedRead", "processed", "reviewed", "rejected", "nodata", "partial"].map(key => [key, new Set()]));
    const add = (key, records, validOnly = true) => {
      const record = records.find(item => item.denominatorId === denominator.id);if (!record) return;
      for (const id of record.nodataAtomIds ?? []) sets.nodata.add(id);
      for (const id of record.partialAtomIds ?? []) sets.partial.add(id);
      for (const id of record.atomIds) if (!validOnly || !(record.nodataAtomIds ?? []).includes(id) && !(record.partialAtomIds ?? []).includes(id)) sets[key].add(id);
    };
    for (const task of run.tasks) {
      add("batch", task.coverage, false);
      const acquisition = latest(run, task.id, "acquisition"), execution = latest(run, task.id, "execution"), review = latest(run, task.id, "review");
      if (acquisition?.state === "available") {add("available", acquisition.coverage ?? task.coverage);if (acquisition.mode) add(acquisition.mode === "retained" ? "retained" : "boundedRead", acquisition.coverage ?? task.coverage);}
      if (execution?.state === "completed") add("processed", execution.coverage ?? acquisition?.coverage ?? task.coverage);
      if (["reviewed", "rejected"].includes(review?.state)) add("reviewed", review.coverage ?? execution?.coverage ?? task.coverage);
      if (review?.state === "rejected") add("rejected", review.coverage ?? execution?.coverage ?? task.coverage);
    }
    // A valid overlapping observation supplies an exact atom once. Quality gaps
    // describe the remaining uncovered atoms, not additional additive coverage.
    for (const id of new Set([...sets.available, ...sets.processed])) {sets.nodata.delete(id);sets.partial.delete(id);}
    for (const id of sets.partial) sets.nodata.delete(id);
    const measure = set => denominator.atoms.filter(atom => set.has(atom.id)).reduce((sum, atom) => sum + atom.measure, 0);
    const measured = Object.fromEntries(Object.entries(sets).map(([key, set]) => [key, measure(set)]));
    const declared = denominator.atoms.reduce((sum, atom) => sum + atom.measure, 0);
    return {id: denominator.id, kind: denominator.kind, unit: denominator.unit, expected: denominator.expected, declared,
      batchExpected: measured.batch, available: measured.available, retained: measured.retained, boundedRead: measured.boundedRead,
      processed: measured.processed, reviewed: measured.reviewed, rejected: measured.rejected, nodata: measured.nodata, partial: measured.partial,
      outsideBatch: denominator.expected === null ? null : denominator.expected - measured.batch,
      processedFraction: denominator.expected > 0 ? measured.processed / denominator.expected : null};
  });
  return {runId: run.id, control: runState(run), totalTasks: run.tasks.length, counts, denominators,
    limitations: ["Measures deduplicate shared declared atoms; geometric overlap between differently named atoms is not inferred.", "Partial atoms and NoData are excluded from exact stage measures. Full expected coverage remains unknown when its denominator is unknown."]};
}

export function validateRetainedEvidencePackages(value) {
  const serialized = canonical(value);check(new TextEncoder().encode(serialized).length <= ANALYSIS_EVIDENCE_LIMITS.bytes, "Retained evidence descriptors exceed 32 KiB; preserve their existing history.");
  fields(value, ["schemaVersion", "packages", "activePackageId"]);check(value.schemaVersion === 1, "Unsupported retained evidence package schema.");
  list(value.packages, 24, "Retained packages");check(value.packages.length > 0 && unique(value.packages.map(record => record.id)), "Retained package identities must be unique.");
  const known = new Set();
  for (const record of value.packages) {
    fields(record, ["id", "binding", "packageSchema", "sha256", "summary", "batchId", "predecessorId", "sourcePins"]);
    check(UUID.test(record.id), "A retained package needs its immutable descriptor UUID.");validateEvidenceArchiveBinding(record.binding);
    check(record.sha256 === record.binding.sha256, "The retained package checksum must match its exact Archive object.");text(record.packageSchema, "Package schema", 240);text(record.batchId, "Package batch identifier", 128);
    check(record.predecessorId === null || known.has(record.predecessorId), "A package predecessor must be an earlier retained descriptor.");known.add(record.id);
    check(record.summary && typeof record.summary === "object" && !Array.isArray(record.summary), "A sealed package needs an explicit summary.");
    if (record.summary.sealedRunIds !== undefined) check(Array.isArray(record.summary.sealedRunIds) && record.summary.sealedRunIds.length <= 24 && unique(record.summary.sealedRunIds) && record.summary.sealedRunIds.every(id => HASH.test(id)), "Sealed predecessor run identifiers must be distinct content hashes.");
    if (record.summary.manifestSha256 !== undefined) check(SHA.test(record.summary.manifestSha256), "A retained manifest checksum must be exact.");
    if (record.summary.predecessorKnowledgeVersion !== undefined) check(Number.isSafeInteger(record.summary.predecessorKnowledgeVersion) && record.summary.predecessorKnowledgeVersion > 0, "A sealed predecessor must identify its prior saved knowledge revision.");
    list(record.sourcePins, ANALYSIS_EVIDENCE_LIMITS.inputs, "Retained source pins");record.sourcePins.forEach(validateAnalysisInputPin);
  }
  check(known.has(value.activePackageId), "The active retained package descriptor is missing.");return JSON.parse(serialized);
}

export function appendRetainedEvidencePackage(value, descriptor) {
  const retained = value ? validateRetainedEvidencePackages(value) : {schemaVersion: 1, packages: [], activePackageId: null};
  const previous = retained.packages.find(record => record.id === descriptor.id);
  if (previous) check(canonical(previous) === canonical(descriptor), "Retained package descriptors are immutable.");else retained.packages.push(clone(descriptor));
  retained.activePackageId = descriptor.id;return validateRetainedEvidencePackages(retained);
}

/** Seal a verified local package before replacing a bounded active checkpoint.
 * The caller saves successor + retainedPackages together with the expected
 * predecessor knowledge version; the server retains that immutable revision.
 */
export async function rollOverAnalysisEvidence(evidence, {packageBlob, binding, batchId, nextBatchId, nextSpec, predecessorKnowledgeVersion, retainedPackages = null, summary = {}} = {}) {
  const predecessor = await verifyAnalysisEvidence(evidence);validateEvidenceArchiveBinding(binding);
  check(summary && typeof summary === "object" && !Array.isArray(summary), "A retained package summary must be a JSON object.");
  check(packageBlob instanceof Blob && packageBlob.size === binding.sizeBytes, "Supply the exact sealed local package bytes and Archive receipt.");
  check(predecessor.runs.every(run => run.tasks.every(task => latest(run, task.id, "execution")?.state !== "running")), "Reconcile active jobs before rolling their checkpoint into a retained package.");
  check(Number.isSafeInteger(predecessorKnowledgeVersion) && predecessorKnowledgeVersion > 0, "Rollover requires the exact prior saved knowledge revision.");
  const packageHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", await packageBlob.arrayBuffer()))].map(byte => byte.toString(16).padStart(2, "0")).join("");
  check(packageHash === binding.sha256, "The sealed local package differs from its exact Archive receipt.");
  const {importScientificEvidencePackage} = await import("./scientificEvidencePackage.js");
  const reopened = await importScientificEvidencePackage(packageBlob);
  check(reopened.analysisEvidence && canonical(reopened.analysisEvidence) === canonical(predecessor), "The retained package must contain the exact complete predecessor analysis checkpoint.");
  const manifestSha256 = (await digest(predecessor)).slice(7), pins = new Map();
  for (const run of predecessor.runs) for (const pin of run.inputPins) pins.set(canonical(pin), pin);
  const descriptor = {id: crypto.randomUUID(), binding: clone(binding), packageSchema: "opengeo.scientific-evidence/1.0.0", sha256: packageHash,
    summary: {...clone(summary), sealedRunIds: predecessor.runs.map(run => run.id), manifestSha256, predecessorKnowledgeVersion}, batchId,
    predecessorId: retainedPackages ? validateRetainedEvidencePackages(retainedPackages).activePackageId : null, sourcePins: [...pins.values()]};
  const retained = appendRetainedEvidencePackage(retainedPackages, descriptor), successorSpec = clone(nextSpec);
  const unbatchedRecipe = recipe => {const result = clone(recipe);delete result.parameters.evidenceBatch;return result;};
  for (const run of predecessor.runs) if (canonical(run.inputPins) === canonical(successorSpec.inputPins) && canonical(unbatchedRecipe(run.recipe)) === canonical(unbatchedRecipe(successorSpec.recipe))) {
    for (const task of run.tasks) if (latest(run, task.id, "execution")?.state === "completed") check(!successorSpec.tasks.some(next => canonical(taskSpec(next)) === canonical(taskSpec(task))), "Rollover must not replay completed tasks under unchanged source and recipe pins.");
  }
  successorSpec.recipe.parameters.evidenceBatch = {id: nextBatchId ?? batchId, predecessorPackageId: descriptor.id, predecessorManifestSha256: manifestSha256};
  const successor = await createAnalysisEvidence(successorSpec);
  return {retainedPackages: retained, sealedPredecessor: descriptor, successor};
}
