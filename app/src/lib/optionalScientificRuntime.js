/** Trusted optional adapters are configured by the host, never imported from an evidence document. */
export const OPTIONAL_SCIENTIFIC_ADAPTERS = Object.freeze([
  {id: "speciesnet-local", input: "camera-trap-images", output: "speciesnet-predictions", availability: "downloadable-code-and-weights", runtime: "local", qualification: "required"},
  {id: "perch-hoplite-local", input: "audio-clips", output: "bioacoustic-proposals", availability: "downloadable-code-and-weights", runtime: "local", qualification: "required"},
  {id: "pc-pro-ai-workflow", input: "catalogued-imagery", output: "catalogued-analysis", availability: "private-preview", runtime: "managed", qualification: "required"},
  {id: "agricultural-understanding", input: "country-season-scope", output: "agricultural-observations", availability: "allowlisted-hosted-api", runtime: "managed", qualification: "required"}
].map(value => Object.freeze(value)));
const sha = /^[a-f0-9]{64}$/;
const check = (value, message) => {if (!value) throw Error(message);};
function safePin(pin) {
  check(pin && ["code", "classifier", "detector", "taxonomy", "weights"].includes(pin.role), "Qualified runtime components need explicit scientific roles.");
  if (pin.notApplicable === true) {check(pin.role !== "code" && typeof pin.reason === "string" && pin.reason.trim(), "An inapplicable component needs an explicit reason; code always requires a pin.");return;}
  check(pin && typeof pin.id === "string" && typeof pin.version === "string" && sha.test(pin.sha256), "Execution requires exact component versions and checksums.");
  check(typeof pin.license === "string" && pin.license.length > 0 && pin.rightsReviewed === true, "Code and each weight distribution need reviewed terms.");
}

function dataOnly(value) {
  let nodes = 0;
  const visit = (item, depth) => {
    check(++nodes <= 2048 && depth <= 12, "Runtime bindings exceed their JSON structure limit.");
    if (item === null || typeof item === "boolean") return;
    if (typeof item === "number") {check(Number.isFinite(item), "Runtime values must be finite.");return;}
    if (typeof item === "string") {
      check(item.length <= 8192 && !/^(?:data|javascript|blob):/i.test(item), "Inline data and executable locators are not runtime bindings.");
      if (/^https?:/i.test(item)) {const url = new URL(item);check(!url.username && !url.password && ![...url.searchParams.keys()].some(key => /token|secret|password|signature|credential|api.?key/i.test(key)), "Runtime credentials belong only in the trusted adapter.");}return;
    }
    check(item && typeof item === "object" && (Array.isArray(item) || Object.getPrototypeOf(item) === Object.prototype || Object.getPrototypeOf(item) === null), "Runtime requests and receipts must be JSON data only.");
    for (const [key, child] of Object.entries(item)) {
      check(!/^(?:__proto__|constructor|prototype|password|secret|authorization|cookie|credentials|access[-_]?token|api[-_]?key)$/i.test(key), "Runtime credentials belong only in the trusted adapter.");visit(child, depth + 1);
    }
  };
  visit(value, 0);check(new TextEncoder().encode(JSON.stringify(value)).length <= 32768, "Runtime bindings exceed 32 KiB.");
  return structuredClone(value);
}

function retainedResult(value) {
  const result = dataOnly(value), retention = result?.retention;
  check(retention && ["retained", "not-retained"].includes(retention.mode) && Array.isArray(retention.outputs) && retention.outputs.length <= 64, "An optional adapter must declare output retention explicitly.");
  if (retention.mode === "retained") {
    check(retention.outputs.length > 0, "Retained outputs need immutable identities, versions and checksums.");
    for (const output of retention.outputs) check(typeof output.id === "string" && output.id && typeof output.version === "string" && output.version && sha.test(output.sha256), "Retained outputs need immutable identities, versions and checksums.");
  } else check(retention.outputs.length === 0 && typeof retention.reason === "string" && retention.reason.trim(), "Unretained outputs need a reason and must not claim retained identities.");
  return result;
}

export function createOptionalScientificRuntime({adapters = new Map(), authorize = async () => false, qualify = async () => false} = {}) {
  const configured = new Map(adapters), active = new Map();let disposed = false;
  const report = () => [...active.values()].map(record => ({id: record.id, adapterId: record.adapterId, state: record.state, cleanupError: record.cleanupError ?? null}));
  return {
    capabilities() {return OPTIONAL_SCIENTIFIC_ADAPTERS.map(item => ({...item, configured: configured.has(item.id), automaticExecution: false}));},
    activeExecutions: report,
    async run(request, {signal} = {}) {
      check(!disposed, "This optional runtime has been disposed.");
      request = dataOnly(request);
      check(request && Object.keys(request).every(key => ["adapterId", "recipeVersion", "inputs", "components", "qualification", "limits", "parameters"].includes(key)), "Only a structured, supported execution request is accepted.");
      const description = OPTIONAL_SCIENTIFIC_ADAPTERS.find(item => item.id === request.adapterId), adapter = configured.get(request.adapterId);
      check(description && adapter && typeof adapter.run === "function", "This optional runtime is not configured. Retained results and local imports remain available.");
      check(typeof request.recipeVersion === "string" && request.recipeVersion.length > 0, "Pin the reviewed recipe version.");
      const q = request.qualification;
      check(q?.status === "qualified" && typeof q.method === "string" && typeof q.reviewedBy === "string" && Number.isFinite(Date.parse(q.reviewedAt)), "A reviewed adapter qualification is required.");
      check(request.parameters && typeof request.parameters === "object" && !Array.isArray(request.parameters), "Execution parameters must be a bounded JSON object.");
      check(Array.isArray(request.components) && request.components.length > 0 && request.components.length <= 16, "Pin the code, model, detector and taxonomy components separately."); request.components.forEach(safePin);
      check(new Set(request.components.map(component => component.role)).size === request.components.length && ["code", "classifier", "detector", "taxonomy", "weights"].every(role => request.components.some(component => component.role === role)), "Qualified execution requires separate code, classifier, detector, taxonomy and weights declarations.");
      check(Array.isArray(request.inputs) && request.inputs.length > 0 && request.inputs.length <= 64, "Choose bounded exact input versions.");
      for (const input of request.inputs) {
        check(input && Object.keys(input).sort().join() === "id,sha256,version" && typeof input.id === "string" && input.id.trim() && typeof input.version === "string" && input.version.trim() && sha.test(input.sha256), "Every runtime input needs only a retained identity, exact version and checksum.");
        check(!input.url, "Runtime inputs are retained authorized bindings, not arbitrary fetch URLs.");
      }
      const limits = request.limits;
      check(limits && Number.isSafeInteger(limits.maxMilliseconds) && limits.maxMilliseconds > 0 && limits.maxMilliseconds <= 900000
        && Number.isSafeInteger(limits.maxInputBytes) && limits.maxInputBytes > 0 && limits.maxInputBytes <= 1024 ** 3
        && Number.isSafeInteger(limits.maxRequests) && limits.maxRequests >= 0 && limits.maxRequests <= 100, "Set finite runtime, byte and request limits.");
      check(description.runtime !== "local" || limits.maxRequests === 0, "Local optional adapters must declare zero provider requests.");
      check(await authorize(structuredClone(request)), "Current input and execution authorization is required.");
      check(await qualify(structuredClone(request)), "The trusted host must qualify this exact adapter, components and recipe; caller declarations do not grant execution.");
      check(!disposed && !signal?.aborted, "Execution was cancelled before dispatch.");
      const controller = new AbortController(), id = crypto.randomUUID();
      const record = {id, adapterId: request.adapterId, controller, state: "running", cancellationStarted: false};
      active.set(id, record);
      let timer, rejectAbort;
      const finalize = () => {clearTimeout(timer);signal?.removeEventListener("abort", abort);active.delete(id);};
      const cancel = () => {
        if (record.cancellationStarted) return;record.cancellationStarted = true;record.state = "cancellation-pending";
        rejectAbort(controller.signal.reason instanceof Error ? controller.signal.reason : Error("Optional execution was cancelled; cleanup remains tracked until acknowledged."));
        if (typeof adapter.cancel === "function") Promise.resolve().then(() => adapter.cancel({executionId: id, reason: String(controller.signal.reason ?? "cancelled")}))
          .then(receipt => {if (receipt?.cleaned === true) finalize();else record.cleanupError = "The adapter has not acknowledged resource cleanup.";}, error => {record.cleanupError = String(error?.message ?? "Adapter cleanup failed").slice(0, 500);});
      };
      const abort = () => controller.abort(Error("Optional execution was cancelled; cleanup remains tracked until acknowledged."));
      const cancelled = new Promise((_, reject) => {rejectAbort = reject;});
      controller.signal.addEventListener("abort", cancel, {once: true});signal?.addEventListener("abort", abort, {once: true});
      timer = setTimeout(() => controller.abort(Error("The optional runtime reached its execution limit; cleanup remains tracked until acknowledged.")), limits.maxMilliseconds);
      // Settling run is the adapter's cleanup contract. A timeout alone is not
      // proof that an external process or managed job has stopped.
      const execution = Promise.resolve().then(() => adapter.run(structuredClone(request), {signal: controller.signal, executionId: id}));
      execution.then(finalize, finalize);
      return retainedResult(await Promise.race([execution, cancelled]));
    },
    dispose() {disposed = true;for (const record of active.values()) record.controller.abort(Error("Optional runtime disposed; resource cleanup is still tracked."));return report();}
  };
}
