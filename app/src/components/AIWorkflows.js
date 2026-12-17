import {StudioAssistantPanel} from "./StudioAssistantPanel.js";
import {compositionHref} from "../lib/applicationRoutes.js";
import {retainedPublicationIdentity, retainedEditorIdentityStatus} from "../lib/retainedProjectScope.js";

/** Account AI workspace; uses the same authorized operations as map chat and CLI. */
export function AIWorkflows({adapter}) {
  const root = document.createElement("section"); root.className = "ai-workflows";
  const node = (tag, text = "") => {const n = document.createElement(tag); n.textContent = text; return n;};
  const nav = node("nav"); nav.setAttribute("aria-label", "AI workflows");
  const status = node("p", "Loading AI workspace…"); status.setAttribute("role", "status");
  const content = node("div"); root.append(nav, status, content);
  let disposed = false, panel = null, identity = null, selected = null, active = "connection", generation = 0;
  const controller = new AbortController();
  const assertScope = async () => {
    if (disposed || await retainedEditorIdentityStatus(adapter, identity)) throw Error("Account changed. Reload AI workflows.");
  };
  const api = typeof adapter.assistant === "function" ? adapter.assistant({assertScope}) : null;
  const tabs = new Map();
  function mount() {
    panel?.dispose(); content.replaceChildren();
    for (const [id, button] of tabs) button.setAttribute("aria-pressed", String(id === active));
    if (active !== "connection" && !selected) {content.append(node("p", "Choose a saved Project below to configure this workflow.")); return;}
    panel = StudioAssistantPanel({api, showConnectionSettings: active === "connection", connectionOnly: active === "connection",
      initialWorkflow: active === "esia_baseline" ? "esia_baseline" : "map_chat",
      contextIdentity: () => `${selected?.id ?? "account"}:${selected?.version ?? 0}`,
      scope: () => ({accessContainerId: selected?.accessContainerId, compositionId: selected?.id,
        version: selected?.version, dirty: false, sources: (selected?.definition.layers ?? [])
          .filter(layer => layer.datasetId).map(layer => ({id: layer.datasetId, title: layer.title ?? layer.name ?? "Catalog Layer"}))}),
      onApplied: receipt => {if (receipt.kind === "map") {
        const link = node("a", "Open saved Project ↗"); link.href = compositionHref(receipt.composition_id); content.append(link);
        status.textContent = "Map changes saved. Open the Project to inspect them; reselect it before another edit.";
        selected = null;
      }}
    }); content.append(panel);
  }
  function canLeave() {
    if (!panel?.shouldBlockNavigation()) return true;
    status.textContent = "Save the connection, finish the run, or clear the unsent message before switching."; return false;
  }
  root.shouldBlockNavigation = () => Boolean(panel?.shouldBlockNavigation());
  root.dispose = () => {disposed = true; generation++; controller.abort(); panel?.dispose();};
  async function start() {
    if (!api || adapter.kind !== "api") {status.textContent = "AI workflows require a signed-in Studio account."; return;}
    try {
      identity = await retainedPublicationIdentity(adapter); await assertScope();
      for (const [id, label] of [["connection", "Connection & limits"], ["map_chat", "Map assistance"], ["esia_baseline", "ESIA baseline"]]) {
        const button = node("button", label); button.type = "button"; button.className = "gis-button";
        button.addEventListener("click", () => {if (canLeave()) {active = id; mount();}}); tabs.set(id, button); nav.append(button);
      }
      status.textContent = "Connection settings apply to this account. Each workflow uses the selected Project and requires review before saving.";
      mount();
      const label = node("label", "Project for map assistance or ESIA baseline "); const select = node("select");
      const empty = node("option", "Choose a saved Project…"); empty.value = ""; select.append(empty); label.append(select); root.insertBefore(label, content);
      const maps = await adapter.listCompositions({limit: 100, signal: controller.signal}); await assertScope();
      for (const map of maps) {const option = node("option", map.name); option.value = map.id; select.append(option);}
      if (maps.length === 100) root.append(node("small", "Showing the first 100 Projects. Open other Projects through the Projects directory."));
      let previous = "";
      select.addEventListener("change", async () => {
        if (!canLeave()) {select.value = previous; return;} previous = select.value;
        const expected = ++generation; panel?.dispose(); content.replaceChildren(node("p", "Loading selected Project…"));
        try {await assertScope(); const value = select.value ? await adapter.getComposition(select.value, {signal: controller.signal}) : null;
          await assertScope(); if (expected !== generation) return; selected = value; mount();
        } catch {if (!disposed && expected === generation) status.textContent = "Could not open that Project. Check account access and try again.";}
      });
    } catch {if (!disposed) status.textContent = "AI workspace could not load. Reload to check your account access.";}
  }
  void start(); return root;
}
