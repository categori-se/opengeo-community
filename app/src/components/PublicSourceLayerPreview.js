import {MapView} from "./MapView.js";

export function PublicSourceLayerPreview({example, renderMap = MapView} = {}) {
  if (!example?.id || !example.title || !example.preview) throw Error("Public source metadata incomplete");
  for (const href of [example.sourceUrl, example.termsUrl]) {
    const url = new URL(href);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw Error("Public source URL must be credential-free");
  }
  const text = (tag, value) => {const e = document.createElement(tag); e.textContent = value; return e;};
  const root = document.createElement("section"); root.className = "public-demo-example-section"; root.dataset.publicSourcePreview = example.id;
  const terms = text("a", "Provider terms and source information"); terms.href = example.termsUrl; terms.target = "_blank"; terms.rel = "noopener noreferrer";
  root.append(text("h2", example.title), text("p", example.limits), renderMap({...example.preview, height: "520px"}), text("p", example.attribution), terms);
  return root;
}

export function openPublicSourceLayerPreview(example, {parent = document.body, isCurrent = () => true} = {}) {
  if (!isCurrent()) return null;
  const dialog = document.createElement("dialog"); dialog.className = "public-source-layer-dialog"; dialog.setAttribute("aria-label", `${example.title} · Layer preview`);
  Object.assign(dialog.style, {width: "min(1000px, calc(100vw - 2rem))", maxHeight: "90vh", overflow: "auto",
    background: "var(--gis-panel-bg, var(--theme-background))", color: "var(--gis-ink, var(--theme-foreground))",
    border: "1px solid var(--gis-line, #666)", borderRadius: "8px", padding: "1rem"});
  const close = document.createElement("button"); close.type = "button"; close.textContent = "Close preview";
  const dispose = () => {dialog.close(); dialog.remove();}; close.onclick = dispose; dialog.addEventListener("cancel", event => {event.preventDefault(); dispose();});
  dialog.append(close, PublicSourceLayerPreview({example})); parent.append(dialog); dialog.showModal(); close.focus(); return dialog;
}
