import {
  CAMERA_EVIDENCE_PROPERTY, validateCameraEvidence, verifyCameraEvidence, createCameraEvidence,
  startCameraRun, importSpeciesNetPredictions, appendCameraReview,
  cameraEvidenceCoverage, pendingCameraImages, setCameraInputState
} from "../lib/cameraEvidence.js";
import {exportCameraEvidencePackage, importCameraEvidencePackage} from "../lib/cameraEvidencePackage.js";

// Evidence is ordinary versioned resource knowledge. Media permissions remain independent.
export function CameraEvidenceReview({adapter, dataset, accountId = null, download = downloadBlob}) {
  const root = el("section"); root.className = "camera-evidence-review";
  root.setAttribute("aria-label", "Camera-trap evidence");
  const status = el("p", "Inspect a saved inventory or import a bounded camera-trap evidence file. Opening this section starts no processing.");
  status.setAttribute("role", "status");
  const body = el("div"), inspect = button("Inspect camera-trap evidence", load);
  root.append(el("h2", "Camera-trap evidence"), status, inspect, body);
  let record = null, evidence = null, userId = null, dirty = false, busy = false, disposed = false, uncertain = false;
  let media = new Map(); const objectUrls = new Set();
  root.dispose = () => {disposed = true; for (const url of objectUrls) URL.revokeObjectURL(url); objectUrls.clear(); media.clear(); body.replaceChildren();};
  root.hasUnsavedChanges = () => dirty;
  root.shouldBlockNavigation = () => busy || dirty;
  root.load = load;
  root.ready = Promise.resolve();
  return root;

  async function current() {
    if (disposed) return false;
    const selected = typeof adapter.organizationProvider === "function" ? await adapter.organizationProvider() : adapter.selectedOrganizationId;
    if (disposed) return false;
    if (accountId && selected !== accountId) {
      root.dispose(); status.textContent = "The selected account changed. Reopen this resource before continuing."; return false;
    }
    return true;
  }
  function editAllowed() {return record?.canEdit === true && typeof adapter.saveDatasetKnowledge === "function" && !uncertain;}
  function lock() {
    inspect.disabled = busy || disposed;
    for (const control of body.querySelectorAll("button,input,select,textarea")) {
      control.disabled = busy || disposed || (control.dataset.edit === "true" && !editAllowed());
    }
  }
  function action(operation) {
    if (busy || disposed) return;
    root.ready = (async () => {
      busy = true; lock();
      try {if (await current()) await operation();}
      catch (error) {if (!disposed) status.textContent = `${error?.message || "The action could not finish."} Your draft is retained.`;}
      finally {busy = false; if (!disposed) lock();}
    })();
    return root.ready;
  }
  function load() {return action(async () => {
    const loaded = await adapter.getDatasetKnowledge(dataset.id);
    if (!await current()) return;
    const assertions = loaded.document.metadata.normalized.filter(item => item.subject === "resource" && item.property === CAMERA_EVIDENCE_PROPERTY);
    if (assertions.length > 1) throw Error("More than one camera inventory is recorded.");
    const stored = assertions.length ? await verifyCameraEvidence(assertions[0].value) : null;
    if (dirty && JSON.stringify(stored) !== JSON.stringify(evidence)) {
      uncertain = true; status.textContent = "Your draft differs from the saved revision. Export it before discarding and reloading.";
      render(); return;
    }
    record = loaded; evidence = stored; dirty = false; uncertain = false;
    if (loaded.canEdit && adapter.getSession) {
      const session = await adapter.getSession(); if (!await current()) return;
      userId = session.userId;
    }
    render(); status.textContent = evidence ? `Saved inventory loaded · metadata revision ${loaded.version}.` : "No camera inventory is saved. Import an inventory with exact retained media-version references.";
  });}
  function render() {
    body.replaceChildren();
    const importFile = fileInput("Camera inventory or evidence package", ".json,.zip,application/json,application/zip");
    const importButton = editable(button("Import camera inventory", () => action(async () => {
      const file = importFile.files?.[0]; if (!file) throw Error("Choose an inventory JSON or evidence ZIP first.");
      if (file.size > 110 * 1024 * 1024) throw Error("The evidence package exceeds the 110 MiB limit.");
      let next, nextMedia = new Map();
      if (/\.zip$/i.test(file.name)) {
        const result = await importCameraEvidencePackage(file);
        if (result.manifest.visibility === "public") throw Error("Public showcase packages are read-only. Import the private evidence package to continue a review.");
        next = result.evidence; nextMedia = result.media;
      }
      else {
        if (file.size > 32768) throw Error("The inventory JSON exceeds 32 KiB.");
        const input = JSON.parse(await file.text());
        next = input.input ? await verifyCameraEvidence(input) : await createCameraEvidence(input);
      }
      if (!await current()) return;
      evidence = next; media = nextMedia; dirty = true; render(); status.textContent = "Inventory imported into a draft. Save a revision to retain it in Catalog.";
    })));
    body.append(field("Inventory file", importFile), importButton);
    if (!evidence) {lock(); return;}
    const run = evidence.runs.find(value => value.id === evidence.activeRunId);
    const coverage = cameraEvidenceCoverage(evidence);
    const report = el("p", `Images: ${coverage.input.total} · unavailable: ${coverage.input.unavailable} · not acquired: ${coverage.input.notAcquired} · completed: ${coverage.processing.completed} · unfinished: ${coverage.processing.unfinished} · failed: ${coverage.processing.failed} · reviewed: ${coverage.review.reviewed} · unresolved: ${coverage.review.unresolved}.`);
    report.setAttribute("aria-label", "Evidence coverage");
    body.append(report, el("p", "Counts describe this frozen sample. Missing survey effort and locations remain unknown. Non-detection does not establish absence."));
    const version = el("input"); version.value = run?.recipe?.modelVersion || "imported-predictions";
    version.setAttribute("aria-label", "SpeciesNet model release"); version.maxLength = 120; version.dataset.edit = "true";
    body.append(field("SpeciesNet model release", version), editable(button("Start review run", () => action(async () => {
      const next = await startCameraRun(evidence, {recipe: {name: "SpeciesNet prediction import", version: "1", model: "SpeciesNet", modelVersion: version.value.trim(), parameters: {}}});
      if (!await current()) return;
      evidence = next; dirty = true; render(); status.textContent = "Review run ready. This action does not launch inference.";
    }))));
    if (run) {
      const predictionFile = fileInput("SpeciesNet predictions", ".json,application/json");
      body.append(field("Prediction file", predictionFile), editable(button("Import SpeciesNet predictions", () => action(async () => {
        const file = predictionFile.files?.[0]; if (!file || file.size > 32768) throw Error("Choose a SpeciesNet JSON file of at most 32 KiB.");
        const next = await importSpeciesNetPredictions(evidence, run.id, JSON.parse(await file.text()));
        if (!await current()) return;
        evidence = next; dirty = true; render(); status.textContent = "Predictions imported. Source annotations and analyst decisions remain separate.";
      }))), button("Resume unfinished review", () => action(async () => {
        const pending = pendingCameraImages(evidence, run.id);
        status.textContent = `${pending.length} unfinished images remain. Completed predictions are retained; import results only for unfinished images.`;
      })));
    }
    const photos = fileInput("Local photo files", "image/jpeg,image/png"); photos.multiple = true;
    body.append(field("Local photo files", photos), button("Load selected photos", () => action(async () => {
      const files = [...photos.files]; if (files.length > 24 || files.reduce((sum, file) => sum + file.size, 0) > 100 * 1024 * 1024) throw Error("Choose at most 24 photos totalling at most 100 MiB.");
      const staged = new Map(media);
      for (const file of files) {
        const matches = evidence.input.images.filter(image => image.path === (file.webkitRelativePath || file.name) || image.path.split("/").at(-1) === file.name);
        if (matches.length !== 1) throw Error("Each photo must match one unique inventory path.");
        const bytes = new Uint8Array(await file.arrayBuffer());
        if (await sha256(bytes) !== matches[0].sha256) throw Error(`Photo checksum differs: ${file.name}`);
        staged.set(matches[0].id, bytes);
      }
      if (!await current()) return;
      media = staged; render(); status.textContent = "Selected photos verified against the inventory. Originals are kept on this device until you deliberately register them.";
    })));
    for (const image of evidence.input.images) {
      const card = el("section"); card.style.borderTop = "1px solid currentColor"; card.style.paddingBlock = "0.75rem";
      card.append(el("h3", image.id), el("p", `Source sequence labels: ${(image.sourceLabels || []).join(", ") || "unknown"}. These may describe the sequence rather than this frame.`));
      const prediction = run?.predictions.find(item => item.imageId === image.id);
      const details = el("details"); details.append(el("summary", "Original model output"), el("pre", prediction ? JSON.stringify(prediction.raw, null, 2) : "Not processed."));
      details.style.overflowWrap = "anywhere"; details.querySelector("pre").style.whiteSpace = "pre-wrap"; card.append(details);
      if (media.has(image.id)) card.append(button("Inspect photo", () => action(async () => {
        const bytes = media.get(image.id); const blob = bytes instanceof Blob ? bytes : new Blob([bytes], {type: image.mimeType});
        const url = URL.createObjectURL(blob); objectUrls.add(url);
        const preview = el("img"); preview.src = url; preview.alt = `Camera-trap frame ${image.id}`; preview.style.maxWidth = "100%";
        card.querySelector("img")?.remove(); card.append(preview);
      })));
      const availability = select("Input availability", [["available", "Available"], ["unavailable", "Unavailable"], ["not-acquired", "Not acquired"]]);
      availability.dataset.edit = "true"; availability.value = (evidence.inputStates ?? []).find(item => item.imageId === image.id)?.state || "available";
      availability.onchange = () => action(async () => {
        if (!editAllowed()) return;
        evidence = setCameraInputState(evidence, {imageId: image.id, state: availability.value, reason: "Analyst availability update"}); dirty = true; render();
      });
      card.append(field(`Input availability for ${image.id}`, availability));
      if (image.mediaDatasetId && ["getCatalogDataset", "listDatasetVersions", "requestDatasetDownload"].every(key => typeof adapter[key] === "function")) {
        card.append(button("Load saved photo", () => action(async () => {
          const photoDataset = await adapter.getCatalogDataset(image.mediaDatasetId);
          if (!await current()) return;
          if (!photoDataset.capabilities?.download) throw Error("Download permission is required for this photo.");
          const versions = await adapter.listDatasetVersions(photoDataset.projectId, photoDataset.id, {limit: 100});
          const version = versions.find(item => item.id === image.mediaVersionId);
          const object = version?.objects?.find(item => item.role === "original" && item.checksumSha256 === image.sha256 && item.sizeBytes === image.sizeBytes);
          if (!object || image.sizeBytes > 12 * 1024 * 1024) throw Error("The exact original photo was not found within the supported version and byte limits.");
          if (!await current()) return;
          const ticket = await adapter.requestDatasetDownload(photoDataset.projectId, photoDataset.id, version.id, object.id);
          if (!await current()) return;
          const address = new URL(ticket.url);
          if (address.protocol !== "https:" || Date.parse(ticket.expiresAt) <= Date.now()) throw Error("The photo download ticket is invalid or expired.");
          const response = await fetch(address.href, {credentials: "omit", redirect: "error"});
          if (!response.ok || !response.body?.getReader()) throw Error("The original photo could not be read.");
          const reader = response.body.getReader(); const chunks = []; let total = 0;
          try {while (true) {const {done, value} = await reader.read(); if (done) break; total += value.length; if (total > image.sizeBytes) throw Error("Photo bytes exceed the pinned size."); chunks.push(value);}}
          catch (error) {await reader.cancel().catch(() => {}); throw error;}
          const bytes = new Uint8Array(total); let position = 0; for (const chunk of chunks) {bytes.set(chunk, position); position += chunk.length;}
          if (total !== image.sizeBytes || await sha256(bytes) !== image.sha256) throw Error("The retained photo checksum differs.");
          if (!await current()) return;
          media.set(image.id, bytes); render(); status.textContent = "The exact retained photo is verified. Choose Inspect photo to view it.";
        })));
      }
      if (run) {
        const latest = evidence.reviews.filter(item => item.runId === run.id && item.imageId === image.id).at(-1);
        card.append(el("p", `Review: ${latest?.decision || "unreviewed"}${latest?.labels?.length ? ` · ${latest.labels.join(", ")}` : ""}`));
        const decision = select(`Review decision for ${image.id}`, [["accept", "Accept"], ["correct", "Correct"], ["reject", "Reject"], ["unresolved", "Unresolved"]]);
        const labels = el("input"); labels.setAttribute("aria-label", `Reviewed labels for ${image.id}`); labels.maxLength = 400;
        const reason = el("textarea"); reason.setAttribute("aria-label", `Review reason for ${image.id}`); reason.maxLength = 1000;
        for (const control of [decision, labels, reason]) control.dataset.edit = "true";
        card.append(field("Decision", decision), field("Reviewed labels (comma-separated)", labels), field("Reason", reason), editable(button(`Record review for ${image.id}`, () => action(async () => {
          if (!userId) throw Error("A signed-in reviewer identity is required.");
          const next = await appendCameraReview(evidence, {runId: run.id, imageId: image.id, decision: decision.value, labels: labels.value.split(",").map(value => value.trim()).filter(Boolean), reason: reason.value.trim(), reviewerId: userId});
          if (!await current()) return;
          evidence = next; dirty = true; render(); status.textContent = "Review decision added to the draft. Earlier decisions and raw evidence are retained.";
        }))));
      }
      body.append(card);
    }
    body.append(editable(button("Save evidence revision", () => action(async () => {
      if (!editAllowed()) throw Error("Metadata edit permission and current readback are required.");
      const document = structuredClone(record.document);
      document.metadata.normalized = document.metadata.normalized.filter(item => item.property !== CAMERA_EVIDENCE_PROPERTY);
      document.metadata.normalized.push({subject: "resource", property: CAMERA_EVIDENCE_PROPERTY, value: evidence, provenance: "derived"});
      try {
        const saved = await adapter.saveDatasetKnowledge(dataset.id, {expectedVersion: record.version, document});
        if (!await current()) return;
        record = saved; evidence = validateCameraEvidence(saved.document.metadata.normalized.find(item => item.property === CAMERA_EVIDENCE_PROPERTY).value);
        dirty = false; uncertain = false; render(); status.textContent = `Evidence saved · metadata revision ${saved.version}.`;
      } catch (error) {uncertain = true; render(); throw Error(error?.status === 409 ? "A newer metadata revision exists. Export your draft, then reload before another save." : "Save could not be confirmed. Reload to reconcile the stored revision before retrying.");}
    }))), button("Download inventory JSON", () => action(async () => download(new Blob([JSON.stringify(evidence, null, 2)], {type: "application/json"}), "camera-evidence.json"))),
    button("Export evidence package", () => action(async () => {
      const blob = await exportCameraEvidencePackage(evidence, {media});
      if (await current()) download(blob, "camera-evidence.zip");
    })));
    if (uncertain) body.append(button("Discard draft and reload", () => {dirty = false; uncertain = false; return load();}));
    lock();
  }
}

function el(tag, text = "") {const node = document.createElement(tag); node.textContent = text; return node;}
function button(text, handler) {const node = el("button", text); node.type = "button"; node.onclick = handler; return node;}
function editable(node) {node.dataset.edit = "true"; return node;}
function field(text, control) {const label = el("label", text); label.style.display = "block"; label.append(control); control.style.maxWidth = "100%"; control.style.display = "block"; return label;}
function fileInput(label, accept) {const node = el("input"); node.type = "file"; node.accept = accept; node.setAttribute("aria-label", label); return node;}
function select(label, options) {const node = el("select"); node.setAttribute("aria-label", label); for (const [value, text] of options) {const option = el("option", text); option.value = value; node.append(option);} return node;}
async function sha256(bytes) {return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");}
function downloadBlob(blob, name) {const url = URL.createObjectURL(blob); const link = el("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);}
