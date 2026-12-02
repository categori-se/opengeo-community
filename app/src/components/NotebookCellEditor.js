const MODES = ['js', 'ts', 'ojs', 'md', 'html', 'tex', 'dot', 'sql', 'sql.view', 'node', 'python', 'r'];
const JUPYTER_MODES = ['code', 'markdown', 'raw'];
const HISTORY_BYTES = 8 * 1024 * 1024;

/** Native Notebook and Jupyter cells edit the source buffer used by Files and Save. */
export function NotebookCellEditor({textarea, loadTools, onViewChange = () => {}}) {
  const document = textarea.ownerDocument;
  const node = (tag, text = '') => {const result = document.createElement(tag); result.textContent = text; return result;};
  const button = (text, action) => {const result = node('button', text); result.type = 'button'; result.addEventListener('click', action); return result;};
  const element = node('section'); element.className = 'notebook-cell-editor'; element.hidden = true;
  const workspace = node('div'); workspace.className = 'notebook-cell-workspace'; workspace.hidden = true;
  const status = node('p'); status.className = 'notebook-cell-status'; status.setAttribute('role', 'status');
  const jupyterNotice = node('p', 'Choose a type for new cells; use Source to change an existing cell’s type. Saved outputs are retained and may be stale after edits or duplication; cells are not run.');
  jupyterNotice.hidden = true;
  const cellsButton = button('Cells', () => void showCells());
  const sourceButton = button('Source', () => {
    epoch++; busy = false; show(false); reflect();
    status.textContent = 'Edit the original notebook source. Choose Cells to return to structured editing.';
  });
  const views = node('div'); views.className = 'notebook-cell-views'; views.append(cellsButton, sourceButton);
  const count = node('span'); count.className = 'notebook-cell-count';
  const mode = node('select'); mode.setAttribute('aria-label', 'New cell language');
  const add = button('Add cell', () => insert(mode.value));
  const markdown = button('+ Markdown', () => insert(isJupyter() ? 'markdown' : 'md'));
  const javascript = button('+ JavaScript', () => insert('js'));
  const undo = button('Undo cell change', () => {
    if (!editable() || !history.length) return;
    const previous = history.at(-1);
    try {
      const parsed = tools.parseNotebookCells(previous.source);
      history.pop(); historyBytes -= previous.bytes;
      install(previous.source, parsed, previous.selectedId);
      if (!snapshot) return;
      render(); focusCell(); status.textContent = 'Cell change undone in the current draft.';
    } catch {status.textContent = 'This change could not be undone. Open Source to review the preserved notebook.';}
  });
  const actions = node('div'); actions.className = 'notebook-cell-actions'; actions.append(count, markdown, javascript, mode, add, undo);
  const list = node('div'); list.className = 'notebook-cell-list'; list.setAttribute('aria-label', 'Notebook cells');
  const empty = node('p', 'This notebook has no cells. Add Markdown or code to begin.'); empty.className = 'notebook-cell-empty';
  workspace.append(actions, empty, list);
  element.append(views, status, jupyterNotice, workspace);
  let path = null, epoch = 0, disposed = false, busy = false, ownInput = false, cellsView = false;
  let tools, toolsPromise, snapshot = null, selectedId = null, history = [], historyBytes = 0;
  const cards = new Map();

  function show(value) {
    cellsView = value; workspace.hidden = !value;
    cellsButton.setAttribute('aria-pressed', String(value)); sourceButton.setAttribute('aria-pressed', String(!value));
    onViewChange(value);
  }
  function editable() {
    return !disposed && !busy && !element.hidden && cellsView && snapshot?.source === textarea.value
      && !textarea.disabled && !textarea.readOnly && !snapshot.parsed.readOnly;
  }
  const isJupyter = () => /\.ipynb$/i.test(path ?? '');
  function reflect() {
    cellsButton.disabled = busy || !path;
    const allowed = editable(), cells = snapshot?.parsed.cells ?? [];
    add.disabled = markdown.disabled = javascript.disabled = mode.disabled = !allowed;
    undo.disabled = !allowed || !history.length;
    if (!allowed) for (const card of cards.values()) {
      for (const control of [card.body, card.language, card.duplicate, card.remove, card.up, card.down]) control.disabled = true;
    }
    for (const [index, cell] of cells.entries()) {
      const card = cards.get(cell.id);
      if (!card) continue;
      card.element.dataset.selected = String(cell.id === selectedId);
      card.body.disabled = !allowed || cell.readOnly === true;
      card.language.disabled = !allowed || cell.readOnly === true;
      card.duplicate.disabled = !allowed;
      card.remove.disabled = !allowed || cell.deletable === false;
      card.up.disabled = !allowed || index === 0 || cell.movable === false || cells[index - 1]?.movable === false;
      card.down.disabled = !allowed || index === cells.length - 1 || cell.movable === false || cells[index + 1]?.movable === false;
    }
  }
  function select(id) {
    selectedId = id;
    if (!isJupyter()) mode.value = snapshot?.parsed.cells.find(cell => cell.id === id)?.mode ?? 'js';
    reflect();
  }
  function resize(body) {
    body.rows = Math.max(2, Math.min(18, body.value.split('\n').length + 1));
  }
  function createCard(cell) {
    const article = node('article'); article.className = 'notebook-cell-card'; article.dataset.cellId = String(cell.id);
    const title = node('span'); title.className = 'notebook-cell-title';
    const header = node('div'); header.className = 'notebook-cell-header';
    const language = node('select');
    for (const value of MODES) {const option = node('option', value); option.value = value; language.append(option);}
    const kind = node('span'); kind.className = 'notebook-cell-kind';
    const body = node('textarea'); body.spellcheck = false;
    const act = change => {select(cell.id); mutate({...change, id: cell.id});};
    const up = button('↑', () => act({action: 'move', direction: 'up'}));
    const down = button('↓', () => act({action: 'move', direction: 'down'}));
    const duplicate = button('Duplicate cell', () => act({action: 'duplicate'}));
    const remove = button('Remove cell', () => act({action: 'remove'}));
    const more = node('details'); more.className = 'notebook-cell-more'; more.append(node('summary', 'Cell actions'), duplicate, remove);
    header.append(title, language, kind, up, down, more); article.append(header, body);
    article.addEventListener('focusin', () => select(cell.id));
    body.addEventListener('input', () => {select(cell.id); resize(body); mutate({action: 'edit', id: cell.id, value: body.value});});
    language.addEventListener('change', () => act({action: 'edit', mode: language.value}));
    return {element: article, title, language, kind, body, up, down, duplicate, remove};
  }
  function render() {
    const cells = snapshot?.parsed.cells ?? [];
    if (!cells.some(cell => cell.id === selectedId)) selectedId = cells[0]?.id ?? null;
    const ids = new Set(cells.map(cell => cell.id));
    for (const [id, card] of cards) if (!ids.has(id)) {card.element.remove(); cards.delete(id);}
    for (const [index, cell] of cells.entries()) {
      let card = cards.get(cell.id);
      if (!card) {card = createCard(cell); cards.set(cell.id, card);}
      // Keep existing DOM on ordinary edits: focus, caret and scroll must survive.
      if (list.children[index] !== card.element) list.insertBefore(card.element, list.children[index] ?? null);
      card.title.textContent = `Cell ${index + 1}`;
      card.element.setAttribute('aria-label', `Cell ${index + 1}`);
      card.body.setAttribute('aria-label', `Cell ${index + 1} source`);
      card.language.setAttribute('aria-label', `Cell ${index + 1} language`);
      card.language.hidden = isJupyter(); card.kind.hidden = !isJupyter(); card.kind.textContent = cell.mode;
      card.language.value = cell.mode;
      card.up.setAttribute('aria-label', `Move cell ${index + 1} up`); card.up.title = 'Move cell up';
      card.down.setAttribute('aria-label', `Move cell ${index + 1} down`); card.down.title = 'Move cell down';
      if (card.body.value !== cell.value) card.body.value = cell.value;
      resize(card.body);
    }
    count.textContent = `${cells.length} ${cells.length === 1 ? 'cell' : 'cells'}`;
    empty.hidden = cells.length > 0;
    reflect();
  }
  function focusCell() {
    const card = cards.get(selectedId);
    card?.body.focus({preventScroll: true});
    card?.element.scrollIntoView?.({block: 'nearest'});
  }
  function resetHistory() {history = []; historyBytes = 0;}
  function invalidated() {
    if (disposed || ownInput || !path) return;
    epoch++; busy = false; snapshot = null; resetHistory(); show(false); reflect();
    status.textContent = 'Source changed. Choose Cells to inspect the current notebook; earlier cell Undo history was cleared.';
  }
  textarea.addEventListener('input', invalidated);
  const observer = new document.defaultView.MutationObserver(reflect);
  observer.observe(textarea, {attributes: true, attributeFilter: ['disabled', 'readonly']});
  async function showCells() {
    if (disposed || !path || element.hidden) return;
    if (snapshot?.source === textarea.value) {show(true); render(); return;}
    const request = ++epoch, source = textarea.value, openingPath = path;
    busy = true; show(false); reflect(); status.textContent = 'Opening notebook cells…';
    try {
      toolsPromise ??= Promise.resolve().then(loadTools).catch(error => {toolsPromise = null; throw error;});
      const loaded = await toolsPromise;
      if (disposed || request !== epoch || openingPath !== path || source !== textarea.value || element.hidden) return;
      const selectedTools = /\.ipynb$/i.test(openingPath)
        ? {parseNotebookCells: loaded.parseJupyterCells, changeNotebookCell: loaded.changeJupyterCell} : loaded;
      const parsed = selectedTools.parseNotebookCells(source);
      tools = selectedTools; snapshot = {source, parsed}; busy = false; resetHistory();
      selectedId = parsed.cells[0]?.id ?? null; show(true); render();
      status.textContent = parsed.readOnly ? 'This notebook is marked read-only. Its cells can be inspected in Cells or Source.'
        : 'Edit any cell below; the live preview follows your draft. Save keeps a revision.';
    } catch (error) {
      if (disposed || request !== epoch || openingPath !== path || source !== textarea.value || element.hidden) return;
      busy = false; snapshot = null; resetHistory(); show(false); reflect();
      status.textContent = `Cells are unavailable. The original source is preserved. ${error?.message ?? 'Open Source to continue editing.'}`;
    }
  }
  function install(source, parsed, nextId) {
    textarea.value = source;
    snapshot = {source: textarea.value, parsed}; selectedId = nextId;
    ownInput = true;
    try {textarea.dispatchEvent(new document.defaultView.Event('input', {bubbles: true}));}
    finally {ownInput = false;}
    if (textarea.value !== snapshot.source) invalidated();
  }
  function insert(language) {mutate({action: 'insert', ...(selectedId === null ? {} : {id: selectedId}), mode: language, value: ''});}
  function mutate(change) {
    if (!editable()) {reflect(); return;}
    try {
      const previous = snapshot.source;
      const next = tools.changeNotebookCell(previous, change);
      if (next === previous) return;
      const parsed = tools.parseNotebookCells(next);
      const oldIds = new Set(snapshot.parsed.cells.map(cell => cell.id));
      const index = snapshot.parsed.cells.findIndex(cell => cell.id === selectedId);
      let nextId = ['insert', 'duplicate'].includes(change.action)
        ? parsed.cells.find(cell => !oldIds.has(cell.id))?.id ?? selectedId
        : change.action === 'remove' ? parsed.cells[Math.min(index, parsed.cells.length - 1)]?.id ?? null : selectedId;
      if (isJupyter()) {
        if (['insert', 'duplicate'].includes(change.action)) nextId = index + 1;
        else if (change.action === 'move') nextId = index + (change.direction === 'up' ? -1 : 1);
      }
      const bytes = new TextEncoder().encode(previous).byteLength;
      history.push({source: previous, selectedId, bytes}); historyBytes += bytes;
      while (history.length > 10 || historyBytes > HISTORY_BYTES) historyBytes -= history.shift().bytes;
      install(next, parsed, nextId);
      if (!snapshot) return;
      render();
      if (change.action !== 'edit') focusCell();
      status.textContent = 'Draft updated. Save keeps a revision.';
    } catch (error) {
      status.textContent = `Cell change was not applied. ${error?.message ?? 'Open Source to review the original notebook.'}`;
    }
  }
  function hide() {
    epoch++; path = null; busy = false; snapshot = null; selectedId = null; resetHistory();
    cards.clear(); list.replaceChildren(); count.textContent = '';
    element.hidden = true; show(false); reflect();
  }
  return {element,
    open(nextPath) {
      if (disposed) return;
      const jupyter = /\.ipynb$/i.test(nextPath ?? '');
      if (!jupyter && (!/\.html?$/i.test(nextPath ?? '') || !/<notebook(?:\s|>)/i.test(textarea.value))) {hide(); return;}
      if (path === nextPath && snapshot?.source === textarea.value && !element.hidden) {reflect(); return;}
      epoch++; path = nextPath; snapshot = null; selectedId = null; resetHistory(); element.hidden = false;
      jupyterNotice.hidden = !jupyter; javascript.hidden = jupyter;
      mode.setAttribute('aria-label', jupyter ? 'New cell type' : 'New cell language');
      mode.replaceChildren(...(jupyter ? JUPYTER_MODES : MODES).map(value => {const option = node('option', value); option.value = value; return option;}));
      return showCells();
    },
    hide,
    dispose() {if (disposed) return; textarea.removeEventListener('input', invalidated); observer.disconnect(); hide(); disposed = true;}
  };
}
