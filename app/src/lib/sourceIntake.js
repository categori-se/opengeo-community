import {csvParseRows} from "d3";

const id = /^[A-Za-z0-9_.:/-]{1,160}$/;

/** Parse only supplied records. No discovery or registration happens in the browser. */
export function parseIntakeSeeds(text, {registerId = "pasted", format = "auto"} = {}) {
  if (typeof text !== "string" || new TextEncoder().encode(text).length > 65536) throw new Error("Input exceeds 64 KiB.");
  if (!id.test(registerId)) throw new Error("Invalid register ID.");
  const clean = text.replace(/^\uFEFF/, "").trim();
  if (!clean) return [];
  let rows;
  if (format === "json" || format === "auto" && /^[\[{]/.test(clean)) {
    const value = JSON.parse(clean);
    rows = Array.isArray(value) ? value : [value];
    rows = rows.map((row, index) => {
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("Each JSON row must be an object.");
      return normalize(row, registerId, index, JSON.stringify(row));
    });
  } else if (format === "csv" || /^(?:register_id,|input_id,|url,|name,)/.test(clean)) {
    const parsed = csvParseRows(clean), headers = parsed.shift()?.map(value => value.trim()) ?? [];
    if (!headers.length || new Set(headers).size !== headers.length) throw new Error("CSV headers must be unique.");
    rows = parsed.filter(row => row.some(value => value.trim())).map((values, index) => {
      if (values.length !== headers.length) throw new Error(`CSV row ${index + 2} has a different number of fields.`);
      const row = Object.fromEntries(headers.map((key, i) => [key, values[i]]));
      return normalize(row, registerId, index, JSON.stringify(row));
    });
  } else {
    rows = clean.split(/\r?\n/).filter(row => row.trim()).map((original, index) => normalize({url: original.trim()}, registerId, index, original));
  }
  if (rows.length > 50) throw new Error("Each batch supports at most 50 records.");
  return rows;
}

function normalize(row, registerId, index, original) {
  const result = {register_id: row.register_id || registerId, input_id: row.input_id || String(index + 1), original: row.original || original};
  if (!id.test(result.register_id) || !id.test(result.input_id)) throw new Error("Register and input IDs must use letters, numbers or _ . : / -.");
  for (const key of ["registration", "inspection", "dataset_id", "capture"]) if (row[key]) result[key] = row[key];
  if (row.source && !result.registration) result.registration = {name: row.name || result.input_id, source: typeof row.source === "string" ? JSON.parse(row.source) : row.source};
  if (!result.registration && !result.inspection && !result.dataset_id && row.url) {
    let url; try {url = new URL(row.url);} catch {return result;}
    // Query selections must never disappear through a guessed normalization.
    if (url.protocol === "https:" && !url.search && !url.hash && !url.username && !url.password) {
      const arcgis = url.pathname.match(/^(.*\/(?:FeatureServer|MapServer))\/(0|[1-9]\d{0,4})\/?$/);
      if (arcgis) result.inspection = {source_type: "arcgis", kind: "collection", service_url: url.origin + arcgis[1], collection_ref: arcgis[2]};
      else if (row.source_type === "wfs" && row.collection_ref) result.inspection = {source_type: "wfs", kind: "collection", service_url: row.url, collection_ref: row.collection_ref};
    }
  }
  return result;
}

export function validateIntakeInventory(seeds) {
  if (!Array.isArray(seeds) || seeds.length < 1 || seeds.length > 50) throw new Error("Supply between 1 and 50 records.");
  const keys = seeds.map(seed => JSON.stringify([seed.register_id, seed.input_id]));
  if (new Set(keys).size !== keys.length) throw new Error("Input IDs must be unique within each register.");
  return seeds;
}
