import {parseIntakeSeeds, validateIntakeInventory} from "../lib/sourceIntake.js";
import {layerHref} from "../lib/applicationRoutes.js";

const el = (tag, text = "") => {const node = document.createElement(tag); node.textContent = text; return node;};

export function SourceIntake({adapter, projects = [], organization}) {
  if (!["startSourceIntake", "getSourceIntake", "listSourceIntakes", "resumeSourceIntake", "cancelSourceIntake"].every(key => typeof adapter[key] === "function")) return null;
  const eligible = projects.filter(project => project.status === "active" && (organization?.callerRole === "admin" || ["owner", "editor"].includes(project.callerRole)));
  if (!eligible.length) return null;
  const root = el("details"); root.className = "catalog-source-registration source-intake";
  root.append(el("summary", "Intake a source batch"), el("p", "Keep references and original records in an existing data library. ArcGIS layer URLs and qualified WFS records use deterministic inspection. Other sources need a typed source definition. No map or study area is required."));
  const form = el("form"), library = el("select"), action = el("select"), text = el("textarea"), files = el("input");
  for (const project of eligible) {const option = el("option", project.name); option.value = project.id; library.append(option);}
  for (const [value, title] of [["register_references", "Register references"], ["inspect", "Inspect only"], ["register_with_capture", "Register with explicit capture authority"]]) {const option = el("option", title); option.value = value; action.append(option);}
  text.rows = 8; text.maxLength = 65536; text.placeholder = "One ArcGIS layer URL per line, CSV records, or JSON seeds";
  files.type = "file"; files.multiple = true; files.accept = ".json,.csv,application/json,text/csv";
  const field = (label, control) => {const node = el("label", label + " "); node.append(control); control.setAttribute("aria-label", label); form.append(node);};
  field("Data library", library); field("Intake action", action); field("Source records", text); field("JSON or CSV registers", files);
  form.append(el("p", "A batch has at most 50 records and a 64 KiB request. CSV uses input_id, url and optionally source_type/collection_ref for WFS. JSON can supply registration, inspection, dataset_id and accepted capture estimates. Capture requires explicit rights and a valid estimate for each record; missing authority remains unfinished."));
  const start = el("button", "Start batch"); start.type = "submit"; form.append(start);
  const status = el("p"); status.setAttribute("role", "status");
  const run = el("input"); run.maxLength = 36; run.setAttribute("aria-label", "Intake run ID");
  const load = el("button", "Read run"), refresh = el("button", "Refresh status"), resume = el("button", "Resume unfinished work"), cancel = el("button", "Stop new work"), recent = el("button", "List recent batches"), reset = el("button", "New batch");
  const controls = el("div"); controls.append(run, load, refresh, resume, cancel, recent, reset);
  const output = el("div"), recentResults = el("div"); root.append(form, status, controls, recentResults, output);
  let disposed = false, busy = false, frozen = null, generation = 0;
  const setBusy = value => {busy = value; for (const button of [start, load, refresh, resume, cancel, recent, reset]) button.disabled = value; run.disabled = value; for (const button of recentResults.querySelectorAll("button")) button.disabled = value; for (const input of [library, action, text, files]) input.disabled = value || Boolean(frozen);};
  const render = value => {
    run.value = value.run_id; output.replaceChildren();
    output.append(el("p", `Batch ${value.run_id}: ${value.state}. ${value.result.complete ? "All requested rows completed." : "Some required work remains unfinished."}`));
    if (value.lease_expired) output.append(el("p", "The worker lease expired. Resume can reuse committed rows and child jobs within the remaining budget."));
    if (!value.result.complete && !value.resumable && value.state !== "running") output.append(el("p", "Correct unresolved inputs or define a new finite batch for work beyond the original limits. Existing Dataset and capture IDs can be reused."));
    if (value.dispatch_uncertain) output.append(el("p", "Worker delivery is uncertain. Read status, then explicitly resume the same run if needed."));
    for (const item of value.result.items) {
      const row = el("article"); row.append(el("h4", `${item.register_id} / ${item.input_id}: ${item.state}`));
      if (item.dataset_id) {const link = el("a", "Inspect registered Dataset"); link.href = layerHref(item.dataset_id, {adapterKind: adapter.kind}); row.append(link);}
      if (item.inspection_job_id) row.append(el("p", `Inspection ${item.inspection_job_id}: ${item.inspection_state}`));
      if (item.capture_job_id) row.append(el("p", `Capture ${item.capture_job_id}: ${item.capture_state}`));
      if (item.data_mode === "live_unpinned") row.append(el("p", "Source is a live, unpinned reference."));
      if (item.error_code) row.append(el("p", `Unfinished: ${item.error_code}`));
      output.append(row);
    }
    output.append(el("p", `Reserved: ${value.usage.operations}/${value.limits.operations} operations, ${value.usage.worker_seconds}/${value.limits.worker_seconds} worker seconds, ${value.usage.provider_requests}/${value.limits.provider_requests} provider requests. Actual service costs are unknown.`));
    for (const note of value.limitations) output.append(el("p", note));
    refresh.hidden = false; resume.hidden = !value.resumable; cancel.hidden = value.result.complete || value.state === "cancelled";
  };
  async function perform(operation) {
    if (busy || disposed) return;
    const ticket = ++generation; setBusy(true); status.textContent = "Working…";
    try {const value = await operation(); if (disposed || ticket !== generation) return; if (value) render(value); status.textContent = "Progress is retained. Refresh and resume are explicit actions.";}
    catch {if (!disposed && ticket === generation) status.textContent = "The operation could not complete. The run ID and submitted batch are retained here; read its status before retrying. Current account access and configured workers are required.";}
    finally {if (!disposed && ticket === generation) setBusy(false);}
  }
  form.addEventListener("submit", event => {event.preventDefault(); void perform(async () => {
    if (!frozen) {
      let seeds = parseIntakeSeeds(text.value);
      let index = 0;
      for (const file of files.files ?? []) {if (++index > 50 || file.size > 65536) throw new Error("Register limit exceeded."); const registerId = `file:${index}:${file.name.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 100)}`; seeds.push(...parseIntakeSeeds(await file.text(), {registerId, format: file.name.toLowerCase().endsWith(".csv") ? "csv" : "json"}));}
      validateIntakeInventory(seeds);
      frozen = {request_id: crypto.randomUUID(), access_container_id: library.value, action: action.value, seeds};
      run.value = frozen.request_id;
    }
    return adapter.startSourceIntake(frozen);
  });});
  const read = () => adapter.getSourceIntake(library.value, run.value.trim());
  load.addEventListener("click", () => void perform(read)); refresh.addEventListener("click", () => void perform(read));
  resume.addEventListener("click", () => void perform(() => adapter.resumeSourceIntake(library.value, run.value.trim())));
  cancel.addEventListener("click", () => void perform(() => adapter.cancelSourceIntake(library.value, run.value.trim())));
  recent.addEventListener("click", () => void perform(async () => {const rows = await adapter.listSourceIntakes(library.value); if (disposed) return; recentResults.replaceChildren(); for (const row of rows) {const button = el("button", `${row.created_at} · ${row.state} · ${row.item_count} records`); button.addEventListener("click", () => {run.value = row.run_id; void perform(read);}); recentResults.append(button);} return null;}));
  reset.addEventListener("click", () => {frozen = null; run.value = ""; output.replaceChildren(); setBusy(false); status.textContent = "Ready for a new finite batch.";});
  refresh.hidden = resume.hidden = cancel.hidden = true;
  root.shouldBlockNavigation = () => Boolean(busy);
  root.dispose = () => {disposed = true; generation++;}; return root;
}
