import {layerHref} from "../lib/applicationRoutes.js";

/** Hosted map chat and dedicated ESIA drafts, over the same API as CLI/MCP. */
export function StudioAssistantPanel({api, scope, contextIdentity, onApplied = () => {}, showConnectionSettings = false, connectionOnly = false, initialWorkflow = "map_chat"}) {
  const root = document.createElement("div"); root.className = "gis-panel-body gis-assistant-panel";
  const node = (tag, text = "") => {const value = document.createElement(tag); value.textContent = text; return value;};
  const button = (text, action) => {const b = node("button", text); b.type = "button"; b.className = "gis-button";
    b.addEventListener("click", () => void action()); return b;};
  const field = (parent, text, control) => {const label = node("label", text); label.className = "gis-field";
    if (control.type === "checkbox") label.prepend(control); else label.append(control);
    parent.append(label); return control;};
  const input = (type, value = "") => {const control = document.createElement("input"); control.type = type;
    control.value = value; return control;};
  const status = node("p", "Loading OpenAI connection…"); status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");
  const check = button("Check AI connection", loadConnection);
  root.append(node("h3", "Studio assistant"), node("p", "Plan and review map changes, or generate a source-cited ESIA baseline draft."), check, status);
  const settings = node("details"); settings.append(node("summary", "OpenAI connection"));
  settings.append(node("p", "An account administrator configures the account’s API connection. Keys are stored server-side and never added to chat. API use is billed to this connection."));
  const key = field(settings, "New OpenAI API key", input("password")); key.autocomplete = "off";
  key.spellcheck = false; key.maxLength = 1023;
  settings.append(node("p", "Only your API key is needed. Studio selects the model automatically."));
  const advanced = node("details"); advanced.append(node("summary", "Advanced connection settings"));
  const model = field(advanced, "Model", input("text")); model.maxLength = 100;
  const enabled = field(advanced, "Enable hosted AI", input("checkbox"));
  const daily = field(advanced, "Account daily run limit", input("number", "30")); daily.min = "1"; daily.max = "500";
  const saveConnection = button("Save connection", configure); saveConnection.disabled = true;
  settings.append(saveConnection, node("small", "Leave the key blank to retain the configured key. Saving settings does not call the model."));
  settings.append(advanced);
  if (showConnectionSettings) root.append(settings);
  else {const link = node("a", "AI workflows and connection settings ↗"); link.href = "/workspaces?view=ai"; root.append(link);}
  const workflow = node("div"); workflow.hidden = connectionOnly; root.append(workflow);
  const mode = document.createElement("select");
  for (const [value, label] of [["map_chat", "Map chat"], ["esia_baseline", "ESIA baseline generator"]]) {
    const option = node("option", label); option.value = value; mode.append(option);
  }
  field(workflow, "Workflow", mode);
  mode.value = initialWorkflow;
  const baseline = node("fieldset"); baseline.append(node("legend", "Baseline scope")); baseline.hidden = initialWorkflow !== "esia_baseline";
  const area = field(baseline, "Study area", input("text")); area.maxLength = 200;
  const bounds = field(baseline, "WGS84 bounds: west, south, east, north", input("text"));
  const periodStart = field(baseline, "Period start", input("date"));
  const periodEnd = field(baseline, "Period end", input("date"));
  const sector = field(baseline, "Project / sector", input("text")); sector.maxLength = 200;
  const topics = node("fieldset"); topics.append(node("legend", "Topics"));
  const topicControls = new Map();
  for (const topic of ["physical_environment", "climate_water", "biodiversity", "communities", "land_livelihoods", "health_services", "cultural_heritage", "access_mobility"]) {
    const control = field(topics, topic.replaceAll("_", " "), input("checkbox")); control.checked = true;
    topicControls.set(topic, control);
  }
  baseline.append(topics);
  const sources = node("fieldset"); sources.append(node("legend", "Evidence from Project Layers"));
  const sourceControls = new Map();
  function renderSources() {
    sources.replaceChildren(node("legend", "Evidence from Project Layers")); sourceControls.clear();
    for (const source of scope().sources ?? []) {
      if (sourceControls.has(source.id)) continue;
      const control = field(sources, source.title, input("checkbox")); control.checked = sourceControls.size < 12;
      sourceControls.set(source.id, control);
    }
  }
  renderSources();
  sources.append(node("small", "Selected Catalog metadata is evidence about sources. Field conditions, quantitative baselines and coverage still need review. Add relevant Layers to the Project to include them here."));
  baseline.append(sources); workflow.append(baseline);
  const message = field(workflow, "Ask for a map or describe the baseline you need", document.createElement("textarea"));
  message.rows = 4; message.maxLength = 4000;
  const consent = field(workflow, "Send this message and selected Project/Catalog metadata to OpenAI", input("checkbox"));
  workflow.append(node("small", "No source-file upload is performed. OpenAI’s API data retention terms apply. Do not include secrets or sensitive personal information in messages."));
  const ask = button("Send", send), cancel = button("Cancel run", cancelRun), reset = button("New chat", newChat);
  workflow.append(ask, cancel, reset);
  const history = node("div"); history.setAttribute("aria-label", "Assistant conversation"); workflow.append(history);
  const review = field(workflow, "I reviewed the proposed changes / draft", input("checkbox"));
  const apply = button("Apply map changes", applyDraft); workflow.append(apply);
  const runId = field(workflow, "Resume run ID", input("text"));
  workflow.append(button("Read run", resume));
  let config = null, run = null, previousRun = null, busy = false, disposed = false;
  let identity = String(contextIdentity()), generation = 0, controller = new AbortController(), pollTimer;
  const options = () => ({signal: controller.signal});
  function update() {
    ask.disabled = disposed || busy || !config?.configured || !config?.available || config?.can_run === false || !config?.settings.enabled
      || !message.value.trim() || !consent.checked;
    cancel.disabled = disposed || !run || !["queued", "running"].includes(run.state);
    reset.disabled = disposed || busy || ["queued", "running"].includes(run?.state);
    apply.disabled = disposed || busy || run?.state !== "succeeded" || !review.checked || !!run.applied
      || (!run?.result?.answer?.map_proposal && !run?.result?.answer?.baseline);
    saveConnection.disabled = disposed || busy || !config?.can_manage;
    for (const control of [model, key, enabled, daily]) control.disabled = disposed || busy || !config?.can_manage;
    mode.disabled = busy; message.disabled = busy;
    apply.textContent = run?.result?.answer?.baseline ? "Save baseline draft" : "Apply map changes";
  }
  function error(value) {status.textContent = value?.name === "AbortError" ? "Request stopped. Check the run before retrying."
    : value?.code ? `Studio assistant: ${value.code}` : "The assistant could not complete this operation. Read the run before retrying.";}
  function current(expected) {root.updateContext(); return !disposed && generation === expected;}
  async function loadConnection() {
    const expected = generation;
    try {const value = await api.connection(options()); if (!current(expected)) return;
      config = value; model.value = value.settings.model; daily.value = value.settings.limits.max_runs_per_day;
      enabled.checked = value.settings.enabled;
      if (!value.configured && value.can_manage) settings.open = true;
      status.textContent = !value.available ? "Hosted AI execution is not configured on this deployment."
        : value.can_run === false ? "Ask an account administrator to enable AI access."
        : value.configured ? `OpenAI configured · ${value.settings.model} · ${daily.value} runs per account per UTC day.`
        : value.can_manage ? showConnectionSettings ? "Enter your OpenAI API key below, then save the connection. No model selection is needed."
        : "Set up the OpenAI connection in AI workflows and connection settings."
        : "An account administrator needs to add the OpenAI API key.";
    } catch (value) {if (current(expected)) error(value);} finally {if (current(expected)) update();}
  }
  async function configure() {
    const expected = generation; const secret = key.value; key.value = "";
    busy = true; update();
    try {await api.configure({expected_revision: config.revision,
      settings: {...config.settings, model: model.value.trim() || config.settings.model, enabled: enabled.checked,
        limits: {...config.settings.limits, max_runs_per_day: Number(daily.value)}},
      ...(secret ? {api_key: secret} : {})}, options());
      if (current(expected)) await loadConnection();
    } catch (value) {if (current(expected)) error(value);} finally {if (current(expected)) {busy = false; update();}}
  }
  function renderRun(value) {
    run = value; runId.value = value.id; review.checked = false;
    status.textContent = `${value.state}${value.error_code ? ` · ${value.error_code}` : ""} · Run ${value.id}`;
    const answer = value.result?.answer;
    if (answer && !history.querySelector(`[data-run="${value.id}"]`)) {
      const article = node("article"); article.dataset.run = value.id;
      article.append(node("p", answer.answer));
      if (answer.map_proposal) {
        article.append(node("h4", answer.map_proposal.title));
        for (const layer of value.result.resolved_layers ?? []) article.append(node("p", `Add Layer: ${layer.title}`));
        for (const edit of answer.map_proposal.layer_edits) article.append(node("p",
          `Layer ${edit.layer_id}: ${JSON.stringify(edit)}`));
        if (answer.map_proposal.camera) article.append(node("p", `Map view: ${JSON.stringify(answer.map_proposal.camera)}`));
      }
      if (answer.baseline) {
        article.append(node("h4", answer.baseline.title), node("p", "Unreviewed AI draft"), node("p", answer.baseline.summary));
        for (const section of answer.baseline.sections) {
          article.append(node("h5", section.topic.replaceAll("_", " ")), node("p", section.text));
          for (const citation of section.citations) {
            const quote = node("blockquote"), link = node("a", scope().sources?.find(source => source.id === citation.source_id)?.title ?? "Catalog metadata");
            link.href = layerHref(citation.source_id); link.target = "_blank"; link.rel = "noopener";
            quote.append(link, node("p", citation.quote)); article.append(quote);
          }
          for (const gap of section.gaps) article.append(node("p", `Data gap: ${gap}`));
        }
      }
      history.append(article); previousRun = value.request?.kind === "map_chat" ? value.id : null;
    }
    if (value.applied) status.textContent = `Saved ${value.applied.kind} · review remains required.`;
    update();
  }
  async function poll(id, expected, deadline = Date.now()+125000) {
    if (!current(expected)) return;
    try {const value = await api.status(id, options()); if (!current(expected)) return; renderRun(value);
      if (["queued", "running"].includes(value.state) && Date.now()<deadline) {
        pollTimer = setTimeout(() => void poll(id, expected, deadline), 5000);
      } else {busy = false; update();}
    } catch (value) {if (current(expected)) {busy = false; error(value); update();}}
  }
  async function send() {
    if (ask.disabled) return;
    const expected = generation, selected = scope();
    if (selected.dirty) {status.textContent = "Save your current map edits before using hosted assistance."; return;}
    const payload = {request_id: crypto.randomUUID(), access_container_id: selected.accessContainerId,
      composition_id: selected.compositionId ?? null, message: message.value.trim(), kind: mode.value,
      allow_external_processing: consent.checked};
    if (mode.value === "esia_baseline") {
      payload.baseline = {area: {name: area.value.trim(), bbox: bounds.value.split(",").map(Number)},
        period_start: periodStart.value, period_end: periodEnd.value, sector: sector.value.trim(),
        topics: [...topicControls].filter(([, control]) => control.checked).map(([topic]) => topic),
        dataset_ids: [...sourceControls].filter(([, control]) => control.checked).map(([id]) => id)};
    } else if (previousRun) payload.previous_run_id = previousRun;
    busy = true; review.checked = false; update();
    history.append(node("p", `You: ${payload.message}`)); runId.value = payload.request_id;
    status.textContent = "Submitting bounded AI request…";
    try {const value = await api.start(payload, options()); if (!current(expected)) return;
      renderRun(value); message.value = "";
      if (["queued", "running"].includes(value.state)) await poll(value.id, expected);
      else {busy = false; update();}
    } catch (value) {if (current(expected)) {busy = false; error(value); update();}}
  }
  async function cancelRun() {
    if (!run) return; const expected = generation;
    try {const value = await api.cancel(run.id, options()); if (!current(expected)) return;
      clearTimeout(pollTimer); renderRun(value); busy = false;
      status.textContent = "Run cancelled. Already submitted model calls may still be billed."; update();
    } catch (value) {if (current(expected)) error(value);}
  }
  async function applyDraft() {
    const expected = generation, selected = scope();
    if (apply.disabled || selected.dirty) {status.textContent = "Save your current map edits before applying a proposal."; return;}
    busy = true; update();
    try {const receipt = await api.apply(run.id, selected.version, options()); if (!current(expected)) return;
      run.applied = receipt; status.textContent = `Saved ${receipt.kind}.`; onApplied(receipt);
    } catch (value) {if (current(expected)) error(value);} finally {if (current(expected)) {busy = false; update();}}
  }
  async function resume() {
    const expected = generation; clearTimeout(pollTimer); busy = true; update();
    await poll(runId.value.trim(), expected);
  }
  function newChat() {
    if (busy || disposed) return;
    previousRun = null; run = null; review.checked = false; history.replaceChildren(); runId.value = "";
    status.textContent = "New conversation. The saved Project supplies context."; update();
  }
  mode.addEventListener("change", () => {baseline.hidden = mode.value !== "esia_baseline"; newChat();});
  for (const control of [message, consent, review]) control.addEventListener("input", update);
  root.updateContext = () => {
    if (disposed || String(contextIdentity()) === identity) return;
    identity = String(contextIdentity()); generation++; controller.abort(); controller = new AbortController();
    clearTimeout(pollTimer); busy = false; run = null; previousRun = null; config = null; key.value = "";
    message.value = ""; consent.checked = false; review.checked = false; history.replaceChildren();
    for (const control of [area, bounds, periodStart, periodEnd, sector, model]) control.value = "";
    renderSources();
    status.textContent = "Project or account changed. Check the connection before continuing."; update();
  };
  root.shouldBlockNavigation = () => Boolean(key.value || message.value.trim() || busy);
  root.dispose = () => {disposed = true; generation++; controller.abort(); clearTimeout(pollTimer); key.value = "";
    history.replaceChildren(); run = null; previousRun = null; update(); root.replaceChildren(node("p", "Assistant closed."));};
  update(); void loadConnection(); return root;
}
