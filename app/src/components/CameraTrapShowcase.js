import {zipSync, strToU8} from "fflate";

// Public, preselected derivatives only. This component has no account adapter or job client.
export function CameraTrapShowcase({url = "/camera-trap-review/pilot.json", fetchImpl = globalThis.fetch?.bind(globalThis), download = downloadBlob} = {}) {
  const root = el("section"); root.className = "camera-trap-showcase";
  root.append(el("h1", "Camera-trap evidence · Snapshot Serengeti"));
  const status = el("p", "Loading the retained sample description…"); status.setAttribute("role", "status");
  const body = el("div"); root.append(status, body);
  let disposed = false, sample = null, selected = null; const controller = new AbortController(), media = new Map(), urls = new Set();
  root.dispose = () => {disposed = true; controller.abort(); for (const value of urls) URL.revokeObjectURL(value); urls.clear(); media.clear(); body.replaceChildren();};
  root.ready = load(); return root;

  async function responseBytes(path, maxBytes) {
    const response = await fetchImpl(path, {signal: controller.signal, credentials: "omit", redirect: "error"});
    if (!response.ok || Number(response.headers.get("content-length")) > maxBytes) throw Error("The retained sample file could not be read within its limit.");
    if (!response.body?.getReader) throw Error("A bounded response reader is required.");
    const reader = response.body.getReader(); let count = 0; const chunks = [];
    try {while (true) {const {done, value} = await reader.read(); if (done) break; count += value.byteLength; if (count > maxBytes) throw Error("The sample file exceeds its byte limit."); chunks.push(value);}}
    catch (error) {await reader.cancel().catch(() => {}); throw error;}
    const bytes = new Uint8Array(count); let offset = 0; for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;} return bytes;
  }
  async function load() {
    try {
      sample = validateSample(JSON.parse(new TextDecoder().decode(await responseBytes(url, 65536))));
      if (disposed) return;
      const imageCount = sample.sequences.reduce((count, sequence) => count + sequence.images.length, 0);
      status.textContent = `${imageCount} retained images · ${sample.sequences.length} complete source sequences · no model inference or analyst acceptance recorded.`;
      const description = el("p", "Inspect how sequence annotations relate to individual frames. This retained input sample supports the camera-review workflow; it is not a species accuracy assessment.");
      const source = el("a", "Source, citation and dataset terms"); source.href = "https://lila.science/datasets/snapshot-serengeti"; source.rel = "noopener noreferrer";
      const license = el("a", "CDLA Permissive 1.0"); license.href = "https://cdla.dev/permissive-1-0/"; license.rel = "noopener noreferrer";
      const choices = el("select"); choices.setAttribute("aria-label", "Capture sequence");
      for (const sequence of sample.sequences) {const option = el("option", `${sequence.id} · ${sequence.labels.join(", ")}`); option.value = sequence.id; choices.append(option);}
      choices.onchange = () => {root.ready = showSequence(choices.value);};
      selected = el("section"); selected.setAttribute("aria-label", "Selected capture sequence");
      const exportButton = el("button", "Download retained sample evidence"); exportButton.type = "button";
      exportButton.onclick = async () => {
        exportButton.disabled = true; status.textContent = "Preparing the approved sample files and checksums…";
        try {
          const files = {"pilot.json": strToU8(JSON.stringify(sample, null, 2)), "NOTICE.txt": strToU8(notice(sample))};
          for (const sequence of sample.sequences) for (const image of sequence.images) files[image.src] = await imageBytes(image);
          if (disposed) return;
          files["README.txt"] = strToU8("Retained public input sample. Source labels apply to capture sequences. No SpeciesNet output or analyst acceptance is included. Images were cropped, resized and stripped of embedded metadata. See pilot.json, NOTICE.txt and checksums.sha256.\n");
          const checksums = []; for (const [path, bytes] of Object.entries(files)) checksums.push(`${await hash(bytes)}  ${path}`);
          files["checksums.sha256"] = strToU8(checksums.join("\n") + "\n");
          download(new Blob([zipSync(files, {level: 0})], {type: "application/zip"}), "serengeti-camera-evidence.zip");
          status.textContent = "Public sample evidence downloaded. It contains retained input images and source annotations; model and analyst results remain unrecorded.";
        } catch (error) {if (!disposed) status.textContent = error.message;}
        finally {if (!disposed) exportButton.disabled = false;}
      };
      body.append(description, el("p", sample.annotation_warning), el("p", "Location: Serengeti National Park, Tanzania. Camera positions, capture times and survey effort are withheld or unknown in this public sample."), source, el("span", " · "), license,
        el("p", sample.source.citation), choices, selected, exportButton);
      // Photo bytes are loaded only after the visitor deliberately chooses a sequence.
      const inspect = el("button", "Inspect selected sequence"); inspect.type = "button"; inspect.onclick = () => {root.ready = showSequence(choices.value);}; selected.append(inspect);
    } catch (error) {if (!disposed) status.textContent = `Sample unavailable: ${error.message}`;}
  }
  async function imageBytes(image) {
    if (media.has(image.id)) return media.get(image.id);
    const base = new URL(url, globalThis.location?.href || "http://localhost/");
    const path = new URL(image.src, base); if (path.origin !== base.origin) throw Error("Sample media must use the same retained origin.");
    const bytes = await responseBytes(path.href, 2 * 1024 * 1024);
    if (await hash(bytes) !== image.sha256) throw Error("The retained image checksum differs. The image was not displayed.");
    media.set(image.id, bytes); return bytes;
  }
  async function showSequence(id) {
    const sequence = sample.sequences.find(value => value.id === id); if (!sequence || disposed) return;
    selected.dataset.sequence = id; selected.replaceChildren(el("p", "Loading this capture sequence…"));
    try {
      const files = []; for (const image of sequence.images) files.push([image, await imageBytes(image)]);
      if (disposed || selected.dataset.sequence !== id) return;
      selected.replaceChildren(el("h2", `${sequence.id} · source labels: ${sequence.labels.join(", ")}`));
      for (const [image, bytes] of files) {
        const figure = el("figure"), photo = el("img"); const objectUrl = URL.createObjectURL(new Blob([bytes], {type: "image/jpeg"})); urls.add(objectUrl);
        photo.src = objectUrl; photo.alt = `Capture-sequence frame ${image.id}; source annotations apply to the full sequence.`; photo.style.maxWidth = "100%"; photo.width = image.width; photo.height = image.height;
        figure.append(photo, el("figcaption", `${image.id}. ${image.modifications}`)); selected.append(figure);
      }
    } catch (error) {if (!disposed && selected.dataset.sequence === id) selected.replaceChildren(el("p", error.message));}
  }
}

export function validateCameraTrapSample(value) {return validateSample(value);}
function validateSample(value) {
  const only = (object, keys) => object && typeof object === "object" && !Array.isArray(object) && Object.keys(object).every(key => keys.includes(key));
  if (!only(value, ["schema_version", "source", "license", "annotation_warning", "privacy", "sequences"]) || !only(value.source, ["name", "provider", "page_url", "citation"]) || !only(value.license, ["id", "url"])) throw Error("Unexpected public sample metadata.");
  if (value?.schema_version !== "opengeo.camera-trap-public-pilot.1" || !Array.isArray(value.sequences) || value.sequences.length < 1 || value.sequences.length > 8) throw Error("Unsupported sample inventory.");
  if (value.source?.page_url !== "https://lila.science/datasets/snapshot-serengeti" || value.license?.id !== "CDLA-Permissive-1.0") throw Error("Sample source or licence changed.");
  const ids = new Set(), sequences = new Set(); let count = 0;
  for (const sequence of value.sequences) {
    if (!only(sequence, ["id", "labels", "label_scope", "images", "review"]) || !only(sequence.review, ["status", "reviewer", "model_output"])) throw Error("Unexpected public sequence metadata.");
    if (!/^seq-\d{3}$/.test(sequence.id) || sequences.has(sequence.id) || sequence.label_scope !== "sequence" || !Array.isArray(sequence.labels) || !sequence.labels.length || sequence.labels.some(label => typeof label !== "string" || label.length > 80) || !Array.isArray(sequence.images) || !sequence.images.length || sequence.images.length > 3) throw Error("Invalid capture sequence.");
    sequences.add(sequence.id);
    if (sequence.review?.status !== "unreviewed" || sequence.review.model_output !== null || sequence.review.reviewer !== null) throw Error("This sample contains no model output or analyst acceptance.");
    for (const image of sequence.images) {
      if (!only(image, ["id", "src", "width", "height", "sha256", "modifications"])) throw Error("Unexpected public image metadata.");
      if (!/^img-\d{3}$/.test(image.id) || ids.has(image.id) || image.src !== `images/${image.id}.jpg` || !/^[a-f0-9]{64}$/.test(image.sha256) || !Number.isInteger(image.width) || !Number.isInteger(image.height) || image.width < 1 || image.height < 1 || image.width * image.height > 2000000 || typeof image.modifications !== "string" || image.modifications.length > 1000) throw Error("Invalid approved image.");
      ids.add(image.id); count++;
    }
  }
  if (count > 24 || typeof value.annotation_warning !== "string" || typeof value.source.citation !== "string") throw Error("Sample limit exceeded.");
  return value;
}
function notice(sample) {return `${sample.source.citation}\nSource: ${sample.source.page_url}\nLicence: CDLA-Permissive-1.0 — https://cdla.dev/permissive-1-0/\nChanged by OpenGeo.Tools: images cropped, resized, re-encoded and embedded metadata removed.\n${sample.annotation_warning}\n`;}
async function hash(bytes) {return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), value => value.toString(16).padStart(2, "0")).join("");}
function el(tag, text = "") {const node = document.createElement(tag); node.textContent = text; return node;}
function downloadBlob(blob, name) {const url = URL.createObjectURL(blob); const link = el("a"); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);}
