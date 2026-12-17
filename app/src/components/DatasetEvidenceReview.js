import {ANALYSIS_EVIDENCE_PROPERTY, RETAINED_EVIDENCE_PACKAGE_PROPERTY, validateRetainedEvidencePackages, verifyAnalysisEvidence, createAnalysisEvidence, analysisEvidenceCoverage, analysisTaskState, appendAnalysisReview, pauseAnalysisEvidence, resumeAnalysisEvidence} from "../lib/analysisEvidence.js";
import {FIELD_MEDIA_PROPERTY, validateFieldMediaEvidence, createFieldMediaEvidence, createFieldMediaItem, importFieldMediaPackage, fieldMediaShareReadiness} from "../lib/fieldMediaEvidence.js";
import {cameraSha256} from "../lib/cameraEvidence.js";
import {exportScientificEvidencePackage} from "../lib/scientificEvidencePackage.js";
import {RetainedEvidencePackages} from "./RetainedEvidencePackages.js";
import {FieldObservationReview} from "./FieldObservationReview.js";
import {readRetainedArchiveEvidence} from "../lib/retainedEvidenceAccess.js";

/** Shared retained evidence beside Catalog metadata; optional engines never start on inspection. */
export function DatasetEvidenceReview({adapter, dataset, accountId = null, download = downloadBlob}) {
  const root = node("section"); root.className = "dataset-evidence-review"; root.setAttribute("aria-label", "Analysis and field evidence");
  const status = node("p", "Load retained coverage and media observations, or open an evidence file from this device."); status.setAttribute("role", "status");
  const body = node("div"), load = button("Inspect analysis and field evidence", () => act(loadRecord));
  root.append(node("h2", "Analysis and field evidence"), status, load, body);
  let record = null, analysis = null, field = null, retained = null, reviewerId = null, busy = false, dirty = false, disposed = false, uncertain = false, packagePanel = null, fieldEditor = null;
  let files = new Map(); const urls = new Set(), controller = new AbortController();
  let fieldBusy = false, packageBusy = false;
  let selectedMediaId = null;
  let fieldReferenceOnlyIds = [];
  root.ready = Promise.resolve(); root.hasUnsavedChanges = () => dirty; root.shouldBlockNavigation = () => dirty || busy || fieldBusy || packageBusy;
  root.load = () => act(loadRecord);
  root.dispose = () => {disposed = true; controller.abort(); packagePanel?.dispose(); fieldEditor?.dispose(); for (const url of urls) URL.revokeObjectURL(url); urls.clear(); files.clear(); body.replaceChildren();};
  return root;

  async function current() {
    if (disposed) return false;
    const selected = typeof adapter.organizationProvider === "function" ? await adapter.organizationProvider() : adapter.selectedOrganizationId;
    if (disposed) return false;
    if (accountId && selected !== accountId) {root.dispose(); status.textContent = "The account changed. Reopen this resource before editing evidence."; return false;}
    return true;
  }
  function writable() {return record?.canEdit === true && !uncertain;}
  function lock() {
    load.disabled = busy || fieldBusy || packageBusy || disposed;
    for (const control of body.querySelectorAll("button,input,select,textarea")) control.disabled = busy || fieldBusy || packageBusy || disposed || control.dataset.write === "true" && !writable();
  }
  function act(operation) {
    if (busy || disposed) return;
    root.ready = (async () => {
      busy = true; lock();
      try {if (await current()) await operation();}
      catch (error) {if (!disposed) status.textContent = `${error?.message || "The operation could not finish."} Your current evidence is retained.`;}
      finally {busy = false; if (!disposed) lock();}
    })(); return root.ready;
  }
  async function loadRecord() {
    const loaded = await adapter.getDatasetKnowledge(dataset.id); if (!await current()) return;
    if (dirty) {status.textContent = "Export your draft before discarding it to load another saved revision."; return;}
    record = loaded;
    const assertions = loaded.document.metadata.normalized;
    const get = property => {const matches = assertions.filter(item => item.subject === "resource" && item.property === property); if (matches.length > 1) throw Error("Duplicate evidence records are not supported."); return matches[0]?.value;};
    const storedAnalysis = get(ANALYSIS_EVIDENCE_PROPERTY), storedField = get(FIELD_MEDIA_PROPERTY);
    analysis = storedAnalysis ? await verifyAnalysisEvidence(storedAnalysis) : null; field = storedField ? validateFieldMediaEvidence(storedField) : null;
    const storedPackages = get(RETAINED_EVIDENCE_PACKAGE_PROPERTY); retained = storedPackages ? validateRetainedEvidencePackages(storedPackages) : null;
    if (loaded.canEdit && adapter.getSession) {const session = await adapter.getSession(); if (!await current()) return; reviewerId = session.userId;}
    uncertain = false; render(); status.textContent = `Evidence inspected · metadata revision ${record.version}. No jobs or provider reads were started.`;
  }
  function render() {
    packagePanel?.dispose(); packagePanel = null;
    fieldEditor?.dispose(); fieldEditor = null;
    body.replaceChildren();
    const imported = input("file", "Evidence inventory or field package"); imported.accept = ".json,.zip";
    body.append(label("Evidence inventory or field package", imported), write(button("Open evidence file", () => act(async () => {
      const file = imported.files?.[0]; if (!file) throw Error("Choose an evidence file.");
      if (/\.zip$/i.test(file.name)) {
        const result = await importFieldMediaPackage(file); if (!await current()) return;
        field = result.evidence; files = result.files instanceof Map ? result.files : new Map(Object.entries(result.files));
        fieldReferenceOnlyIds = result.referenceOnlyIds ?? [];
      } else {
        if (file.size > 32768) throw Error("Catalog receipts are limited to 32 KiB; retain larger packages separately.");
        const value = JSON.parse(await file.text());
        if (Object.hasOwn(value, "analysis") && Object.hasOwn(value, "field")) {
          const nextAnalysis = value.analysis ? await verifyAnalysisEvidence(value.analysis) : null;
          const nextField = value.field ? validateFieldMediaEvidence(value.field) : null;
          const nextRetained = value.retained ? validateRetainedEvidencePackages(value.retained) : null;
          if (!await current()) return;
          analysis = nextAnalysis; field = nextField; retained = nextRetained;
          dirty = true; render(); status.textContent = "Retained evidence receipt reopened. Local media can be reopened from its separate package."; return;
        }
        const next = value.kind === "analysis-evidence" ? await verifyAnalysisEvidence(value) : value.recipe ? await createAnalysisEvidence(value) : validateFieldMediaEvidence(value);
        if (!await current()) return;
        if (next.kind === "analysis-evidence") analysis = next; else field = next;
      }
      dirty = true; render(); status.textContent = "Evidence opened as a draft. Local files remain on this device until deliberately registered.";
    }))));
    const local = input("file", "Local field media"); local.multiple = true; local.accept = "image/*,audio/*,video/*,.gpx,.csv,.json";
    body.append(label("Local field media", local), button("Add local media", () => act(async () => {
      const selected = [...local.files]; if (!selected.length || selected.length > 24 || selected.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 * 1024) throw Error("Select 1–24 local files totalling at most 64 MiB.");
      const additions = [], staged = new Map(files);
      for (const file of selected) {
        const hash = await cameraSha256(file), id = `local-${hash.slice(0, 24)}`;
        const kind = file.type.startsWith("image/") ? "photo" : file.type.startsWith("video/") ? "video" : file.type.startsWith("audio/") ? "audio" : /\.gpx$/i.test(file.name) ? "gps_track" : "observation_table";
        const mimeType = file.type || (kind === "gps_track" ? "application/gpx+xml" : /\.csv$/i.test(file.name) ? "text/csv" : "application/json");
        if (!field?.items.some(item => item.id === id) && !additions.some(item => item.id === id)) additions.push(createFieldMediaItem({id, kind, path: `media/${id}.${file.name.split(".").at(-1).toLowerCase()}`, mimeType, sizeBytes: file.size, sha256: hash}));
        staged.set(id, file);
      }
      const next = createFieldMediaEvidence({items: [...(field?.items ?? []), ...additions], observations: field?.observations ?? [], links: field?.links ?? []});
      if (!await current()) return;
      field = next; files = staged; dirty = true; render(); status.textContent = "Local originals retained on this device. Dates, positioning, effort and rights remain unknown unless supplied in an inventory. Export a package to keep them.";
    })));
    if (analysis) renderAnalysis();
    if (field) renderMedia();
    if (analysis || field || retained) {
      body.append(write(button("Save evidence metadata", () => act(async () => {
        if (!writable()) throw Error("Current metadata edit permission is required.");
        if (field?.items.some(item => (!item.pin.datasetId || !item.pin.datasetVersionId) && !item.pin.archiveBinding)) throw Error("Register local originals and derivatives, or preserve them through Archive folders, before saving Catalog references. A local package can be exported now.");
        const document = structuredClone(record.document), properties = [ANALYSIS_EVIDENCE_PROPERTY, FIELD_MEDIA_PROPERTY, RETAINED_EVIDENCE_PACKAGE_PROPERTY];
        document.metadata.normalized = document.metadata.normalized.filter(item => !properties.includes(item.property));
        for (const [property, value] of [[ANALYSIS_EVIDENCE_PROPERTY, analysis], [FIELD_MEDIA_PROPERTY, field], [RETAINED_EVIDENCE_PACKAGE_PROPERTY, retained]]) if (value) document.metadata.normalized.push({subject: "resource", property, value, provenance: "derived"});
        try {
          const saved = await adapter.saveDatasetKnowledge(dataset.id, {expectedVersion: record.version, document}); if (!await current()) return;
          record = saved; dirty = false; uncertain = false;
          analysis = saved.document.metadata.normalized.find(item => item.property === ANALYSIS_EVIDENCE_PROPERTY)?.value ?? null;
          field = saved.document.metadata.normalized.find(item => item.property === FIELD_MEDIA_PROPERTY)?.value ?? null;
          retained = saved.document.metadata.normalized.find(item => item.property === RETAINED_EVIDENCE_PACKAGE_PROPERTY)?.value ?? null;
          render(); status.textContent = `Evidence saved · metadata revision ${saved.version}.`;
        } catch {uncertain = true; render(); throw Error("Save could not be confirmed. Export your draft, discard it and reload the stored revision before another save.");}
      }))), button("Download evidence receipt", () => act(async () => download(new Blob([JSON.stringify({analysis, field, retained}, null, 2)], {type: "application/json"}), "analysis-and-field-evidence.json"))));
      if (dirty) body.append(button("Discard draft and reload evidence", () => {dirty = false; uncertain = false; return act(loadRecord);}));
    }
    if (analysis || retained) {
      packagePanel = RetainedEvidencePackages({adapter, analysisEvidence: analysis, retainedPackages: retained, knowledgeVersion: record.version,
        canEdit: writable(), download, onBusyChange: value => {packageBusy = value; lock();}, assertScope: async () => {if (!await current()) throw Error("The account or evidence view changed.");},
        onRollover: result => act(async () => {analysis = result.successor; retained = result.retainedPackages; dirty = true; render(); status.textContent = "Successor prepared. Save evidence metadata to retain the predecessor and new batch in one revision.";})});
      body.append(packagePanel);
    }
    lock();
  }
  function renderAnalysis() {
    const section = node("section"); section.append(node("h3", "Processing coverage and review"));
    const coverage = analysisEvidenceCoverage(analysis), run = analysis.runs.find(item => item.id === analysis.activeRunId);
    const details = node("details"); details.append(node("summary", "Coverage denominators and retained receipts"), node("pre", JSON.stringify(coverage, null, 2))); details.querySelector("pre").style.whiteSpace = "pre-wrap"; section.append(details);
    const reason = input("text", "Pause or resume reason"); reason.maxLength = 1000;
    section.append(label("Reason", reason));
    for (const [title, operation] of [["Pause run", pauseAnalysisEvidence], ["Resume run", resumeAnalysisEvidence]]) section.append(write(button(title, () => act(async () => {
      analysis = operation(analysis, {reason: reason.value.trim(), asOf: new Date().toISOString()}); dirty = true; render(); status.textContent = "Run control recorded in the draft. Existing running jobs must be reconciled before dispatching more work.";
    }))));
    for (const task of run.tasks) {
      const state = analysisTaskState(analysis, task.id), row = node("section");
      row.append(node("h4", `${task.kind} · ${task.key}`), node("p", `Input: ${state.acquisition} · processing: ${state.execution} · review: ${state.review}`));
      const choice = node("select"); choice.setAttribute("aria-label", `Review state for ${task.key}`);
      for (const value of ["reviewed", "rejected", "unresolved"]) {const option = node("option", value); option.value = value; choice.append(option);}
      const explanation = input("text", `Review reason for ${task.key}`); explanation.maxLength = 1000;
      row.append(label("Review decision", choice), label("Reason", explanation), write(button(`Record decision for ${task.key}`, () => act(async () => {
        if (!reviewerId) throw Error("A signed-in reviewer is required.");
        analysis = appendAnalysisReview(analysis, {taskId: task.id, state: choice.value, reason: explanation.value.trim(), asOf: new Date().toISOString(), reviewerId}); dirty = true; render();
      })))); section.append(row);
    }
    body.append(section);
    const assetsInput = input("file", "Scientific checkpoint files"); assetsInput.multiple = true;
    body.append(label("Scientific files to retain with this checkpoint", assetsInput), button("Export scientific checkpoint", () => act(async () => {
      const selected = [...assetsInput.files]; if (!selected.length || selected.length > 48 || selected.reduce((sum, file) => sum + file.size, 0) > 64 * 1024 * 1024) throw Error("Choose 1–48 scientific files totalling at most 64 MiB.");
      const assets = selected.map((file, index) => {
        const extension = file.name.split(".").at(-1).toLowerCase(), kind = ["tif", "tiff"].includes(extension) ? "raster" : ["geojson", "parquet", "gpkg"].includes(extension) ? "vector" : ["png", "jpg", "jpeg", "webp"].includes(extension) ? "image" : "document";
        return {id: `asset-${index + 1}`, path: `data/asset-${index + 1}.${/^[a-z0-9]{1,12}$/.test(extension) ? extension : "bin"}`, kind, mediaType: file.type || "application/octet-stream", bytes: file,
          source: {filename: file.name}, metadata: {crs: null, verticalDatum: null, units: null, nodata: null, observedAt: null}};
      });
      const blob = await exportScientificEvidencePackage({title: dataset.name || "Retained analysis evidence", scope: {datasetId: dataset.id, knowledgeVersion: record.version}, assets, analysisEvidence: analysis});
      if (await current()) download(blob, "scientific-evidence.zip");
    })));
  }
  function renderMedia() {
    const section = node("section"); section.append(node("h3", "Field originals and observations"), node("p", `${field.items.length} retained media references · ${field.observations.length} source, proposal and review events.`));
    for (const item of field.items) {
      const card = node("section"); card.append(node("h4", `${item.kind} · ${item.id}`), node("p", `Custody: ${item.custody} · capture time: ${item.capture.observedAt ?? "unknown"} · positioning: ${item.capture.position ? "recorded with declared accuracy" : "unknown"} · effort: ${item.capture.samplingEffort ? "recorded" : "unknown"}`));
      const readiness = fieldMediaShareReadiness(field, {mediaIds: [item.id]});
      card.append(node("p", readiness.allowed ? "The recorded disclosure review permits this derivative to be considered for sharing. Resource permissions still apply." : "Sharing review is incomplete."));
      if (!readiness.allowed) {
        const blockers = node("ul"); for (const issue of readiness.items[0].blockers) blockers.append(node("li", issue)); card.append(blockers);
      }
      if (files.has(item.id) && ["photo", "video", "audio"].includes(item.kind)) {
        card.append(button(`Inspect media ${item.id}`, () => act(async () => {
          const file = files.get(item.id), blob = file instanceof Blob ? file : new Blob([file], {type: item.mimeType});
          if (await cameraSha256(blob) !== item.pin.sha256) throw Error("The local file differs from its media pin.");
          if (!await current()) return;
          const url = URL.createObjectURL(blob); urls.add(url); const preview = node(item.kind === "photo" ? "img" : item.kind);
          preview.src = url; preview.style.maxWidth = "100%"; if (item.kind === "photo") preview.alt = `Retained field photo ${item.id}`; else preview.controls = true;
          card.querySelector("img,video,audio")?.remove(); card.append(preview);
        })));
      }
      if (item.pin.archiveBinding && typeof adapter.archiveUploads === "function") card.append(button("Load retained media", () => act(async () => {
        const blob = await readRetainedArchiveEvidence({adapter, binding: item.pin.archiveBinding, signal: controller.signal, maxBytes: 64 * 1024 * 1024,
          assertScope: async () => {if (!await current()) throw Error("The account or evidence view changed.");}});
        if (!await current()) return;
        files.set(item.id, new Blob([await blob.arrayBuffer()], {type: item.mimeType})); render(); status.textContent = "The exact retained media version is verified and available for inspection.";
      })));
      section.append(card);
    }
    if (field.items.length) {
      fieldEditor = FieldObservationReview({evidence: field, files, referenceOnlyIds: fieldReferenceOnlyIds, reviewerId, initialMediaId: selectedMediaId, canEdit: writable, download, onBusyChange: value => {fieldBusy = value; lock();},
        onChange: (next, nextFiles) => {selectedMediaId = fieldEditor.selectedMediaId(); return act(async () => {if (!await current()) return; field = validateFieldMediaEvidence(next); files = nextFiles; dirty = true; render(); status.textContent = "Field observation draft updated. Export a private package or save its authorized retained references.";});}});
      section.append(fieldEditor);
    }
    body.append(section);
  }
}
function node(tag, text = "") {const element = document.createElement(tag); element.textContent = text; return element;}
function button(text, action) {const element = node("button", text); element.type = "button"; element.onclick = action; return element;}
function input(type, name) {const element = node("input"); element.type = type; element.setAttribute("aria-label", name); return element;}
function label(text, control) {const element = node("label", text); element.style.display = "block"; control.style.display = "block"; control.style.maxWidth = "100%"; element.append(control); return element;}
function write(element) {element.dataset.write = "true"; return element;}
function downloadBlob(blob, filename) {const url = URL.createObjectURL(blob), link = node("a"); link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);}
