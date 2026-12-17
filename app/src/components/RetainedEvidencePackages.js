import {validateRetainedEvidencePackages, rollOverAnalysisEvidence} from "../lib/analysisEvidence.js";
import {importScientificEvidencePackage} from "../lib/scientificEvidencePackage.js";
import {importFieldMediaPackage} from "../lib/fieldMediaEvidence.js";
import {importCameraEvidencePackage} from "../lib/cameraEvidencePackage.js";
import {readRetainedArchiveEvidence} from "../lib/retainedEvidenceAccess.js";

export function RetainedEvidencePackages({adapter, analysisEvidence, retainedPackages, knowledgeVersion, canEdit, assertScope = async () => {}, onRollover, download, onBusyChange = () => {}}) {
  const root = node("section"); root.className = "retained-evidence-packages"; root.append(node("h3", "Retained evidence packages"));
  const status = node("p", "Retained package inspection reads metadata only. Reopening a file checks Archive access and reads that exact version."); status.setAttribute("role", "status"); root.append(status);
  const controller = new AbortController(); let disposed = false, busy = false;
  root.dispose = () => {disposed = true; controller.abort(); onBusyChange(false);}; root.ready = Promise.resolve();
  const act = operation => {
    if (disposed || busy) return; busy = true; onBusyChange(true); for (const control of root.querySelectorAll("button")) control.disabled = true;
    root.ready = (async () => {try {await assertScope(); await operation();} catch (error) {if (!disposed) status.textContent = error.message;} finally {busy = false; onBusyChange(false); if (!disposed) for (const control of root.querySelectorAll("button")) control.disabled = control.dataset.edit === "true" && !canEdit;}})(); return root.ready;
  };
  const retained = retainedPackages ? validateRetainedEvidencePackages(retainedPackages) : null;
  for (const item of retained?.packages ?? []) {
    const card = node("section"); card.append(node("h4", `Batch ${item.batchId}`), node("p", `${item.packageSchema} · ${item.binding.sizeBytes} retained bytes · ${item.summary.sealedRunIds?.length ?? 0} sealed runs`));
    const open = node("button", "Reopen retained package"); open.type = "button"; open.onclick = () => act(async () => {
      const blob = await readRetainedArchiveEvidence({adapter, binding: item.binding, signal: controller.signal, assertScope});
      let restored;
      if (item.packageSchema.startsWith("opengeo.scientific-evidence")) restored = await importScientificEvidencePackage(blob);
      else if (item.packageSchema.startsWith("opengeo-field-media-package")) restored = await importFieldMediaPackage(blob);
      else if (item.packageSchema.startsWith("opengeo-camera-evidence")) restored = await importCameraEvidencePackage(blob);
      else throw Error("This package format is retained but has no installed reader. Download its exact bytes through Archive folders.");
      if (disposed) return;
      await assertScope(); download(blob, `retained-${item.batchId}.zip`);
      status.textContent = `Retained batch ${item.batchId} verified and downloaded. Its receipts and assets reopen without running analysis.`;
      root.lastRestored = restored;
    }); card.append(open); root.append(card);
  }
  if (!analysisEvidence || !canEdit) return root;
  const form = node("details"); form.append(node("summary", "Continue with another bounded batch"), node("p", "Export the current scientific checkpoint, preserve that exact ZIP through Archive folders, then select its binding and the next batch specification. The prior saved metadata revision remains in history."));
  const archive = file("Completed Archive binding JSON"), checkpoint = file("Sealed predecessor ZIP"), next = file("Next batch specification JSON"), batch = node("input"); batch.setAttribute("aria-label", "Sealed batch name"); batch.maxLength = 128;
  checkpoint.accept = ".zip";
  for (const [name, control] of [["Completed Archive binding", archive], ["Sealed checkpoint", checkpoint], ["Next batch specification", next], ["Sealed batch name", batch]]) {const label = node("label", name); label.style.display = "block"; control.style.display = "block"; control.style.maxWidth = "100%"; label.append(control); form.append(label);}
  const rollover = node("button", "Prepare successor batch"); rollover.type = "button"; rollover.dataset.edit = "true";
  rollover.onclick = () => act(async () => {
    const bindingFile = archive.files?.[0], blob = checkpoint.files?.[0], specFile = next.files?.[0];
    if (!bindingFile || !blob || !specFile || bindingFile.size > 16384 || specFile.size > 32768) throw Error("Choose a completed binding, exact sealed ZIP and bounded next-batch specification.");
    const binding = JSON.parse(await bindingFile.text()), nextSpec = JSON.parse(await specFile.text());
    const result = await rollOverAnalysisEvidence(analysisEvidence, {packageBlob: blob, binding, batchId: batch.value.trim(), nextSpec, predecessorKnowledgeVersion: knowledgeVersion, retainedPackages});
    if (disposed) return;
    await assertScope(); await onRollover(result);
    if (!disposed) status.textContent = "Successor prepared. Save the evidence metadata once to retain the sealed predecessor and new batch atomically.";
  });
  form.append(rollover); root.append(form); return root;
}
function node(tag, text = "") {const element = document.createElement(tag); element.textContent = text; return element;}
function file(name) {const element = node("input"); element.type = "file"; element.accept = ".json"; element.setAttribute("aria-label", name); return element;}
