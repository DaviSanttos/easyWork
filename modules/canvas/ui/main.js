// Canvas pessoal: palco com pan/zoom, post-its, texto, kanban, planilha e blocos.
//
// Fonte da verdade: state.doc (o mesmo Doc que vai no PUT /doc). O DOM e
// reconstruido por renderDoc() apenas em mudancas estruturais; durante drag e
// resize so style.left/top/width/height mudam. O historico guarda snapshots do
// doc em JSON, e o autosave nunca empurra snapshot.

import { fill, h, modal } from "/web/ui.js";

const CSS_HREF = "/modules/canvas/ui/main.css";
const API_PREFIX = "/api/m/canvas";
const AUTOSAVE_MS = 600;
const MAX_HISTORY = 50;
const MAX_ELEMENTS = 300;
const SNAP_SIZE = 20;
const MIN_W = 120;
const MIN_H = 80;
const MAX_W = 4000;
const MAX_H = 4000;
const MIN_ZOOM = 0.2;
const MAX_ZOOM = 2.5;
const MAX_COLS = 30;
const MAX_ROWS = 300;
const MAX_CELLS = 4000;
const MAX_KANBAN_COLS = 8;
const MAX_KANBAN_CARDS = 60;
const MAX_KANBAN_TOTAL = 240;
const MAX_CANVAS_TITLE = 80;
const MAX_ELEMENT_TITLE = 120;
const MAX_COLUMN_TITLE = 80;
const MAX_TEXT = 20000;
const MAX_CARD_TEXT = 2000;
const MAX_CELL_TEXT = 400;
const COORD_LIMIT = 1000000;
const HINT_MS = 2800;

const COLORS = [
  { hex: "#f2c94c", name: "Amarelo" },
  { hex: "#f78da7", name: "Rosa" },
  { hex: "#7c93ff", name: "Azul" },
  { hex: "#6fcf97", name: "Verde" },
  { hex: "#bb86fc", name: "Roxo" },
  { hex: "#ffa46b", name: "Laranja" },
];

const TYPE_META = {
  note: { label: "Nota", w: 260, h: 200, color: "#f2c94c" },
  text: { label: "Texto", w: 320, h: 120, color: "#7c93ff" },
  kanban: { label: "Kanban", w: 560, h: 340, color: "#7c93ff" },
  sheet: { label: "Planilha", w: 560, h: 340, color: "#6fcf97" },
  frame: { label: "Bloco", w: 620, h: 420, color: "#8b93a7" },
};

const TYPE_ORDER = ["note", "text", "kanban", "sheet", "frame"];

const SHORTCUTS = [
  ["Delete", "Excluir seleção"],
  ["Ctrl+D", "Duplicar"],
  ["Ctrl+Z", "Desfazer"],
  ["Ctrl+Shift+Z", "Refazer"],
  ["Ctrl+Y", "Refazer"],
  ["Ctrl+S", "Salvar agora"],
  ["Esc", "Desselecionar"],
  ["Setas", "Mover 1px (Shift: 10px)"],
  ["Ctrl+= / Ctrl+-", "Zoom"],
  ["Espaço + arrastar", "Mover o canvas"],
];

let dispose = null;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="canvas"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "canvas";
  document.head.append(link);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function clampInt(value, min, max) {
  return Math.round(clamp(value, min, max));
}

function uid() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `el${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

function isHex(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}

function hexToRgb(hex) {
  const clean = isHex(hex) ? hex.slice(1) : "7c93ff";
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ].join(", ");
}

function parseTime(value) {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? value : value * 1000;
  }
  if (typeof value === "string" && value) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return NaN;
}

function relAgo(value) {
  const ms = parseTime(value);
  if (!Number.isFinite(ms)) return "agora";
  const secs = Math.max(0, (Date.now() - ms) / 1000);
  if (secs < 60) return "agora";
  if (secs < 3600) return `há ${Math.max(1, Math.round(secs / 60))} min`;
  if (secs < 86400) return `há ${Math.round(secs / 3600)} h`;
  return `há ${Math.round(secs / 86400)} d`;
}

function clockHM(value) {
  const ms = parseTime(value);
  const date = Number.isFinite(ms) ? new Date(ms) : new Date();
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function typeLabel(type) {
  return Object.prototype.hasOwnProperty.call(TYPE_META, type) ? TYPE_META[type].label : "Bloco";
}

function isEditableTarget(target) {
  if (!target || target.nodeType !== 1) return false;
  if (target.isContentEditable) return true;
  return !!target.closest("input, textarea, select, [contenteditable='true']");
}

function isActionTarget(target) {
  if (!target || target.nodeType !== 1) return false;
  return !!target.closest("button, a, input, textarea, select, [contenteditable='true']");
}

function previewFromDoc(doc) {
  if (!doc || !Array.isArray(doc.elements)) return "";
  for (const element of doc.elements) {
    let text = "";
    if (element.type === "note" || element.type === "text") {
      text = String((element.data && element.data.text) || "");
    } else if (element.type === "kanban") {
      const columns = (element.data && element.data.columns) || [];
      for (const column of columns) {
        if (column.title) { text = column.title; break; }
        for (const card of column.cards || []) {
          if (card.text) { text = card.text; break; }
        }
        if (text) break;
      }
    } else if (element.type === "sheet") {
      const cells = (element.data && element.data.cells) || {};
      for (const value of Object.values(cells)) {
        if (value) { text = value; break; }
      }
    } else if (element.type === "frame") {
      text = element.title || "";
    }
    text = text.replace(/\s+/g, " ").trim();
    if (text) return text.slice(0, 72);
  }
  return "";
}

function defaultKanban() {
  return {
    columns: ["A fazer", "Fazendo", "Feito"].map((title) => ({
      id: uid(),
      title,
      cards: [],
    })),
  };
}

function defaultData(type) {
  if (type === "note" || type === "text") {
    return type === "text" ? { text: "", size: "body" } : { text: "" };
  }
  if (type === "kanban") return defaultKanban();
  if (type === "sheet") return { cols: 6, rows: 4, header: true, cells: {} };
  return {};
}

function defaultView() {
  return { x: 0, y: 0, zoom: 1, grid: true, snap: false };
}

function normalizeView(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const view = defaultView();
  if (Number.isFinite(Number(src.x))) view.x = clamp(Number(src.x), -COORD_LIMIT, COORD_LIMIT);
  if (Number.isFinite(Number(src.y))) view.y = clamp(Number(src.y), -COORD_LIMIT, COORD_LIMIT);
  if (Number.isFinite(Number(src.zoom))) view.zoom = clamp(Number(src.zoom), MIN_ZOOM, MAX_ZOOM);
  if (typeof src.grid === "boolean") view.grid = src.grid;
  if (typeof src.snap === "boolean") view.snap = src.snap;
  return view;
}

function normalizeKanban(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const columns = Array.isArray(src.columns) ? src.columns.slice(0, MAX_KANBAN_COLS) : [];
  return {
    columns: columns.map((column) => {
      const col = column && typeof column === "object" ? column : {};
      const cards = Array.isArray(col.cards) ? col.cards.slice(0, MAX_KANBAN_CARDS) : [];
      return {
        id: typeof col.id === "string" && col.id ? col.id : uid(),
        title: String(col.title == null ? "" : col.title).slice(0, MAX_COLUMN_TITLE),
        cards: cards.map((card) => {
          const item = card && typeof card === "object" ? card : {};
          return {
            id: typeof item.id === "string" && item.id ? item.id : uid(),
            text: String(item.text == null ? "" : item.text).slice(0, MAX_CARD_TEXT),
          };
        }),
      };
    }),
  };
}

function normalizeSheet(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const cols = clampInt(Number(src.cols) || 6, 1, MAX_COLS);
  const rows = clampInt(Number(src.rows) || 4, 1, MAX_ROWS);
  const cells = {};
  let used = 0;
  const rawCells = src.cells && typeof src.cells === "object" ? src.cells : {};
  for (const [key, value] of Object.entries(rawCells)) {
    const match = /^(\d+),(\d+)$/.exec(key);
    if (!match) continue;
    const r = Number(match[1]);
    const c = Number(match[2]);
    if (r >= rows || c >= cols) continue;
    if (used >= MAX_CELLS) break;
    if (typeof value !== "string" || !value) continue;
    cells[`${r},${c}`] = value.slice(0, MAX_CELL_TEXT);
    used += 1;
  }
  return { cols, rows, header: src.header !== false, cells };
}

function normalizeElement(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.type !== "string" || !Object.prototype.hasOwnProperty.call(TYPE_META, raw.type)) return null;
  const type = raw.type;
  const meta = TYPE_META[type];
  const data = raw.data && typeof raw.data === "object" ? raw.data : {};
  let normalizedData = {};
  if (type === "note") normalizedData = { text: String(data.text == null ? "" : data.text).slice(0, MAX_TEXT) };
  else if (type === "text") {
    normalizedData = {
      text: String(data.text == null ? "" : data.text).slice(0, MAX_TEXT),
      size: ["h1", "h2", "body"].includes(data.size) ? data.size : "body",
    };
  } else if (type === "kanban") normalizedData = normalizeKanban(data);
  else if (type === "sheet") normalizedData = normalizeSheet(data);
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : uid(),
    type,
    x: Number.isFinite(Number(raw.x)) ? clampInt(Number(raw.x), -COORD_LIMIT, COORD_LIMIT) : 0,
    y: Number.isFinite(Number(raw.y)) ? clampInt(Number(raw.y), -COORD_LIMIT, COORD_LIMIT) : 0,
    w: clampInt(Number(raw.w) || meta.w, MIN_W, MAX_W),
    h: clampInt(Number(raw.h) || meta.h, MIN_H, MAX_H),
    z: clampInt(Number(raw.z) || 0, 0, 100000),
    color: isHex(raw.color) ? raw.color : meta.color,
    title: String(raw.title == null ? "" : raw.title).slice(0, MAX_ELEMENT_TITLE),
    locked: raw.locked === true,
    data: normalizedData,
  };
}

function normalizeDoc(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const elements = Array.isArray(src.elements)
    ? src.elements.slice(0, MAX_ELEMENTS).map(normalizeElement).filter(Boolean)
    : [];
  return { version: 1, view: normalizeView(src.view), elements };
}

export async function mount(el, ctx) {
  if (dispose) {
    try { dispose(); } catch { /* mount anterior ja saiu */ }
    dispose = null;
  }
  ensureCss();

  const ac = new AbortController();
  const signal = ac.signal;

  const state = {
    canvases: [],
    current: null,
    doc: null,
    selection: new Set(),
    primary: null,
    nodes: new Map(),
    titleNodes: new Map(),
    historyPast: [],
    historyFuture: [],
    saveTimer: 0,
    saveChain: Promise.resolve(true),
    dirty: false,
    saveStatus: { kind: "idle", at: 0, message: "" },
    listLoading: true,
    listError: null,
    docLoading: false,
    docError: null,
    pendingId: null,
    openSeq: 0,
    filter: "",
    renamingId: null,
    inspectorOpen: true,
    space: false,
    gesture: null,
    disposed: false,
  };

  const historyFields = new WeakSet();
  let toastTimer = 0;
  let railTimer = 0;

  // --- shell ---------------------------------------------------------------

  const addBtns = new Map();
  const titleLabel = h("span", { class: "cv-toolbar-title" }, "Canvas");
  const zoomLabel = h("span", { class: "cv-zoom-label", "aria-live": "off" }, "—");
  const statusBtn = h("button", {
    type: "button",
    class: "cv-status is-idle",
    title: "Ctrl+S salva agora",
    "aria-live": "polite",
    onclick: () => { flushSave(true); },
  }, "Pronto");

  const undoBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Desfazer (Ctrl+Z)",
    "aria-label": "Desfazer", onclick: () => undo(),
  }, "↶");
  const redoBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Refazer (Ctrl+Shift+Z)",
    "aria-label": "Refazer", onclick: () => redo(),
  }, "↷");
  const zoomOutBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Diminuir zoom (Ctrl+-)",
    "aria-label": "Diminuir zoom", onclick: () => zoomBy(1 / 1.2),
  }, "−");
  const zoomInBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Aumentar zoom (Ctrl+=)",
    "aria-label": "Aumentar zoom", onclick: () => zoomBy(1.2),
  }, "+");
  const fitBtn = h("button", {
    type: "button", class: "cv-btn", title: "Ajustar o conteúdo à tela",
    "aria-label": "Ajustar canvas", onclick: () => fitView(),
  }, "Ajustar");
  const inspectorBtn = h("button", {
    type: "button", class: "cv-btn", title: "Mostrar ou esconder o inspetor",
    "aria-label": "Alternar inspetor", "aria-pressed": "true",
    onclick: () => toggleInspector(),
  }, "Inspetor");

  function addButton(type, label) {
    const button = h("button", {
      type: "button",
      class: "cv-btn",
      title: `Adicionar ${label}`,
      "aria-label": `Adicionar ${label}`,
      onclick: () => addElement(type),
    }, `+ ${label}`);
    addBtns.set(type, button);
    return button;
  }

  const toolbar = h("div", { class: "cv-toolbar", role: "toolbar", "aria-label": "Barra do canvas" },
    h("div", { class: "cv-tgroup" },
      titleLabel,
      h("span", { class: "cv-sep", "aria-hidden": "true" })),
    h("div", { class: "cv-tgroup cv-add-group" },
      addButton("note", "Nota"),
      addButton("text", "Texto"),
      addButton("kanban", "Kanban"),
      addButton("sheet", "Planilha"),
      addButton("frame", "Bloco")),
    h("span", { class: "cv-sep", "aria-hidden": "true" }),
    h("div", { class: "cv-tgroup" },
      zoomOutBtn, zoomLabel, zoomInBtn, fitBtn),
    h("span", { class: "cv-sep", "aria-hidden": "true" }),
    h("div", { class: "cv-tgroup" }, undoBtn, redoBtn),
    h("span", { class: "cv-spacer" }),
    statusBtn,
    inspectorBtn);

  const railCount = h("span", { class: "cv-rail-count" });
  const filterInput = h("input", {
    type: "search",
    class: "cv-filter",
    placeholder: "Filtrar por título",
    "aria-label": "Filtrar canvases por título",
    autocomplete: "off",
    oninput: (e) => { state.filter = e.target.value; renderRailList(); },
  });
  const newBtn = h("button", {
    type: "button",
    class: "cv-btn cv-primary cv-new",
    onclick: () => createCanvas(),
  }, "+ Novo canvas");
  const railList = h("div", { class: "cv-rail-list", role: "list", "aria-label": "Canvases" });
  const rail = h("aside", { class: "cv-rail", "aria-label": "Canvases" },
    h("div", { class: "cv-rail-head" },
      h("span", { class: "cv-rail-title" }, "Canvases"),
      railCount),
    newBtn,
    filterInput,
    railList);

  const world = h("div", { class: "cv-world" });
  const overlay = h("div", { class: "cv-stage-overlay" });
  const stage = h("div", {
    class: "cv-stage", tabindex: "0", "aria-label": "Palco do canvas",
  }, world, overlay);
  const inspector = h("aside", { class: "cv-inspector", "aria-label": "Inspetor" });
  const body = h("div", { class: "cv-body" }, rail, stage, inspector);
  const shell = h("div", { class: "cv-shell" }, toolbar, body);

  fill(el, shell);

  // --- status/toast --------------------------------------------------------

  function renderStatus() {
    const status = state.saveStatus;
    statusBtn.classList.remove("is-idle", "is-saving", "is-saved", "is-error");
    if (status.kind === "saving") {
      statusBtn.textContent = "Salvando…";
      statusBtn.classList.add("is-saving");
      statusBtn.title = "Aguardando o servidor local.";
    } else if (status.kind === "error") {
      statusBtn.textContent = "Erro — tentar de novo";
      statusBtn.classList.add("is-error");
      statusBtn.title = `${status.message || "Falha ao salvar"} — clique para tentar de novo`;
    } else if (status.kind === "saved") {
      statusBtn.textContent = `Salvo ${clockHM(status.at)}`;
      statusBtn.classList.add("is-saved");
      statusBtn.title = "Tudo salvo. Ctrl+S salva agora.";
    } else {
      statusBtn.textContent = "Pronto";
      statusBtn.classList.add("is-idle");
      statusBtn.title = "Ctrl+S salva agora.";
    }
  }

  function setStatus(kind, at = Date.now(), message = "") {
    if (kind === "saving" && state.saveStatus.kind === "saving") return;
    state.saveStatus = { kind, at, message };
    renderStatus();
  }

  function toast(message, ms = HINT_MS) {
    if (state.disposed) return;
    if (toastTimer) clearTimeout(toastTimer);
    let node = stage.querySelector(".cv-toast");
    if (!node) {
      node = h("div", { class: "cv-toast", role: "status", "aria-live": "polite" });
      stage.append(node);
    }
    node.textContent = message;
    node.hidden = false;
    toastTimer = setTimeout(() => {
      toastTimer = 0;
      if (node && node.isConnected) node.hidden = true;
    }, ms);
  }

  // --- persistencia --------------------------------------------------------

  function payloadDoc() {
    return JSON.parse(JSON.stringify(state.doc));
  }

  function scheduleSave() {
    if (!state.doc || !state.current) return;
    state.dirty = true;
    setStatus("saving");
    if (state.saveTimer) clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      state.saveTimer = 0;
      flushSave();
    }, AUTOSAVE_MS);
  }

  function flushSave(force = false) {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    if (!state.current || !state.doc) return Promise.resolve(true);
    if (!state.dirty && !force) {
      return state.saveChain.then((ok) => {
        if (ok === false) return false;
        if (state.dirty) return flushSave();
        return true;
      });
    }
    const job = {
      id: state.current.id,
      title: state.current.title,
      doc: payloadDoc(),
      docRef: state.doc,
      elementCount: state.doc.elements.length,
    };
    state.dirty = false;
    state.saveChain = state.saveChain
      .then(() => doSave(job))
      .catch(() => false);
    return state.saveChain;
  }

  async function doSave(job) {
    if (state.disposed) return true;
    setStatus("saving");
    try {
      const rec = await ctx.api("/doc", {
        method: "PUT",
        body: { id: job.id, title: job.title, doc: job.doc },
      });
      if (state.disposed) return true;
      if (!state.current || state.current.id !== rec.id) return true;
      state.current = {
        ...state.current,
        id: rec.id,
        created_at: rec.created_at,
        updated_at: rec.updated_at,
        doc: state.current.doc,
      };
      upsertList({
        id: rec.id,
        title: state.current.title,
        updated_at: rec.updated_at,
        element_count: job.elementCount,
        preview: previewFromDoc(job.docRef),
      });
      if (!state.dirty) setStatus("saved", parseTime(rec.updated_at) || Date.now());
      updateChrome();
      return true;
    } catch (err) {
      if (state.disposed) return false;
      state.dirty = true;
      setStatus("error", Date.now(), err && err.message ? err.message : "Falha ao salvar.");
      return false;
    }
  }

  // keepalive nao passa por ctx.api porque precisa de fetch direto com keepalive.
  function flushKeepalive() {
    if (state.saveTimer) {
      clearTimeout(state.saveTimer);
      state.saveTimer = 0;
    }
    if (!state.current || !state.doc || !state.dirty) return;
    const body = JSON.stringify({
      id: state.current.id,
      title: state.current.title,
      doc: state.doc,
    });
    state.dirty = false;
    try {
      fetch(`${API_PREFIX}/doc`, {
        method: "PUT",
        keepalive: true,
        headers: { "Content-Type": "application/json", "X-EasyWork": "1" },
        body,
      }).then((res) => {
        if (state.disposed) return;
        if (res.ok) {
          if (!state.dirty) setStatus("saved", Date.now());
        } else {
          state.dirty = true;
          setStatus("error", Date.now(), "Falha ao salvar.");
        }
      }).catch(() => {
        if (state.disposed) return;
        state.dirty = true;
        setStatus("error", Date.now(), "Sem conexão com o servidor local.");
      });
    } catch { /* navegador saindo: nao ha o que fazer */ }
  }

  // --- historico -----------------------------------------------------------

  function snapshot() {
    return JSON.stringify(state.doc);
  }

  function pushHistory() {
    if (!state.doc) return;
    const snap = snapshot();
    const past = state.historyPast;
    if (past.length && past[past.length - 1] === snap) {
      state.historyFuture.length = 0;
      updateChrome();
      return;
    }
    past.push(snap);
    if (past.length > MAX_HISTORY) past.shift();
    state.historyFuture.length = 0;
    updateChrome();
  }

  function resetHistory() {
    state.historyPast.length = 0;
    state.historyFuture.length = 0;
    updateChrome();
  }

  function restoreSnapshot(text) {
    let parsed;
    try { parsed = JSON.parse(text); } catch { return; }
    state.doc = normalizeDoc(parsed);
    const ids = new Set(state.doc.elements.map((element) => element.id));
    state.selection = new Set([...state.selection].filter((id) => ids.has(id)));
    const primaryStillThere = state.primary && ids.has(state.primary);
    if (!primaryStillThere) {
      state.primary = state.selection.size ? [...state.selection][state.selection.size - 1] : null;
    }
    renderDoc();
    scheduleSave();
  }

  function undo() {
    if (!state.doc || !state.historyPast.length) return;
    const current = snapshot();
    const previous = state.historyPast.pop();
    state.historyFuture.push(current);
    restoreSnapshot(previous);
    updateChrome();
  }

  function redo() {
    if (!state.doc || !state.historyFuture.length) return;
    const current = snapshot();
    const next = state.historyFuture.pop();
    state.historyPast.push(current);
    if (state.historyPast.length > MAX_HISTORY) state.historyPast.shift();
    restoreSnapshot(next);
    updateChrome();
  }

  // --- view / zoom ---------------------------------------------------------

  function applyView() {
    if (!state.doc) {
      world.style.transform = "";
      stage.classList.remove("cv-grid-on");
      zoomLabel.textContent = "—";
      return;
    }
    const view = state.doc.view;
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
    stage.classList.toggle("cv-grid-on", !!view.grid);
    if (view.grid) {
      const size = `${SNAP_SIZE * view.zoom}px ${SNAP_SIZE * view.zoom}px`;
      stage.style.backgroundSize = size;
      stage.style.backgroundPosition = `${view.x}px ${view.y}px`;
    } else {
      stage.style.backgroundSize = "";
      stage.style.backgroundPosition = "";
    }
    zoomLabel.textContent = `${Math.round(view.zoom * 100)}%`;
    zoomOutBtn.disabled = !state.doc || view.zoom <= MIN_ZOOM + 0.001;
    zoomInBtn.disabled = !state.doc || view.zoom >= MAX_ZOOM - 0.001;
  }

  function zoomAt(clientX, clientY, factor) {
    if (!state.doc) return;
    const view = state.doc.view;
    const rect = stage.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const next = clamp(view.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    if (Math.abs(next - view.zoom) < 0.0001) return;
    const wx = (sx - view.x) / view.zoom;
    const wy = (sy - view.y) / view.zoom;
    view.zoom = next;
    view.x = clamp(sx - wx * next, -COORD_LIMIT, COORD_LIMIT);
    view.y = clamp(sy - wy * next, -COORD_LIMIT, COORD_LIMIT);
    applyView();
    scheduleSave();
  }

  function zoomBy(factor) {
    if (!state.doc) return;
    const rect = stage.getBoundingClientRect();
    zoomAt(rect.left + rect.width / 2, rect.top + rect.height / 2, factor);
  }

  function fitView() {
    if (!state.doc) return;
    const view = state.doc.view;
    const elements = state.doc.elements;
    if (!elements.length) {
      view.zoom = 1;
      view.x = 24;
      view.y = 24;
      applyView();
      scheduleSave();
      return;
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of elements) {
      minX = Math.min(minX, item.x);
      minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.w);
      maxY = Math.max(maxY, item.y + item.h);
    }
    const width = Math.max(1, maxX - minX);
    const height = Math.max(1, maxY - minY);
    const pad = 48;
    const cw = Math.max(200, stage.clientWidth);
    const ch = Math.max(160, stage.clientHeight);
    const zoom = clamp(Math.min((cw - pad * 2) / width, (ch - pad * 2) / height), MIN_ZOOM, MAX_ZOOM);
    view.zoom = zoom;
    view.x = clamp((cw - width * zoom) / 2 - minX * zoom, -COORD_LIMIT, COORD_LIMIT);
    view.y = clamp((ch - height * zoom) / 2 - minY * zoom, -COORD_LIMIT, COORD_LIMIT);
    applyView();
    scheduleSave();
  }

  // --- rail ----------------------------------------------------------------

  function renderRail() {
    railCount.textContent = state.canvases.length ? String(state.canvases.length) : "";
    newBtn.disabled = state.listLoading;
    filterInput.disabled = state.listLoading && !state.canvases.length;
    if (state.listLoading) {
      fill(railList,
        h("div", { class: "cv-skel cv-rail-skel" },
          h("div", { class: "cv-skel-line w80" }),
          h("div", { class: "cv-skel-line w60" }),
          h("div", { class: "cv-skel-line w80" }),
          h("div", { class: "cv-skel-line w50" })));
      return;
    }
    if (state.listError) {
      fill(railList, h("div", { class: "cv-rail-note" }, "Não consegui carregar a lista."));
      return;
    }
    if (!state.canvases.length) {
      fill(railList, h("div", { class: "cv-rail-note" }, "Nenhum canvas ainda."));
      return;
    }
    renderRailList();
  }

  function renderRailList() {
    if (state.listLoading || state.listError || !state.canvases.length) return;
    const query = state.filter.trim().toLowerCase();
    const items = state.canvases.filter((canvas) => {
      if (!query) return true;
      return String(canvas.title || "").toLowerCase().includes(query);
    });
    if (!items.length) {
      fill(railList, h("div", { class: "cv-rail-note" }, "Nenhum canvas com esse título."));
      return;
    }
    const rows = items.map((canvas) => {
      const current = state.current && state.current.id === canvas.id;
      const item = h("div", {
        class: `cv-rail-item${current ? " on" : ""}`,
        role: "listitem",
        "data-id": canvas.id,
      });
      if (state.renamingId === canvas.id) {
        const input = h("input", {
          type: "text",
          class: "cv-rail-rename",
          value: canvas.title || "",
          maxlength: String(MAX_CANVAS_TITLE),
          "aria-label": "Novo título do canvas",
        });
        let done = false;
        const commit = () => {
          if (done) return;
          done = true;
          const title = input.value.trim();
          state.renamingId = null;
          if (title && title !== canvas.title) renameCanvas(canvas.id, title);
          else renderRailList();
        };
        const cancel = () => {
          if (done) return;
          done = true;
          state.renamingId = null;
          renderRailList();
        };
        input.addEventListener("keydown", (e) => {
          if (e.key === "Enter") { e.preventDefault(); commit(); }
          else if (e.key === "Escape") { e.preventDefault(); cancel(); }
        });
        input.addEventListener("blur", commit);
        item.append(input);
      } else {
        const open = h("button", {
          type: "button",
          class: "cv-rail-open",
          title: canvas.title || "Sem título",
          onclick: () => openCanvas(canvas.id),
        },
          h("span", { class: "cv-rail-name" }, canvas.title || "Sem título"),
          h("span", { class: "cv-rail-meta" },
            `atualizado ${relAgo(canvas.updated_at)} · ${Number(canvas.element_count) || 0} ${(Number(canvas.element_count) || 0) === 1 ? "elemento" : "elementos"}`),
          canvas.preview ? h("span", { class: "cv-rail-preview" }, canvas.preview) : null);
        const actions = h("div", { class: "cv-rail-actions" },
          h("button", {
            type: "button", class: "cv-rail-act", title: "Renomear canvas",
            "aria-label": `Renomear ${canvas.title || "canvas"}`,
            onclick: (e) => { e.stopPropagation(); startRename(canvas.id); },
          }, "Renomear"),
          h("button", {
            type: "button", class: "cv-rail-act", title: "Duplicar canvas",
            "aria-label": `Duplicar ${canvas.title || "canvas"}`,
            onclick: (e) => { e.stopPropagation(); duplicateCanvas(canvas.id); },
          }, "Duplicar"),
          h("button", {
            type: "button", class: "cv-rail-act danger", title: "Excluir canvas",
            "aria-label": `Excluir ${canvas.title || "canvas"}`,
            onclick: (e) => { e.stopPropagation(); confirmDeleteCanvas(canvas.id); },
          }, "Excluir"));
        item.append(open, actions);
      }
      return item;
    });
    fill(railList, ...rows);
    if (state.renamingId) {
      const input = railList.querySelector(".cv-rail-rename");
      if (input) {
        input.focus();
        input.select();
      }
    }
  }

  function startRename(id) {
    state.renamingId = id;
    renderRailList();
  }

  function upsertList(record) {
    if (!record || !record.id) return;
    const existing = state.canvases.find((canvas) => canvas.id === record.id);
    const elementCount = record.element_count != null
      ? Number(record.element_count)
      : (record.doc && Array.isArray(record.doc.elements) ? record.doc.elements.length : 0);
    const next = {
      id: record.id,
      title: String(record.title || (existing && existing.title) || "Sem título").slice(0, MAX_CANVAS_TITLE),
      updated_at: record.updated_at || (existing && existing.updated_at) || new Date().toISOString(),
      element_count: Number.isFinite(elementCount) ? elementCount : 0,
      preview: record.preview != null ? record.preview : (existing && existing.preview) || "",
    };
    if (existing) Object.assign(existing, next);
    else state.canvases.unshift(next);
    if (!state.listLoading && !state.listError && !state.renamingId) renderRailList();
  }

  function removeFromList(id) {
    state.canvases = state.canvases.filter((canvas) => canvas.id !== id);
  }

  // --- estados do palco ----------------------------------------------------

  function renderStageOverlay() {
    const worldVisible = !!state.doc && !state.docLoading && !state.docError && !state.listError;
    world.hidden = !worldVisible;
    overlay.className = "cv-stage-overlay";
    if (state.listError) {
      fill(overlay, h("div", { class: "cv-overlay-card" },
        ctx.errorView(state.listError),
        h("button", { type: "button", class: "cv-btn", onclick: () => boot() }, "Tentar de novo")));
      overlay.hidden = false;
      return;
    }
    if (state.listLoading) {
      fill(overlay, h("div", { class: "cv-skel" },
        h("div", { class: "cv-skel-line w80" }),
        h("div", { class: "cv-skel-line w60" }),
        h("div", { class: "cv-skel-line w70" }),
        h("div", { class: "cv-skel-line w40" })));
      overlay.hidden = false;
      return;
    }
    if (state.docError) {
      fill(overlay, h("div", { class: "cv-overlay-card" },
        ctx.errorView(state.docError),
        h("button", {
          type: "button", class: "cv-btn",
          onclick: () => retryOpen(),
        }, "Tentar de novo")));
      overlay.hidden = false;
      return;
    }
    if (state.docLoading) {
      fill(overlay, h("div", { class: "cv-overlay-card" },
        h("p", { class: "cv-muted" }, "Carregando canvas…")));
      overlay.hidden = false;
      return;
    }
    if (!state.current) {
      fill(overlay, h("div", { class: "cv-overlay-card" },
        h("h2", null, "Nenhum canvas ainda"),
        h("p", { class: "cv-muted" }, "Crie um canvas para começar a anotar, planejar ou desenhar."),
        h("button", { type: "button", class: "cv-btn cv-primary", onclick: () => createCanvas() }, "+ Novo canvas")));
      overlay.hidden = false;
      return;
    }
    if (!state.doc) {
      fill(overlay, h("div", { class: "cv-overlay-card" },
        h("p", { class: "cv-muted" }, "Escolha um canvas na lista.")));
      overlay.hidden = false;
      return;
    }
    if (!state.doc.elements.length) {
      overlay.className = "cv-stage-overlay cv-hint";
      fill(overlay, h("div", { class: "cv-empty-hint" },
        h("strong", null, "Canvas vazio"),
        h("span", null, "Clique em + Nota para começar.")));
      overlay.hidden = false;
      return;
    }
    fill(overlay);
    overlay.hidden = true;
  }

  // --- render do mundo -----------------------------------------------------

  function applyGeometry(node, element) {
    node.style.left = `${Math.round(element.x)}px`;
    node.style.top = `${Math.round(element.y)}px`;
    node.style.width = `${Math.round(element.w)}px`;
    node.style.height = `${Math.round(element.h)}px`;
    // Frames sempre abaixo dos demais, mas ainda ordenaveis entre si.
    node.style.zIndex = String(element.type === "frame" ? element.z - 100000 : element.z + 1);
  }

  function applyColor(node, element) {
    node.style.setProperty("--cv-color", element.color);
    node.style.setProperty("--cv-rgb", hexToRgb(element.color));
  }

  function renderDoc(afterRender) {
    state.nodes.clear();
    state.titleNodes.clear();
    fill(world);
    if (!state.doc) {
      applyView();
      renderStageOverlay();
      renderInspector();
      updateChrome();
      if (afterRender) afterRender();
      return;
    }
    const ordered = [...state.doc.elements].sort((a, b) => {
      const aFrame = a.type === "frame" ? 0 : 1;
      const bFrame = b.type === "frame" ? 0 : 1;
      if (aFrame !== bFrame) return aFrame - bFrame;
      return a.z - b.z;
    });
    for (const element of ordered) {
      const node = buildElement(element);
      state.nodes.set(element.id, node);
      world.append(node);
    }
    applyView();
    updateSelectionClasses();
    renderStageOverlay();
    renderInspector();
    updateChrome();
    if (afterRender) afterRender();
  }

  function elementNode(element) {
    const node = h("div", {
      class: `cv-el cv-el-${element.type} cv-${element.type}${state.selection.has(element.id) ? " cv-sel" : ""}${element.locked ? " cv-locked" : ""}`,
      "data-id": element.id,
      role: "group",
      "aria-label": `${typeLabel(element.type)}${element.title ? `: ${element.title}` : ""}${element.locked ? " (bloqueado)" : ""}`,
    });
    applyGeometry(node, element);
    applyColor(node, element);
    node.addEventListener("pointerdown", (e) => onElementPointerDown(e, element));
    const resize = h("div", { class: "cv-resize", title: "Redimensionar", "aria-hidden": "true" });
    resize.addEventListener("pointerdown", (e) => onResizePointerDown(e, element));
    node.append(resize);
    return node;
  }

  function head(element, kindText) {
    const placeholder = !element.title;
    const title = h("span", {
      class: `cv-el-title${placeholder ? " is-placeholder" : ""}`,
    }, element.title || typeLabel(element.type));
    state.titleNodes.set(element.id, title);
    return h("div", { class: "cv-el-head" },
      title,
      kindText ? h("span", { class: "cv-el-kind" }, kindText) : null);
  }

  function wireElementField(input, element) {
    input.addEventListener("pointerdown", (e) => e.stopPropagation());
    input.addEventListener("focus", () => {
      if (!historyFields.has(input)) {
        historyFields.add(input);
        pushHistory();
      }
      if (element && !state.selection.has(element.id)) selectOnly(element.id);
    });
    return input;
  }

  function buildElement(element) {
    if (element.type === "note") return buildNote(element);
    if (element.type === "text") return buildText(element);
    if (element.type === "frame") return buildFrame(element);
    if (element.type === "kanban") return buildKanban(element);
    return buildSheet(element);
  }

  function buildNote(element) {
    const node = elementNode(element);
    const text = h("textarea", {
      class: "cv-note-text",
      placeholder: "Escreva uma nota…",
      "aria-label": "Texto da nota",
      maxlength: String(MAX_TEXT),
    });
    text.value = element.data.text || "";
    text.addEventListener("input", () => {
      element.data.text = text.value.slice(0, MAX_TEXT);
      scheduleSave();
    });
    wireElementField(text, element);
    node.append(head(element), text);
    return node;
  }

  function buildText(element) {
    const node = elementNode(element);
    const text = h("textarea", {
      class: `cv-text-input cv-size-${element.data.size || "body"}`,
      placeholder: "Escreva…",
      "aria-label": "Texto",
      maxlength: String(MAX_TEXT),
    });
    text.value = element.data.text || "";
    text.addEventListener("input", () => {
      element.data.text = text.value.slice(0, MAX_TEXT);
      scheduleSave();
    });
    wireElementField(text, element);
    node.append(head(element, (element.data.size || "body").toUpperCase()), text);
    return node;
  }

  function buildFrame(element) {
    const node = elementNode(element);
    const title = h("span", {
      class: `cv-el-title${element.title ? "" : " is-placeholder"}`,
    }, element.title || "Bloco");
    state.titleNodes.set(element.id, title);
    node.append(h("div", { class: "cv-frame-head" }, title));
    return node;
  }

  function deleteColumn(element, column) {
    const apply = () => {
      pushHistory();
      element.data.columns = element.data.columns.filter((item) => item.id !== column.id);
      renderDoc();
      scheduleSave();
    };
    if (column.cards.length) {
      modal({
        title: "Excluir coluna?",
        content: h("p", { class: "cv-muted" },
          `A coluna "${column.title || "sem título"}" e ${column.cards.length} card(s) serão removidos.`),
        actions: [
          { label: "Cancelar" },
          { label: "Excluir", danger: true, onClick: apply },
        ],
      });
    } else {
      apply();
    }
  }

  function deleteCard(element, column, card) {
    pushHistory();
    column.cards = column.cards.filter((item) => item.id !== card.id);
    renderDoc();
    scheduleSave();
  }

  function kanbanTotal(element) {
    return element.data.columns.reduce((total, column) => total + column.cards.length, 0);
  }

  function addCard(element, column) {
    if (column.cards.length >= MAX_KANBAN_CARDS) {
      toast(`Limite de ${MAX_KANBAN_CARDS} cards por coluna.`);
      return;
    }
    if (kanbanTotal(element) >= MAX_KANBAN_TOTAL) {
      toast(`Limite de ${MAX_KANBAN_TOTAL} cards por kanban.`);
      return;
    }
    pushHistory();
    const card = { id: uid(), text: "" };
    column.cards.push(card);
    renderDoc(() => {
      const node = state.nodes.get(element.id);
      if (!node) return;
      const cardNode = [...node.querySelectorAll("[data-card]")].find((item) => item.dataset.card === card.id);
      const input = cardNode && cardNode.querySelector(".cv-kb-cardtext");
      if (input) {
        historyFields.add(input);
        input.focus();
      }
    });
    scheduleSave();
  }

  function addColumn(element) {
    if (element.data.columns.length >= MAX_KANBAN_COLS) {
      toast(`Limite de ${MAX_KANBAN_COLS} colunas.`);
      return;
    }
    pushHistory();
    const column = { id: uid(), title: `Coluna ${element.data.columns.length + 1}`, cards: [] };
    element.data.columns.push(column);
    renderDoc(() => {
      const node = state.nodes.get(element.id);
      if (!node) return;
      const colNode = [...node.querySelectorAll("[data-col]")].find((item) => item.dataset.col === column.id);
      const input = colNode && colNode.querySelector(".cv-kb-coltitle");
      if (input) {
        historyFields.add(input);
        input.focus();
        input.select();
      }
    });
    scheduleSave();
  }

  function buildKanban(element) {
    const node = elementNode(element);
    const columns = element.data.columns;
    const colsBox = h("div", { class: "cv-kb-cols" });
    colsBox.addEventListener("pointerdown", (e) => e.stopPropagation());

    for (const column of columns) {
      const colNode = h("div", { class: "cv-kb-col", "data-col": column.id });
      const titleInput = h("input", {
        type: "text",
        class: "cv-kb-coltitle",
        value: column.title || "",
        maxlength: String(MAX_COLUMN_TITLE),
        "aria-label": "Título da coluna",
      });
      titleInput.addEventListener("input", () => {
        column.title = titleInput.value.slice(0, MAX_COLUMN_TITLE);
        scheduleSave();
      });
      wireElementField(titleInput, element);
      const removeCol = h("button", {
        type: "button", class: "cv-kb-x", title: "Excluir coluna",
        "aria-label": `Excluir coluna ${column.title || ""}`,
        onclick: (e) => { e.stopPropagation(); deleteColumn(element, column); },
      }, "×");
      const colHead = h("div", { class: "cv-kb-colhead" }, titleInput, removeCol);

      const cardsBox = h("div", { class: "cv-kb-cards" });
      for (const card of column.cards) {
        const cardNode = h("div", { class: "cv-kb-card", "data-card": card.id });
        const text = h("textarea", {
          class: "cv-kb-cardtext",
          rows: "2",
          placeholder: "Card",
          "aria-label": "Texto do card",
          maxlength: String(MAX_CARD_TEXT),
        });
        text.value = card.text || "";
        text.addEventListener("input", () => {
          card.text = text.value.slice(0, MAX_CARD_TEXT);
          scheduleSave();
        });
        wireElementField(text, element);
        const grip = h("span", {
          class: "cv-kb-grip", title: "Arrastar card", "aria-hidden": "true",
        }, "⋮⋮");
        const removeCard = h("button", {
          type: "button", class: "cv-kb-carddel", title: "Excluir card",
          "aria-label": "Excluir card",
          onclick: (e) => { e.stopPropagation(); deleteCard(element, column, card); },
        }, "×");
        cardNode.append(grip, text, removeCard);
        cardNode.addEventListener("pointerdown", (e) => onCardPointerDown(e, element, column, card, cardNode));
        cardsBox.append(cardNode);
      }
      const addCardBtn = h("button", {
        type: "button", class: "cv-kb-addcard", title: "Adicionar card",
        "aria-label": `Adicionar card na coluna ${column.title || ""}`,
        disabled: column.cards.length >= MAX_KANBAN_CARDS,
        onclick: (e) => { e.stopPropagation(); addCard(element, column); },
      }, "+ card");
      colNode.append(colHead, cardsBox, addCardBtn);
      colsBox.append(colNode);
    }

    const addCol = h("button", {
      type: "button", class: "cv-kb-addcol", title: "Adicionar coluna",
      "aria-label": "Adicionar coluna",
      disabled: columns.length >= MAX_KANBAN_COLS,
      onclick: (e) => { e.stopPropagation(); addColumn(element); },
    }, "+ coluna");
    colsBox.append(addCol);

    node.append(head(element, `${columns.length} col.`), colsBox);
    return node;
  }

  function getCell(element, r, c) {
    return element.data.cells[`${r},${c}`] || "";
  }

  function setCell(element, r, c, value) {
    const key = `${r},${c}`;
    const cells = element.data.cells;
    if (!value) {
      delete cells[key];
      return true;
    }
    if (!(key in cells) && Object.keys(cells).length >= MAX_CELLS) {
      toast(`Limite de ${MAX_CELLS} células preenchidas.`);
      return false;
    }
    cells[key] = value.slice(0, MAX_CELL_TEXT);
    return true;
  }

  function sheetInput(element, r, c) {
    const node = state.nodes.get(element.id);
    if (!node) return null;
    return node.querySelector(`input[data-r="${r}"][data-c="${c}"]`);
  }

  function focusCell(element, r, c) {
    const input = sheetInput(element, r, c);
    if (input) input.focus();
  }

  function onSheetKey(element, r, c, e) {
    const rows = element.data.rows;
    const cols = element.data.cols;
    let nr = r;
    let nc = c;
    if (e.key === "ArrowUp") { nr = Math.max(0, r - 1); e.preventDefault(); }
    else if (e.key === "ArrowDown" || e.key === "Enter") { nr = Math.min(rows - 1, r + 1); e.preventDefault(); }
    else if (e.key === "ArrowLeft") { nc = Math.max(0, c - 1); e.preventDefault(); }
    else if (e.key === "ArrowRight") { nc = Math.min(cols - 1, c + 1); e.preventDefault(); }
    else if (e.key === "Tab") {
      e.preventDefault();
      if (e.shiftKey) {
        nc = c - 1;
        if (nc < 0) {
          nc = cols - 1;
          nr = Math.max(0, r - 1);
        }
      } else {
        nc = c + 1;
        if (nc >= cols) {
          nc = 0;
          nr = Math.min(rows - 1, r + 1);
        }
      }
    } else {
      return;
    }
    focusCell(element, nr, nc);
  }

  function buildSheet(element) {
    const node = elementNode(element);
    const rows = element.data.rows;
    const cols = element.data.cols;
    const wrap = h("div", { class: "cv-sh-wrap" });
    const grid = h("div", { class: "cv-sh-grid" });
    grid.style.gridTemplateColumns = `34px repeat(${cols}, 74px)`;
    wrap.append(grid);

    for (let r = 0; r < rows; r += 1) {
      grid.append(h("div", { class: "cv-sh-rownum", "aria-hidden": "true" }, String(r + 1)));
      for (let c = 0; c < cols; c += 1) {
        const input = h("input", {
          type: "text",
          class: `cv-sh-input${r === 0 && element.data.header ? " cv-sh-head" : ""}`,
          "data-r": String(r),
          "data-c": String(c),
          value: getCell(element, r, c),
          maxlength: String(MAX_CELL_TEXT),
          "aria-label": `Célula ${r + 1}, ${c + 1}`,
        });
        input.addEventListener("input", () => {
          if (!setCell(element, r, c, input.value)) {
            input.value = "";
            return;
          }
          scheduleSave();
        });
        input.addEventListener("keydown", (e) => onSheetKey(element, r, c, e));
        wireElementField(input, element);
        grid.append(input);
      }
    }

    const tools = h("div", { class: "cv-sh-tools" });
    const mkTool = (label, title, onClick) => h("button", {
      type: "button", class: "cv-btn cv-mini", title, "aria-label": title,
      onclick: (e) => { e.stopPropagation(); onClick(); },
    }, label);
    tools.append(
      mkTool("+ linha", "Adicionar linha", () => addSheetRow(element, 1)),
      mkTool("− linha", "Remover linha", () => addSheetRow(element, -1)),
      mkTool("+ coluna", "Adicionar coluna", () => addSheetCol(element, 1)),
      mkTool("− coluna", "Remover coluna", () => addSheetCol(element, -1)),
      h("span", { class: "cv-sh-sep" }, `${cols} × ${rows}`));
    tools.addEventListener("pointerdown", (e) => e.stopPropagation());
    wrap.addEventListener("pointerdown", (e) => e.stopPropagation());

    node.append(head(element, `${cols}×${rows}`), wrap, tools);
    return node;
  }

  function addSheetRow(element, delta) {
    const data = element.data;
    if (delta > 0) {
      if (data.rows >= MAX_ROWS) {
        toast(`Limite de ${MAX_ROWS} linhas.`);
        return;
      }
      pushHistory();
      data.rows += 1;
    } else {
      if (data.rows <= 1) return;
      pushHistory();
      data.rows -= 1;
      for (const key of Object.keys(data.cells)) {
        const r = Number(key.split(",")[0]);
        if (r >= data.rows) delete data.cells[key];
      }
    }
    renderDoc();
    scheduleSave();
  }

  function addSheetCol(element, delta) {
    const data = element.data;
    if (delta > 0) {
      if (data.cols >= MAX_COLS) {
        toast(`Limite de ${MAX_COLS} colunas.`);
        return;
      }
      pushHistory();
      data.cols += 1;
    } else {
      if (data.cols <= 1) return;
      pushHistory();
      data.cols -= 1;
      for (const key of Object.keys(data.cells)) {
        const c = Number(key.split(",")[1]);
        if (c >= data.cols) delete data.cells[key];
      }
    }
    renderDoc();
    scheduleSave();
  }

  // --- selecao / inspetor --------------------------------------------------

  function selectedElements() {
    if (!state.doc) return [];
    return state.doc.elements.filter((element) => state.selection.has(element.id));
  }

  function primaryElement() {
    const items = selectedElements();
    if (!items.length) return null;
    return items.find((element) => element.id === state.primary) || items[items.length - 1];
  }

  function updateSelectionClasses() {
    for (const [id, node] of state.nodes) {
      const on = state.selection.has(id);
      node.classList.toggle("cv-sel", on);
      node.setAttribute("aria-selected", on ? "true" : "false");
    }
    stage.classList.toggle("cv-multi", state.selection.size > 1);
  }

  function afterSelection() {
    updateSelectionClasses();
    renderInspector();
    updateChrome();
  }

  function selectOnly(id) {
    state.selection = new Set([id]);
    state.primary = id;
    afterSelection();
  }

  function toggleSelect(id) {
    const next = new Set(state.selection);
    if (next.has(id)) {
      next.delete(id);
      if (state.primary === id) state.primary = next.size ? [...next][next.size - 1] : null;
    } else {
      next.add(id);
      state.primary = id;
    }
    state.selection = next;
    afterSelection();
  }

  function clearSelection() {
    if (!state.selection.size) return;
    state.selection = new Set();
    state.primary = null;
    afterSelection();
  }

  function updateElementTitleNode(element) {
    const node = state.nodes.get(element.id);
    if (!node) return;
    const title = state.titleNodes.get(element.id) || node.querySelector(".cv-el-title");
    if (title) {
      title.textContent = element.title || typeLabel(element.type);
      title.classList.toggle("is-placeholder", !element.title);
    }
    node.setAttribute("aria-label", `${typeLabel(element.type)}${element.title ? `: ${element.title}` : ""}${element.locked ? " (bloqueado)" : ""}`);
  }

  function setGeometry(element, field, value) {
    pushHistory();
    if (field === "w" || field === "h") {
      const min = field === "w" ? MIN_W : MIN_H;
      const max = field === "w" ? MAX_W : MAX_H;
      element[field] = clampInt(value, min, max);
    } else {
      element[field] = clampInt(value, -COORD_LIMIT, COORD_LIMIT);
    }
    const node = state.nodes.get(element.id);
    if (node) applyGeometry(node, element);
    scheduleSave();
    return element[field];
  }

  function numericField(label, value, options = {}) {
    const props = {
      type: "number",
      class: "cv-num",
      value: String(value),
      step: "1",
      "aria-label": label,
    };
    if (options.min != null) props.min = String(options.min);
    if (options.max != null) props.max = String(options.max);
    const input = h("input", props);
    let lastValue = value;
    input.addEventListener("change", () => {
      const n = Number(input.value);
      if (!Number.isFinite(n)) {
        input.value = String(lastValue);
        return;
      }
      const next = options.onCommit(n);
      if (Number.isFinite(next)) {
        lastValue = next;
        input.value = String(next);
      }
    });
    return h("label", { class: "cv-field" }, h("span", null, label), input);
  }

  function commitColor(element, hex) {
    pushHistory();
    element.color = hex;
    const node = state.nodes.get(element.id);
    if (node) applyColor(node, element);
    renderInspector();
    scheduleSave();
  }

  function commitLock(element, locked) {
    pushHistory();
    element.locked = locked;
    renderDoc();
    scheduleSave();
  }

  function commitOrder(front) {
    const items = selectedElements();
    if (!items.length) return;
    pushHistory();
    if (front) {
      const maxZ = state.doc.elements.reduce((max, element) => Math.max(max, element.z), 0);
      items.forEach((element, index) => {
        element.z = clampInt(maxZ + 1 + index, 0, 100000);
      });
    } else {
      const minZ = state.doc.elements.reduce((min, element) => Math.min(min, element.z), 100000);
      items.forEach((element, index) => {
        element.z = clampInt(minZ - 1 - index, 0, 100000);
      });
    }
    renderDoc();
    scheduleSave();
  }

  function deleteSelection() {
    const items = selectedElements();
    if (!items.length) return;
    pushHistory();
    const ids = new Set(items.map((element) => element.id));
    state.doc.elements = state.doc.elements.filter((element) => !ids.has(element.id));
    state.selection = new Set();
    state.primary = null;
    renderDoc();
    scheduleSave();
  }

  function duplicateSelection() {
    const items = selectedElements();
    if (!items.length) return;
    if (state.doc.elements.length + items.length > MAX_ELEMENTS) {
      toast(`Limite de ${MAX_ELEMENTS} elementos`);
      return;
    }
    pushHistory();
    let maxZ = state.doc.elements.reduce((max, element) => Math.max(max, element.z), 0);
    const created = [];
    for (const item of items) {
      const copy = JSON.parse(JSON.stringify(item));
      copy.id = uid();
      copy.x = clampInt(item.x + 24, -COORD_LIMIT, COORD_LIMIT);
      copy.y = clampInt(item.y + 24, -COORD_LIMIT, COORD_LIMIT);
      copy.z = clampInt(maxZ + 1, 0, 100000);
      maxZ = copy.z;
      if (item.title) copy.title = `${item.title} (cópia)`.slice(0, MAX_ELEMENT_TITLE);
      createMissingIds(copy);
      state.doc.elements.push(copy);
      created.push(copy.id);
    }
    state.selection = new Set(created);
    state.primary = created[created.length - 1];
    renderDoc();
    scheduleSave();
  }

  // Cards e colunas do kanban precisam de ids novos para nao colidir com o original.
  function createMissingIds(element) {
    const data = element.data || {};
    if (element.type === "kanban" && Array.isArray(data.columns)) {
      for (const column of data.columns) {
        column.id = uid();
        for (const card of column.cards || []) card.id = uid();
      }
    }
  }

  function nudgeSelection(dx, dy) {
    const items = selectedElements().filter((element) => !element.locked);
    if (!items.length) return;
    pushHistory();
    for (const element of items) {
      element.x = clampInt(element.x + dx, -COORD_LIMIT, COORD_LIMIT);
      element.y = clampInt(element.y + dy, -COORD_LIMIT, COORD_LIMIT);
      const node = state.nodes.get(element.id);
      if (node) applyGeometry(node, element);
    }
    renderInspector();
    scheduleSave();
  }

  function setViewFlag(flag, value) {
    if (!state.doc) return;
    pushHistory();
    state.doc.view[flag] = value;
    applyView();
    renderInspector();
    scheduleSave();
  }

  function toggleInspector() {
    state.inspectorOpen = !state.inspectorOpen;
    shell.classList.toggle("cv-inspector-closed", !state.inspectorOpen);
    inspector.hidden = !state.inspectorOpen;
    inspectorBtn.setAttribute("aria-pressed", state.inspectorOpen ? "true" : "false");
    renderInspector();
  }

  function renderInspector() {
    inspector.hidden = !state.inspectorOpen;
    shell.classList.toggle("cv-inspector-closed", !state.inspectorOpen);
    if (!state.inspectorOpen) {
      fill(inspector);
      return;
    }
    const headEl = h("div", { class: "cv-insp-head" },
      h("h2", null, "Inspetor"),
      h("span", { class: "cv-spacer" }),
      h("button", {
        type: "button", class: "cv-btn cv-mini", title: "Fechar inspetor",
        "aria-label": "Fechar inspetor", onclick: () => toggleInspector(),
      }, "×"));
    if (!state.doc || !state.current) {
      fill(inspector, headEl, h("p", { class: "cv-empty-insp" }, "Abra ou crie um canvas para começar."));
      return;
    }
    const items = selectedElements();
    if (!items.length) {
      fill(inspector, headEl, ...canvasSettings());
      return;
    }
    const primary = primaryElement();
    const parts = [headEl];
    if (items.length > 1) {
      parts.push(h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Seleção múltipla"),
        h("p", { class: "cv-empty-insp" }, `${items.length} elementos selecionados. Shift+clique alterna a seleção.`),
        h("div", { class: "cv-insp-actions" },
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(true) }, "Trazer para frente"),
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(false) }, "Enviar para trás"),
          h("button", { type: "button", class: "cv-btn", onclick: () => duplicateSelection() }, "Duplicar"),
          h("button", { type: "button", class: "cv-btn danger", onclick: () => deleteSelection() }, "Excluir"))));
    } else {
      parts.push(h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Elemento"),
        h("div", { class: "cv-type-pill" }, typeLabel(primary.type))));
      parts.push(...elementSettings(primary));
    }
    fill(inspector, ...parts);
  }

  function canvasSettings() {
    const doc = state.doc;
    const view = doc.view;
    const counts = {};
    for (const element of doc.elements) counts[element.type] = (counts[element.type] || 0) + 1;

    const titleInput = h("input", {
      type: "text",
      class: "cv-canvas-title",
      value: state.current.title || "",
      maxlength: String(MAX_CANVAS_TITLE),
      "aria-label": "Título do canvas",
    });
    titleInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); titleInput.blur(); }
    });
    titleInput.addEventListener("change", () => {
      const title = titleInput.value.trim() || "Sem título";
      if (title !== state.current.title) renameCanvas(state.current.id, title);
      else titleInput.value = state.current.title;
    });

    const gridCheck = h("input", {
      type: "checkbox", checked: view.grid,
      onchange: (e) => setViewFlag("grid", e.target.checked),
    });
    const snapCheck = h("input", {
      type: "checkbox", checked: view.snap,
      onchange: (e) => setViewFlag("snap", e.target.checked),
    });

    return [
      h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Canvas"),
        h("label", { class: "cv-field" },
          h("span", null, "Título"),
          titleInput),
        h("label", { class: "cv-check" }, gridCheck, h("span", null, "Grade")),
        h("label", { class: "cv-check" }, snapCheck, h("span", null, "Snap ao grid (20px)")),
        h("div", { class: "cv-insp-line" }, h("span", null, "Zoom"), h("strong", null, `${Math.round(view.zoom * 100)}%`))),
      h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Estatísticas"),
        h("div", { class: "cv-insp-line" }, h("span", null, "Total"), h("strong", null, String(doc.elements.length))),
        ...TYPE_ORDER.map((type) => h("div", { class: "cv-insp-line" },
          h("span", null, typeLabel(type)),
          h("strong", null, String(counts[type] || 0))))),
      h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Atalhos"),
        h("dl", { class: "cv-keys" },
          ...SHORTCUTS.flatMap(([key, label]) => [
            h("dt", null, h("kbd", null, key)),
            h("dd", null, label),
          ]))),
    ];
  }

  function elementSettings(element) {
    const titleInput = h("input", {
      type: "text",
      class: "cv-el-title-input",
      value: element.title || "",
      maxlength: String(MAX_ELEMENT_TITLE),
      "aria-label": "Título do elemento",
    });
    titleInput.addEventListener("focus", () => {
      if (!historyFields.has(titleInput)) {
        historyFields.add(titleInput);
        pushHistory();
      }
    });
    titleInput.addEventListener("input", () => {
      element.title = titleInput.value.slice(0, MAX_ELEMENT_TITLE);
      updateElementTitleNode(element);
      scheduleSave();
    });

    const parts = [
      h("div", { class: "cv-insp-section" },
        h("label", { class: "cv-field" }, h("span", null, "Título"), titleInput),
        h("div", { class: "cv-row2" },
          numericField("X", element.x, { onCommit: (n) => setGeometry(element, "x", n) }),
          numericField("Y", element.y, { onCommit: (n) => setGeometry(element, "y", n) })),
        h("div", { class: "cv-row2" },
          numericField("Largura", element.w, {
            min: MIN_W, max: MAX_W,
            onCommit: (n) => setGeometry(element, "w", n),
          }),
          numericField("Altura", element.h, {
            min: MIN_H, max: MAX_H,
            onCommit: (n) => setGeometry(element, "h", n),
          }))),
      h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Cor"),
        h("div", { class: "cv-swatches" },
          ...COLORS.map((color) => {
            const swatch = h("button", {
              type: "button",
              class: "cv-swatch",
              title: color.name,
              "aria-label": `Cor ${color.name}`,
              "aria-pressed": element.color.toLowerCase() === color.hex ? "true" : "false",
              onclick: () => commitColor(element, color.hex),
            });
            swatch.style.setProperty("--cv-swatch", color.hex);
            return swatch;
          }))),
      h("div", { class: "cv-insp-section" },
        h("label", { class: "cv-check" },
          h("input", {
            type: "checkbox",
            checked: element.locked,
            onchange: (e) => commitLock(element, e.target.checked),
          }),
          h("span", null, "Bloqueado")),
        h("div", { class: "cv-insp-actions" },
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(true) }, "Trazer para frente"),
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(false) }, "Enviar para trás"),
          h("button", { type: "button", class: "cv-btn", onclick: () => duplicateSelection() }, "Duplicar"),
          h("button", { type: "button", class: "cv-btn danger", onclick: () => deleteSelection() }, "Excluir"))),
    ];

    if (element.type === "text") {
      const select = h("select", {
        class: "cv-select",
        "aria-label": "Tamanho do texto",
        onchange: (e) => {
          pushHistory();
          element.data.size = e.target.value;
          renderDoc();
          scheduleSave();
        },
      },
        h("option", { value: "h1" }, "Título 1"),
        h("option", { value: "h2" }, "Título 2"),
        h("option", { value: "body" }, "Corpo"));
      select.value = element.data.size || "body";
      parts.push(h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Texto"),
        h("label", { class: "cv-field" }, h("span", null, "Tamanho"), select)));
    }
    return parts;
  }

  function updateChrome() {
    const hasDoc = !!state.doc;
    const atLimit = hasDoc && state.doc.elements.length >= MAX_ELEMENTS;
    for (const button of addBtns.values()) button.disabled = !hasDoc || atLimit;
    undoBtn.disabled = !hasDoc || state.historyPast.length === 0;
    redoBtn.disabled = !hasDoc || state.historyFuture.length === 0;
    fitBtn.disabled = !hasDoc;
    zoomOutBtn.disabled = !hasDoc || (hasDoc && state.doc.view.zoom <= MIN_ZOOM + 0.001);
    zoomInBtn.disabled = !hasDoc || (hasDoc && state.doc.view.zoom >= MAX_ZOOM - 0.001);
    titleLabel.textContent = state.current ? (state.current.title || "Sem título") : "Canvas";
    zoomLabel.textContent = hasDoc ? `${Math.round(state.doc.view.zoom * 100)}%` : "—";
  }

  // --- elementos -----------------------------------------------------------

  function addElement(type) {
    if (!state.doc) return;
    if (state.doc.elements.length >= MAX_ELEMENTS) {
      toast(`Limite de ${MAX_ELEMENTS} elementos`);
      return;
    }
    const meta = TYPE_META[type];
    if (!meta) return;
    pushHistory();
    const view = state.doc.view;
    const cw = Math.max(320, stage.clientWidth);
    const ch = Math.max(240, stage.clientHeight);
    const centerX = (cw / 2 - view.x) / view.zoom;
    const centerY = (ch / 2 - view.y) / view.zoom;
    const maxZ = state.doc.elements.reduce((max, element) => Math.max(max, element.z), 0);
    const minZ = state.doc.elements.reduce((min, element) => Math.min(min, element.z), 100000);
    const z = type === "frame"
      ? (state.doc.elements.length ? clampInt(minZ > 0 ? minZ - 1 : 0, 0, 100000) : 0)
      : clampInt(maxZ + 1, 0, 100000);
    const element = {
      id: uid(),
      type,
      x: clampInt(centerX - meta.w / 2, -COORD_LIMIT, COORD_LIMIT),
      y: clampInt(centerY - meta.h / 2, -COORD_LIMIT, COORD_LIMIT),
      w: meta.w,
      h: meta.h,
      z,
      color: meta.color,
      title: type === "kanban" ? "Kanban" : type === "sheet" ? "Planilha" : type === "frame" ? "Bloco" : "",
      locked: false,
      data: defaultData(type),
    };
    state.doc.elements.push(element);
    state.selection = new Set([element.id]);
    state.primary = element.id;
    renderDoc();
    scheduleSave();
  }

  // --- interacoes de ponteiro ---------------------------------------------

  function startPan(e, fromEmpty) {
    if (!state.doc) return;
    e.preventDefault();
    state.gesture = {
      mode: "pan",
      startX: e.clientX,
      startY: e.clientY,
      viewX: state.doc.view.x,
      viewY: state.doc.view.y,
      moved: false,
      deselect: !!fromEmpty && e.button === 0,
    };
    stage.classList.add("cv-panning");
  }

  function onStagePointerDown(e) {
    if (state.gesture) return;
    if (e.target.closest(".cv-stage-overlay")) return;
    if (!state.doc) return;
    if (!overlay.hidden && !overlay.classList.contains("cv-hint")) return;
    if (e.button === 1) {
      startPan(e, false);
      return;
    }
    if (e.button !== 0) return;
    if (state.space) {
      startPan(e, false);
      return;
    }
    startPan(e, true);
  }

  function onElementPointerDown(e, element) {
    if (state.space || e.button === 1) {
      e.stopPropagation();
      startPan(e, false);
      return;
    }
    if (e.button !== 0) return;
    e.stopPropagation();
    if (isActionTarget(e.target)) return;
    if (e.shiftKey) {
      toggleSelect(element.id);
      return;
    }
    if (!state.selection.has(element.id)) selectOnly(element.id);
    else state.primary = element.id;
    if (element.locked) return;
    e.preventDefault();
    const items = selectedElements()
      .filter((item) => !item.locked)
      .map((item) => ({ element: item, x: item.x, y: item.y }));
    state.gesture = {
      mode: "move",
      startX: e.clientX,
      startY: e.clientY,
      items,
      moved: false,
    };
    stage.classList.add("cv-moving");
  }

  function onResizePointerDown(e, element) {
    if (state.space || e.button === 1) {
      e.stopPropagation();
      startPan(e, false);
      return;
    }
    if (e.button !== 0) return;
    e.stopPropagation();
    e.preventDefault();
    if (element.locked || state.selection.size !== 1) return;
    if (!state.selection.has(element.id)) selectOnly(element.id);
    state.gesture = {
      mode: "resize",
      startX: e.clientX,
      startY: e.clientY,
      element,
      w: element.w,
      h: element.h,
      moved: false,
    };
    stage.classList.add("cv-resizing");
  }

  function onCardPointerDown(e, element, column, card, cardNode) {
    if (e.button !== 0) return;
    e.stopPropagation();
    if (isActionTarget(e.target)) return;
    if (state.space) {
      startPan(e, false);
      return;
    }
    e.preventDefault();
    state.gesture = {
      mode: "card",
      startX: e.clientX,
      startY: e.clientY,
      element,
      column,
      card,
      cardNode,
      movable: !element.locked,
      moved: false,
      ghost: null,
      overCol: null,
      overIndex: 0,
    };
  }

  function clearDropMarks() {
    for (const node of world.querySelectorAll(".cv-kb-col.cv-drop")) node.classList.remove("cv-drop");
  }

  function gestureCleanup() {
    const g = state.gesture;
    if (!g) return;
    if (g.ghost && g.ghost.isConnected) g.ghost.remove();
    if (g.cardNode) g.cardNode.classList.remove("cv-dragging");
    shell.classList.remove("cv-dragging-card");
    clearDropMarks();
    stage.classList.remove("cv-panning", "cv-moving", "cv-resizing");
    state.gesture = null;
  }

  function onPointerMove(e) {
    const g = state.gesture;
    if (!g) return;
    const dxScreen = e.clientX - g.startX;
    const dyScreen = e.clientY - g.startY;
    const dist = Math.hypot(dxScreen, dyScreen);

    if (g.mode === "pan") {
      if (!g.moved && dist > 3) g.moved = true;
      if (!g.moved) return;
      state.doc.view.x = clamp(g.viewX + dxScreen, -COORD_LIMIT, COORD_LIMIT);
      state.doc.view.y = clamp(g.viewY + dyScreen, -COORD_LIMIT, COORD_LIMIT);
      applyView();
      return;
    }

    if (g.mode === "move") {
      if (!g.moved && dist > 3) {
        g.moved = true;
        pushHistory();
      }
      if (!g.moved) return;
      const scale = state.doc.view.zoom || 1;
      const dx = dxScreen / scale;
      const dy = dyScreen / scale;
      for (const item of g.items) {
        let x = item.x + dx;
        let y = item.y + dy;
        if (state.doc.view.snap) {
          x = Math.round(x / SNAP_SIZE) * SNAP_SIZE;
          y = Math.round(y / SNAP_SIZE) * SNAP_SIZE;
        } else {
          x = Math.round(x);
          y = Math.round(y);
        }
        item.element.x = clampInt(x, -COORD_LIMIT, COORD_LIMIT);
        item.element.y = clampInt(y, -COORD_LIMIT, COORD_LIMIT);
        const node = state.nodes.get(item.element.id);
        if (node) applyGeometry(node, item.element);
      }
      return;
    }

    if (g.mode === "resize") {
      if (!g.moved && dist > 3) {
        g.moved = true;
        pushHistory();
      }
      if (!g.moved) return;
      const scale = state.doc.view.zoom || 1;
      let w = g.w + dxScreen / scale;
      let h = g.h + dyScreen / scale;
      if (state.doc.view.snap) {
        w = Math.round(w / SNAP_SIZE) * SNAP_SIZE;
        h = Math.round(h / SNAP_SIZE) * SNAP_SIZE;
      }
      g.element.w = clampInt(w, MIN_W, MAX_W);
      g.element.h = clampInt(h, MIN_H, MAX_H);
      const node = state.nodes.get(g.element.id);
      if (node) applyGeometry(node, g.element);
      return;
    }

    if (g.mode === "card") {
      if (!g.movable) return;
      if (!g.moved && dist > 4) {
        g.moved = true;
        const ghost = h("div", { class: "cv-ghost" }, g.card.text || "Card");
        ghost.style.width = `${g.cardNode.offsetWidth}px`;
        document.body.append(ghost);
        g.ghost = ghost;
        g.cardNode.classList.add("cv-dragging");
        shell.classList.add("cv-dragging-card");
      }
      if (!g.moved) return;
      if (g.ghost) {
        g.ghost.style.left = `${e.clientX + 12}px`;
        g.ghost.style.top = `${e.clientY + 8}px`;
      }
      const hit = document.elementFromPoint(e.clientX, e.clientY);
      const colNode = hit && hit.closest ? hit.closest(".cv-kb-col") : null;
      g.overCol = colNode ? colNode.dataset.col : null;
      clearDropMarks();
      if (!colNode) return;
      colNode.classList.add("cv-drop");
      const cardsBox = colNode.querySelector(".cv-kb-cards");
      if (!cardsBox) return;
      const cardNodes = [...cardsBox.querySelectorAll(".cv-kb-card")]
        .filter((node) => node.dataset.card !== g.card.id);
      let index = cardNodes.length;
      for (let i = 0; i < cardNodes.length; i += 1) {
        const rect = cardNodes[i].getBoundingClientRect();
        if (e.clientY < rect.top + rect.height / 2) { index = i; break; }
      }
      g.overIndex = index;
    }
  }

  function finishCardDrop(g) {
    if (!g.overCol) return;
    const target = g.element.data.columns.find((column) => column.id === g.overCol);
    if (!target) return;
    if (target.cards.length >= MAX_KANBAN_CARDS && target.id !== g.column.id) {
      toast(`Limite de ${MAX_KANBAN_CARDS} cards por coluna.`);
      return;
    }
    pushHistory();
    g.column.cards = g.column.cards.filter((card) => card.id !== g.card.id);
    const index = clampInt(g.overIndex, 0, target.cards.length);
    target.cards.splice(index, 0, g.card);
    renderDoc();
    scheduleSave();
  }

  function onPointerUp() {
    const g = state.gesture;
    if (!g) return;
    if (g.mode === "pan") {
      const moved = g.moved;
      const deselect = g.deselect;
      gestureCleanup();
      if (moved) scheduleSave();
      else if (deselect) clearSelection();
      return;
    }
    if (g.mode === "move" || g.mode === "resize") {
      const moved = g.moved;
      gestureCleanup();
      if (moved) {
        renderInspector();
        scheduleSave();
      }
      return;
    }
    if (g.mode === "card") {
      const moved = g.moved;
      if (moved) finishCardDrop(g);
      gestureCleanup();
      return;
    }
    gestureCleanup();
  }

  function onWheel(e) {
    if (!state.doc) return;
    if (!overlay.hidden && !overlay.classList.contains("cv-hint")) return;
    // Planilha, kanban e textareas tem rolagem propria: o wheel fica com eles.
    if (!(e.ctrlKey || e.metaKey) && e.target.closest
      && e.target.closest(".cv-sh-wrap, .cv-kb-cols, textarea")) return;
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? stage.clientHeight : 1;
    const dy = e.deltaY * unit;
    const dx = e.deltaX * unit;
    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      zoomAt(e.clientX, e.clientY, Math.exp(-dy * 0.0015));
      return;
    }
    e.preventDefault();
    state.doc.view.x = clamp(state.doc.view.x - dx, -COORD_LIMIT, COORD_LIMIT);
    state.doc.view.y = clamp(state.doc.view.y - dy, -COORD_LIMIT, COORD_LIMIT);
    applyView();
    scheduleSave();
  }

  // --- teclado -------------------------------------------------------------

  function onKeyDown(e) {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key;
    // Ctrl+S vale em qualquer lugar: sem isso o navegador abriria "salvar pagina".
    if (mod && key.toLowerCase() === "s") {
      e.preventDefault();
      flushSave(true);
      return;
    }
    if (document.querySelector(".modal-back")) return;
    if (key === "Escape" && isEditableTarget(e.target)) {
      e.target.blur();
      return;
    }
    if (isEditableTarget(e.target)) {
      // Ctrl+D e o atalho de favoritos do navegador; nao deixa abrir enquanto digita.
      if (mod && key.toLowerCase() === "d") e.preventDefault();
      return;
    }
    if (!state.doc) return;
    if (mod && key.toLowerCase() === "d") {
      e.preventDefault();
      duplicateSelection();
      return;
    }
    if (mod && key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && key.toLowerCase() === "y") {
      e.preventDefault();
      redo();
      return;
    }
    if (mod && (key === "=" || key === "+")) {
      e.preventDefault();
      zoomBy(1.2);
      return;
    }
    if (mod && key === "-") {
      e.preventDefault();
      zoomBy(1 / 1.2);
      return;
    }
    if (key === "Delete" || key === "Backspace") {
      if (state.selection.size) {
        e.preventDefault();
        deleteSelection();
      }
      return;
    }
    if (key === "Escape") {
      clearSelection();
      return;
    }
    if (key === " " && !isActionTarget(e.target)) {
      if (!state.space) {
        state.space = true;
        stage.classList.add("cv-space");
      }
      e.preventDefault();
      return;
    }
    if (key === "ArrowLeft" || key === "ArrowRight" || key === "ArrowUp" || key === "ArrowDown") {
      if (!state.selection.size) return;
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
      const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
      nudgeSelection(dx, dy);
    }
  }

  function onKeyUp(e) {
    if (e.key === " ") {
      state.space = false;
      stage.classList.remove("cv-space");
    }
  }

  // --- operacoes de canvas -------------------------------------------------

  function retryOpen() {
    const id = state.pendingId || (state.current && state.current.id);
    if (id) openCanvas(id, null, { force: true });
  }

  async function openCanvas(id, record, options = {}) {
    if (!id) return;
    if (state.docLoading && !options.force) return;
    if (!options.force && state.current && state.current.id === id && state.doc) return;
    const seq = ++state.openSeq;
    const saved = await flushSave();
    if (!saved) {
      toast("Não consegui salvar o canvas atual. Tente de novo.");
      return;
    }
    if (state.disposed || seq !== state.openSeq) return;
    state.current = null;
    state.doc = null;
    state.selection = new Set();
    state.primary = null;
    state.pendingId = id;
    state.docLoading = true;
    state.docError = null;
    resetHistory();
    renderRail();
    renderDoc();
    try {
      const rec = record && record.doc ? record : await ctx.api(`/doc?id=${encodeURIComponent(id)}`);
      if (state.disposed || seq !== state.openSeq) return;
      state.current = {
        ...rec,
        title: String(rec.title || "").trim().slice(0, MAX_CANVAS_TITLE) || "Sem título",
      };
      state.doc = normalizeDoc(rec.doc);
      state.docLoading = false;
      state.pendingId = null;
      state.docError = null;
      state.selection = new Set();
      state.primary = null;
      resetHistory();
      upsertList(rec);
      renderRail();
      renderDoc();
      setStatus("saved", parseTime(rec.updated_at) || Date.now());
    } catch (err) {
      if (state.disposed || seq !== state.openSeq) return;
      state.docLoading = false;
      state.docError = err;
      renderDoc();
      setStatus("idle");
    }
  }

  async function boot() {
    state.listLoading = true;
    state.listError = null;
    renderRail();
    renderStageOverlay();
    try {
      const data = await ctx.api("/list");
      if (state.disposed) return;
      state.canvases = Array.isArray(data.canvases) ? data.canvases : [];
      state.listError = null;
    } catch (err) {
      if (state.disposed) return;
      state.listLoading = false;
      state.listError = err;
      renderRail();
      renderStageOverlay();
      renderInspector();
      updateChrome();
      return;
    }
    state.listLoading = false;
    renderRail();
    renderStageOverlay();
    if (!state.canvases.length) {
      renderInspector();
      updateChrome();
      return;
    }
    let wanted = null;
    try { wanted = ctx.url && ctx.url.searchParams ? ctx.url.searchParams.get("canvas") : null; } catch { wanted = null; }
    const first = state.canvases.find((canvas) => canvas.id === wanted) || state.canvases[0];
    await openCanvas(first.id, null, { force: true });
  }

  async function createCanvas() {
    if (state.listLoading) return;
    const saved = await flushSave();
    if (!saved) {
      toast("Não consegui salvar o canvas atual. Tente de novo.");
      return;
    }
    try {
      const rec = await ctx.api("/create", { method: "POST", body: {} });
      if (state.disposed) return;
      upsertList(rec);
      renderRail();
      await openCanvas(rec.id, rec, { force: true });
      toast("Canvas criado.");
    } catch (err) {
      if (!state.disposed) toast(`Não consegui criar: ${err.message}`);
    }
  }

  async function duplicateCanvas(id) {
    const saved = await flushSave();
    if (!saved) {
      toast("Não consegui salvar o canvas atual. Tente de novo.");
      return;
    }
    try {
      const rec = await ctx.api("/duplicate", { method: "POST", body: { id } });
      if (state.disposed) return;
      upsertList(rec);
      renderRail();
      await openCanvas(rec.id, rec, { force: true });
      toast("Canvas duplicado.");
    } catch (err) {
      if (!state.disposed) toast(`Não consegui duplicar: ${err.message}`);
    }
  }

  function confirmDeleteCanvas(id) {
    const canvas = state.canvases.find((item) => item.id === id);
    modal({
      title: "Excluir canvas?",
      content: h("p", { class: "cv-muted" },
        `"${(canvas && canvas.title) || "Sem título"}" será removido. Não dá para desfazer.`),
      actions: [
        { label: "Cancelar" },
        {
          label: "Excluir",
          danger: true,
          onClick: async () => {
            try {
              await ctx.api(`/doc?id=${encodeURIComponent(id)}`, { method: "DELETE" });
            } catch (err) {
              toast(`Não consegui excluir: ${err.message}`);
              return false;
            }
            removeFromList(id);
            const wasCurrent = state.current && state.current.id === id;
            if (wasCurrent) {
              if (state.saveTimer) {
                clearTimeout(state.saveTimer);
                state.saveTimer = 0;
              }
              state.dirty = false;
              state.current = null;
              state.doc = null;
              state.selection = new Set();
              state.primary = null;
              state.docError = null;
              state.pendingId = null;
              resetHistory();
            }
            renderRail();
            if (wasCurrent) {
              if (state.canvases.length) await openCanvas(state.canvases[0].id, null, { force: true });
              else renderDoc();
            }
            toast("Canvas excluído.");
            return true;
          },
        },
      ],
    });
  }

  async function renameCanvas(id, title) {
    const clean = String(title || "").trim().slice(0, MAX_CANVAS_TITLE) || "Sem título";
    if (state.current && state.current.id === id) {
      state.current.title = clean;
      const entry = state.canvases.find((canvas) => canvas.id === id);
      if (entry) entry.title = clean;
      renderRail();
      updateChrome();
      scheduleSave();
      return;
    }
    try {
      const rec = await ctx.api(`/doc?id=${encodeURIComponent(id)}`);
      const saved = await ctx.api("/doc", {
        method: "PUT",
        body: { id, title: clean, doc: rec.doc },
      });
      if (state.disposed) return;
      upsertList({ ...saved, preview: saved.preview });
      renderRail();
      toast("Canvas renomeado.");
    } catch (err) {
      if (!state.disposed) toast(`Não consegui renomear: ${err.message}`);
    }
  }

  function abortGesture() {
    const gesture = state.gesture;
    if (!gesture) return;
    const moved = gesture.moved;
    const mode = gesture.mode;
    gestureCleanup();
    if (moved) {
      scheduleSave();
      if (mode === "move" || mode === "resize") renderInspector();
    }
  }

  // --- listeners -----------------------------------------------------------

  stage.addEventListener("pointerdown", onStagePointerDown, { signal });
  stage.addEventListener("wheel", onWheel, { passive: false, signal });
  window.addEventListener("pointermove", onPointerMove, { signal });
  window.addEventListener("pointerup", onPointerUp, { signal });
  window.addEventListener("pointercancel", () => abortGesture(), { signal });
  window.addEventListener("keydown", onKeyDown, { signal });
  window.addEventListener("keyup", onKeyUp, { signal });
  window.addEventListener("blur", () => {
    state.space = false;
    stage.classList.remove("cv-space");
    abortGesture();
    flushKeepalive();
  }, { signal });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      abortGesture();
      flushKeepalive();
    }
  }, { signal });
  window.addEventListener("pagehide", () => flushKeepalive(), { signal });

  railTimer = setInterval(() => {
    if (state.disposed) return;
    if (state.renamingId) return;
    if (!state.listLoading && !state.listError) renderRailList();
  }, 60000);

  dispose = () => {
    if (state.disposed) return;
    flushKeepalive();
    state.disposed = true;
    if (state.saveTimer) clearTimeout(state.saveTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (railTimer) clearInterval(railTimer);
    gestureCleanup();
    ac.abort();
  };

  renderRail();
  renderStageOverlay();
  renderInspector();
  updateChrome();
  renderStatus();
  await boot();
}
