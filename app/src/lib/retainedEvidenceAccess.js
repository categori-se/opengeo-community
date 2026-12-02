import {cameraSha256} from "./cameraEvidence.js";

/** One explicit, exact Archive restore. Metadata inspection never calls this function. */
export async function readRetainedArchiveEvidence({adapter, binding, signal, assertScope = async () => {}, fetchImpl = globalThis.fetch?.bind(globalThis), maxBytes = 128 * 1024 * 1024}) {
  const check = async () => {signal?.throwIfAborted(); await assertScope(); signal?.throwIfAborted();};
  if (binding?.kind !== "archive" || !Number.isSafeInteger(binding.sizeBytes) || binding.sizeBytes < 1 || binding.sizeBytes > maxBytes || !/^[a-f0-9]{64}$/.test(binding.sha256)) throw Error("Choose an exact retained Archive file within the byte limit.");
  await check();
  const authorized = await adapter.archiveUploads(binding.projectId).restore(binding.sessionId, binding.ordinal);
  await check();
  if (authorized.sha256 !== binding.sha256 || authorized.size_bytes !== binding.sizeBytes || authorized.object?.version_id !== binding.versionId) throw Error("The retained Archive identity changed.");
  const ticket = authorized.ticket, url = new URL(ticket?.url);
  if (ticket?.method !== "GET" || url.origin !== "https://s3.us-east-1.amazonaws.com" || url.username || url.password || url.hash
    || !url.searchParams.has("X-Amz-Signature") || url.searchParams.get("versionId") !== binding.versionId
    || !ticket.headers || Object.keys(ticket.headers).some(key => key !== "x-amz-expected-bucket-owner")) throw Error("The Archive download ticket is invalid.");
  const response = await fetchImpl(url.href, {method: "GET", headers: ticket.headers, credentials: "omit", redirect: "error", cache: "no-store", signal});
  if (response.status !== 200 || !response.body?.getReader || Number(response.headers.get("content-length")) > binding.sizeBytes) {await response.body?.cancel(); throw Error("The retained file could not be read within its limit.");}
  const reader = response.body.getReader(), chunks = []; let total = 0;
  try {
    while (true) {const {done, value} = await reader.read(); if (done) break; total += value.length; if (total > binding.sizeBytes) throw Error("The retained file exceeds its exact byte count."); chunks.push(value); if (chunks.length % 8 === 0) await check();}
  } catch (error) {await reader.cancel().catch(() => {}); throw error;}
  const bytes = new Uint8Array(total); let offset = 0; for (const chunk of chunks) {bytes.set(chunk, offset); offset += chunk.length;}
  if (total !== binding.sizeBytes || await cameraSha256(bytes) !== binding.sha256) throw Error("The retained file checksum differs.");
  await check(); return new Blob([bytes], {type: "application/octet-stream"});
}
