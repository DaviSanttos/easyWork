// Canvas pessoal: palco com pan/zoom, post-its, texto, kanban, planilha, blocos
// e desenho livre (caneta, formas, linhas e setas em SVG dentro do mundo).
//
// Fonte da verdade: state.doc (o mesmo Doc que vai no PUT /doc). O DOM e
// reconstruido por renderDoc() apenas em mudancas estruturais; durante drag e
// resize so style.left/top/width/height mudam; durante um traco de caneta so o
// rascunho SVG (cv-draft) e atualizado, uma vez por frame. O historico guarda snapshots do
// doc em JSON, e o autosave nunca empurra snapshot.

import { fill, h, modal } from "/web/ui.js";

const CSS_HREF = "/modules/canvas/ui/main.css";
const API_PREFIX = "/api/m/canvas";
const AUTOSAVE_MS = 600;
const MAX_HISTORY = 50;
const MAX_ELEMENTS = 1000;
const DRAWN_MAX = 20000;
const MAX_DRAW_POINTS = 5000;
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

// "Tinta" segue a cor do texto do tema; no documento vira este hex reservado.
const INK = "#1f2328";
const INK_SWATCH = { hex: INK, name: "Tinta" };
const STROKE_SIZES = { s: 2, m: 4, l: 8, xl: 14 };
const SIZE_OPTIONS = [["s", "P", "Fino"], ["m", "M", "Médio"], ["l", "G", "Grosso"], ["xl", "GG", "Muito grosso"]];
const FILL_OPTIONS = [["none", "Vazio"], ["semi", "Véu"], ["solid", "Cheio"]];
const DASH_OPTIONS = [["solid", "Contínuo"], ["dashed", "Tracejado"], ["dotted", "Pontilhado"]];
const SHAPE_KINDS = ["rect", "ellipse", "diamond", "line", "arrow"];
const LINE_KINDS = ["line", "arrow"];
const SHAPE_LABELS = { rect: "Retângulo", ellipse: "Elipse", diamond: "Losango", line: "Linha", arrow: "Seta" };
const DEFAULT_STYLE = { color: INK, size: "m", fill: "none", dash: "solid", opacity: 1 };
const STYLE_KEY = "ew.canvas.drawStyle";
const CLIP_MARK = "easywork-canvas";
const PASTE_STEP = 20;

// Ferramentas do palco: [id, rotulo, tecla, icone].
const TOOLS = [
  ["select", "Selecionar", "V", "select"],
  ["hand", "Mão", "H", "hand"],
  ["pen", "Caneta", "P", "draw"],
  ["eraser", "Borracha", "E", "eraser"],
  ["rect", "Retângulo", "R", "rect"],
  ["ellipse", "Elipse", "O", "ellipse"],
  ["diamond", "Losango", "G", "diamond"],
  ["line", "Linha", "L", "line"],
  ["arrow", "Seta", "A", "arrow"],
];
const TOOL_KEYS = { v: "select", h: "hand", p: "pen", d: "pen", e: "eraser", r: "rect", o: "ellipse", g: "diamond", l: "line", a: "arrow" };
// Digitos 1..9 sao equivalentes as letras, na ordem de TOOLS.
const TOOL_DIGITS = Object.fromEntries(TOOLS.map(([id], i) => [String(i + 1), id]));
const toolDigit = (id) => String(TOOLS.findIndex(([tid]) => tid === id) + 1);

const TYPE_META = {
  note: { label: "Nota", w: 260, h: 200, color: "#f2c94c" },
  text: { label: "Texto", w: 320, h: 120, color: "#7c93ff" },
  kanban: { label: "Kanban", w: 560, h: 340, color: "#7c93ff" },
  sheet: { label: "Planilha", w: 560, h: 340, color: "#6fcf97" },
  frame: { label: "Bloco", w: 620, h: 420, color: "#8b93a7" },
  draw: { label: "Traço", w: 1, h: 1, color: INK },
  shape: { label: "Forma", w: 160, h: 100, color: INK },
};

const TYPE_ORDER = ["note", "text", "kanban", "sheet", "frame", "draw", "shape"];

const SHORTCUTS = [
  ["1 2 3 4", "Selecionar, mão, caneta, borracha (V H P E)"],
  ["5 6 7 8 9", "Retângulo, elipse, losango, linha, seta (R O G L A)"],
  ["T N", "Texto / nota no cursor"],
  ["Shift", "Formas: quadrado, círculo, 45°"],
  ["Arrastar no vazio", "Seleção por área"],
  ["Shift+clique", "Alternar na seleção"],
  ["Ctrl+A", "Selecionar tudo"],
  ["Ctrl+C / Ctrl+X", "Copiar / recortar"],
  ["Ctrl+V", "Colar (texto vira nota)"],
  ["Delete", "Excluir seleção"],
  ["Ctrl+D", "Duplicar"],
  ["Ctrl+Z", "Desfazer"],
  ["Ctrl+Shift+Z", "Refazer"],
  ["Ctrl+Y", "Refazer"],
  ["Ctrl+S", "Salvar agora"],
  ["Esc", "Voltar à seleção / desselecionar"],
  ["Setas", "Mover 1px (Shift: 10px)"],
  ["Ctrl+= / Ctrl+-", "Zoom"],
  ["Espaço + arrastar", "Mover o canvas (ou ferramenta H)"],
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

// Icones de traco fino desenhados via DOM (nunca innerHTML). Cada icone e uma
// lista de paths num viewBox 24x24; a cor vem de currentColor.
const SVG_NS = "http://www.w3.org/2000/svg";
const ICONS = {
  mark: ["M12 2.5v5", "M12 16.5v5", "M2.5 12h5", "M16.5 12h5", "M15.5 12a3.5 3.5 0 1 1-7 0a3.5 3.5 0 1 1 7 0"],
  note: ["M5 4h10l4 4v12H5z", "M15 4v4h4", "M8.5 12.5h7", "M8.5 16h4.5"],
  text: ["M5 7V5h14v2", "M12 5v14", "M9 19h6"],
  kanban: ["M4 4.5h4.5v15H4z", "M10.75 4.5h4.5v10h-4.5z", "M17.5 4.5H20v6.5h-2.5"],
  sheet: ["M4 5h16v14H4z", "M4 10h16", "M4 14.5h16", "M9.5 5v14"],
  frame: ["M4 8.5V4h4.5", "M15.5 4H20v4.5", "M20 15.5V20h-4.5", "M8.5 20H4v-4.5"],
  undo: ["M9 14.5 4.5 10 9 5.5", "M4.5 10H14a5.5 5.5 0 0 1 0 11h-2.5"],
  redo: ["M15 14.5 19.5 10 15 5.5", "M19.5 10H10a5.5 5.5 0 0 0 0 11h2.5"],
  minus: ["M6 12h12"],
  plus: ["M12 6v12", "M6 12h12"],
  fit: ["M4 9V4h5", "M15 4h5v5", "M20 15v5h-5", "M9 20H4v-5", "M9.5 9.5h5v5h-5z"],
  panel: ["M4 5h16v14H4z", "M14.5 5v14", "M16.75 9h1", "M16.75 12h1"],
  close: ["M7 7l10 10", "M17 7 7 17"],
  pencil: ["M4.5 19.5h4l10.5-10.5-4-4L4.5 15.5z", "M13 7l4 4"],
  copy: ["M9 9h10.5v10.5H9z", "M15 9V4.5H4.5V15H9"],
  trash: ["M5 7h14", "M9.5 7V4.5h5V7", "M7 7l1 12.5h8L17 7"],
  grip: ["M9 6h.01", "M15 6h.01", "M9 12h.01", "M15 12h.01", "M9 18h.01", "M15 18h.01"],
  row: ["M4 6h16v12H4z", "M4 12h16"],
  col: ["M6 4h12v16H6z", "M12 4v16"],
  select: ["M5.5 3.5l12.5 7-5.4 1.5-2.6 5.5z", "M12.6 12l4.4 5.5"],
  hand: ["M8 12.5V6.5a1.5 1.5 0 0 1 3 0V11", "M11 10.5V5a1.5 1.5 0 0 1 3 0v5.5", "M14 10.5V7a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-6 6h-.6a5.4 5.4 0 0 1-4.5-2.4L4.6 14.3a1.5 1.5 0 0 1 2.4-1.8L8 14"],
  draw: ["M3.5 17.5c2.5-7 4.6-10 6.4-10 2.1 0 1.2 7 3.5 7 1.9 0 2.7-4.6 4.4-6.3.8-.8 1.7-.9 2.7-.7"],
  eraser: ["M9 19.5h10.5", "M4.7 14.3l9.1-9.1a1.8 1.8 0 0 1 2.6 0l2.4 2.4a1.8 1.8 0 0 1 0 2.6L10.6 18.4a3.5 3.5 0 0 1-2.5 1.1H8a3.5 3.5 0 0 1-2.5-1L4.7 17a1.9 1.9 0 0 1 0-2.7z", "M9 10l5 5"],
  rect: ["M4.5 6.5h15v11h-15z"],
  ellipse: ["M20 12c0 3.6-3.6 6.5-8 6.5S4 15.6 4 12s3.6-6.5 8-6.5 8 2.9 8 6.5z"],
  diamond: ["M12 3.5l8.5 8.5-8.5 8.5L3.5 12z"],
  line: ["M5 19 19 5"],
  arrow: ["M5 19 19 5", "M10.5 5H19v8.5"],
  shape: ["M4 10.5h8.5V19H4z", "M20 8.5a4 4 0 1 1-8 0a4 4 0 1 1 8 0"],
};

function icon(name, size = 16) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", name === "grip" ? "3" : "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `cv-ico cv-ico-${name}`);
  for (const d of ICONS[name] || []) {
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    svg.append(path);
  }
  return svg;
}

// Rotulo de coluna estilo planilha: 0 -> A, 25 -> Z, 26 -> AA.
function colName(index) {
  let n = index + 1;
  let out = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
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
  const drawn = type === "draw" || type === "shape";
  const w = drawn ? round1(clamp(Number(raw.w) || 1, 1, DRAWN_MAX)) : clampInt(Number(raw.w) || meta.w, MIN_W, MAX_W);
  const hh = drawn ? round1(clamp(Number(raw.h) || 1, 1, DRAWN_MAX)) : clampInt(Number(raw.h) || meta.h, MIN_H, MAX_H);
  if (drawn) {
    normalizedData = normalizeDrawnData(type, data, w, hh);
    if (!normalizedData) return null;
  }
  return {
    id: typeof raw.id === "string" && raw.id ? raw.id : uid(),
    type,
    x: Number.isFinite(Number(raw.x)) ? clampInt(Number(raw.x), -COORD_LIMIT, COORD_LIMIT) : 0,
    y: Number.isFinite(Number(raw.y)) ? clampInt(Number(raw.y), -COORD_LIMIT, COORD_LIMIT) : 0,
    w,
    h: hh,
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

// --- desenho: dados e geometria (funcoes puras) -----------------------------

function isDrawn(element) {
  return !!element && (element.type === "draw" || element.type === "shape");
}

function round1(value) {
  return Math.round(value * 10) / 10;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function strokeWidth(data) {
  return STROKE_SIZES[data && data.size] || STROKE_SIZES.m;
}

function isClosedShape(element) {
  return element.type === "shape" && !LINE_KINDS.includes(element.data.kind);
}

function normalizePoints(raw, max, pressure) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const point of raw) {
    if (out.length >= max) break;
    if (!Array.isArray(point) || point.length < 2) continue;
    const x = Number(point[0]);
    const y = Number(point[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const clean = [round1(clamp(x, 0, DRAWN_MAX)), round1(clamp(y, 0, DRAWN_MAX))];
    if (pressure && point.length > 2 && Number.isFinite(Number(point[2]))) {
      clean.push(round2(clamp(Number(point[2]), 0, 1)));
    }
    out.push(clean);
  }
  return out;
}

function normalizeStrokeStyle(data) {
  const opacity = Number(data.opacity);
  return {
    size: Object.prototype.hasOwnProperty.call(STROKE_SIZES, data.size) ? data.size : "m",
    dash: DASH_OPTIONS.some(([id]) => id === data.dash) ? data.dash : "solid",
    opacity: Number.isFinite(opacity) ? round2(clamp(opacity, 0.1, 1)) : 1,
  };
}

// Devolve null quando nao da para salvar (o elemento e descartado).
function normalizeDrawnData(type, data, w, h) {
  const style = normalizeStrokeStyle(data);
  if (type === "draw") {
    const points = normalizePoints(data.points, MAX_DRAW_POINTS, true);
    if (!points.length) return null;
    return { ...style, points };
  }
  if (!SHAPE_KINDS.includes(data.kind)) return null;
  if (LINE_KINDS.includes(data.kind)) {
    let points = normalizePoints(data.points, 2, false);
    if (points.length !== 2) points = [[0, 0], [round1(w), round1(h)]];
    return { ...style, kind: data.kind, points };
  }
  return {
    ...style,
    kind: data.kind,
    fill: FILL_OPTIONS.some(([id]) => id === data.fill) ? data.fill : "none",
  };
}

// Douglas-Peucker iterativo: tira pontos redundantes sem mudar o desenho.
function simplifyPoints(points, epsilon) {
  if (points.length < 3) return points.slice();
  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;
  const stack = [[0, points.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = points[a];
    const [bx, by] = points[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len = Math.hypot(dx, dy) || 1;
    let best = -1;
    let bestDist = epsilon;
    for (let i = a + 1; i < b; i += 1) {
      const [px, py] = points[i];
      const dist = Math.abs(dy * px - dx * py + bx * ay - by * ax) / len;
      if (dist > bestDist) { bestDist = dist; best = i; }
    }
    if (best >= 0) {
      keep[best] = 1;
      stack.push([a, best], [best, b]);
    }
  }
  return points.filter((_, i) => keep[i]);
}

function fmt(n) {
  return String(Math.round(n * 10) / 10);
}

// Caminho suave: quadraticas passando pelos pontos medios entre amostras.
function smoothPath(points, closed = false) {
  if (!points.length) return "";
  const [x0, y0] = points[0];
  if (points.length === 1) return `M${fmt(x0)} ${fmt(y0)}l0.01 0`;
  if (points.length === 2) {
    return `M${fmt(x0)} ${fmt(y0)}L${fmt(points[1][0])} ${fmt(points[1][1])}${closed ? "Z" : ""}`;
  }
  let d = `M${fmt(x0)} ${fmt(y0)}`;
  for (let i = 1; i < points.length - 1; i += 1) {
    const [x, y] = points[i];
    const [nx, ny] = points[i + 1];
    d += `Q${fmt(x)} ${fmt(y)} ${fmt((x + nx) / 2)} ${fmt((y + ny) / 2)}`;
  }
  const last = points[points.length - 1];
  return `${d}L${fmt(last[0])} ${fmt(last[1])}${closed ? "Z" : ""}`;
}

// Traco de caneta com pressao vira um contorno preenchido de largura variavel.
function pressureOutline(points, width) {
  if (points.length < 2) return "";
  const left = [];
  const right = [];
  for (let i = 0; i < points.length; i += 1) {
    const prev = points[Math.max(0, i - 1)];
    const next = points[Math.min(points.length - 1, i + 1)];
    let nx = -(next[1] - prev[1]);
    let ny = next[0] - prev[0];
    const len = Math.hypot(nx, ny) || 1;
    nx /= len;
    ny /= len;
    const p = points[i].length > 2 ? points[i][2] : 0.5;
    const r = (width / 2) * (0.3 + p * 1.1);
    left.push([points[i][0] + nx * r, points[i][1] + ny * r]);
    right.push([points[i][0] - nx * r, points[i][1] - ny * r]);
  }
  return smoothPath(left.concat(right.reverse()), true);
}

function arrowHead(x1, y1, x2, y2, width) {
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const len = Math.min(Math.max(10, width * 3.2), Math.hypot(x2 - x1, y2 - y1) * 0.6 || 10);
  const spread = Math.PI / 7;
  return [
    [x2 - len * Math.cos(angle - spread), y2 - len * Math.sin(angle - spread)],
    [x2, y2],
    [x2 - len * Math.cos(angle + spread), y2 - len * Math.sin(angle + spread)],
  ];
}

// Contorno de um elemento desenhado em coordenadas locais: polilinhas para
// hit-test e para o SVG. closed indica forma fechada (pode ter preenchimento).
function drawnGeometry(element) {
  const { w, h, data } = element;
  if (element.type === "draw") return { lines: [data.points], closed: false };
  if (data.kind === "rect") return { lines: [[[0, 0], [w, 0], [w, h], [0, h], [0, 0]]], closed: true };
  if (data.kind === "diamond") {
    return { lines: [[[w / 2, 0], [w, h / 2], [w / 2, h], [0, h / 2], [w / 2, 0]]], closed: true };
  }
  if (data.kind === "ellipse") {
    const ring = [];
    for (let i = 0; i <= 40; i += 1) {
      const t = (i / 40) * Math.PI * 2;
      ring.push([w / 2 + (w / 2) * Math.cos(t), h / 2 + (h / 2) * Math.sin(t)]);
    }
    return { lines: [ring], closed: true };
  }
  const [[x1, y1], [x2, y2]] = data.points;
  const lines = [[[x1, y1], [x2, y2]]];
  if (data.kind === "arrow") lines.push(arrowHead(x1, y1, x2, y2, strokeWidth(data)));
  return { lines, closed: false };
}

function drawnPathD(element) {
  const { w, h, data } = element;
  if (element.type === "draw") {
    const usePressure = data.dash === "solid" && data.points.length > 1 && data.points.some((p) => p.length > 2);
    return usePressure ? pressureOutline(data.points, strokeWidth(data)) : smoothPath(data.points);
  }
  if (data.kind === "ellipse") {
    const rx = fmt(w / 2);
    const ry = fmt(h / 2);
    return `M0 ${fmt(h / 2)}A${rx} ${ry} 0 1 0 ${fmt(w)} ${fmt(h / 2)}A${rx} ${ry} 0 1 0 0 ${fmt(h / 2)}Z`;
  }
  const { lines, closed } = drawnGeometry(element);
  return lines.map((line) => line.map(([x, y], i) => `${i ? "L" : "M"}${fmt(x)} ${fmt(y)}`).join("") + (closed ? "Z" : "")).join("");
}

function segmentDistance(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = clamp(t, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function pointInPolygon(px, py, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi || 1e-9) + xi) inside = !inside;
  }
  return inside;
}

// Hit-test que segue o traco (nao so a caixa): ponto do mundo a ate radius.
function hitDrawn(element, wx, wy, radius) {
  const half = strokeWidth(element.data) / 2;
  const reach = radius + half;
  const lx = wx - element.x;
  const ly = wy - element.y;
  if (lx < -reach - 2 || ly < -reach - 2 || lx > element.w + reach + 2 || ly > element.h + reach + 2) return false;
  const { lines, closed } = drawnGeometry(element);
  for (const line of lines) {
    if (line.length === 1 && Math.hypot(lx - line[0][0], ly - line[0][1]) <= reach) return true;
    for (let i = 1; i < line.length; i += 1) {
      const [ax, ay] = line[i - 1];
      const [bx, by] = line[i];
      if (segmentDistance(lx, ly, ax, ay, bx, by) <= reach) return true;
    }
  }
  return closed && element.data.fill !== "none" && pointInPolygon(lx, ly, lines[0]);
}

function svgEl(tag, attrs = {}) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value != null) node.setAttribute(key, String(value));
  }
  return node;
}

function dashArray(data) {
  const width = strokeWidth(data);
  if (data.dash === "dashed") return `${fmt(width * 2.5)} ${fmt(width * 2)}`;
  if (data.dash === "dotted") return `0 ${fmt(width * 2)}`;
  return null;
}

function loadStyle() {
  try {
    const raw = JSON.parse(localStorage.getItem(STYLE_KEY) || "null");
    if (raw && typeof raw === "object") {
      const style = normalizeStrokeStyle(raw);
      return {
        ...style,
        color: isHex(raw.color) ? raw.color.toLowerCase() : DEFAULT_STYLE.color,
        fill: FILL_OPTIONS.some(([id]) => id === raw.fill) ? raw.fill : "none",
      };
    }
  } catch { /* armazenamento indisponivel */ }
  return { ...DEFAULT_STYLE };
}

function saveStyle(style) {
  try { localStorage.setItem(STYLE_KEY, JSON.stringify(style)); } catch { /* sem armazenamento */ }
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
    tool: "select",
    style: loadStyle(),
    clipboard: null,
    paste: null,
    copyText: "",
    pasteHandled: false,
    clipPending: null,
    pointer: { x: 0, y: 0, inside: false },
  };

  const historyFields = new WeakSet();
  let toastTimer = 0;
  let railTimer = 0;

  // --- shell ---------------------------------------------------------------

  const addBtns = new Map();
  const toolBtns = new Map();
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
  }, icon("undo"));
  const redoBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Refazer (Ctrl+Shift+Z)",
    "aria-label": "Refazer", onclick: () => redo(),
  }, icon("redo"));
  const zoomOutBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Diminuir zoom (Ctrl+-)",
    "aria-label": "Diminuir zoom", onclick: () => zoomBy(1 / 1.2),
  }, icon("minus", 14));
  const zoomInBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Aumentar zoom (Ctrl+=)",
    "aria-label": "Aumentar zoom", onclick: () => zoomBy(1.2),
  }, icon("plus", 14));
  const fitBtn = h("button", {
    type: "button", class: "cv-btn cv-icon", title: "Ajustar o conteúdo à tela",
    "aria-label": "Ajustar canvas", onclick: () => fitView(),
  }, icon("fit"));
  const inspectorBtn = h("button", {
    type: "button", class: "cv-btn cv-insp-toggle", title: "Mostrar ou esconder o inspetor",
    "aria-label": "Alternar inspetor", "aria-pressed": "true",
    onclick: () => toggleInspector(),
  }, icon("panel"), h("span", { class: "cv-btn-label" }, "Inspetor"));

  function addButton(type, label) {
    const button = h("button", {
      type: "button",
      class: "cv-btn cv-tool",
      title: `Adicionar ${label}`,
      "aria-label": `Adicionar ${label}`,
      "data-type": type,
      onclick: () => addElement(type),
    }, icon(type), h("span", { class: "cv-btn-label" }, label));
    addBtns.set(type, button);
    return button;
  }

  function toolButton([id, label, key, glyph]) {
    const button = h("button", {
      type: "button",
      class: "cv-btn cv-icon cv-pick",
      title: `${label} (${toolDigit(id)} ou ${key})`,
      "aria-label": label,
      "aria-keyshortcuts": `${toolDigit(id)} ${key}`,
      "aria-pressed": id === state.tool ? "true" : "false",
      "data-tool": id,
      onclick: () => setTool(id),
    }, icon(glyph), h("span", { class: "cv-pick-key", "aria-hidden": "true" }, key));
    toolBtns.set(id, button);
    return button;
  }

  const toolTray = h("div", { class: "cv-tgroup cv-tool-tray", role: "group", "aria-label": "Ferramentas de desenho" },
    ...TOOLS.slice(0, 2).map(toolButton),
    h("span", { class: "cv-tray-sep", "aria-hidden": "true" }),
    ...TOOLS.slice(2, 4).map(toolButton),
    h("span", { class: "cv-tray-sep", "aria-hidden": "true" }),
    ...TOOLS.slice(4).map(toolButton));

  const toolbar = h("div", { class: "cv-toolbar", role: "toolbar", "aria-label": "Barra do canvas" },
    h("div", { class: "cv-tgroup cv-ident" },
      h("span", { class: "cv-mark", "aria-hidden": "true" }, icon("mark", 18)),
      titleLabel),
    h("div", { class: "cv-tgroup cv-add-group", role: "group", "aria-label": "Adicionar elemento" },
      addButton("note", "Nota"),
      addButton("text", "Texto"),
      addButton("kanban", "Kanban"),
      addButton("sheet", "Planilha"),
      addButton("frame", "Bloco")),
    toolTray,
    h("span", { class: "cv-spacer" }),
    h("div", { class: "cv-tgroup cv-seg", role: "group", "aria-label": "Histórico" }, undoBtn, redoBtn),
    h("div", { class: "cv-tgroup cv-seg cv-zoom", role: "group", "aria-label": "Zoom" },
      zoomOutBtn, zoomLabel, zoomInBtn, fitBtn),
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
    class: "cv-btn cv-new",
    onclick: () => createCanvas(),
  }, icon("plus", 14), h("span", null, "Novo canvas"));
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
    class: "cv-stage cv-tool-select", tabindex: "0", "aria-label": "Palco do canvas",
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
    // A grade (menor a cada SNAP_SIZE, maior a cada 5) e desenhada no CSS;
    // aqui so passam a escala e a origem do mundo.
    stage.style.setProperty("--cv-cell", `${SNAP_SIZE * view.zoom}px`);
    stage.style.setProperty("--cv-ox", `${view.x}px`);
    stage.style.setProperty("--cv-oy", `${view.y}px`);
    // Abaixo de 60% a grade menor vira ruido: fica so a maior.
    stage.classList.toggle("cv-grid-coarse", view.zoom < 0.6);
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
    const rows = items.map((canvas, index) => {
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
        item.classList.add("is-renaming");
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
          }, icon("pencil", 14)),
          h("button", {
            type: "button", class: "cv-rail-act", title: "Duplicar canvas",
            "aria-label": `Duplicar ${canvas.title || "canvas"}`,
            onclick: (e) => { e.stopPropagation(); duplicateCanvas(canvas.id); },
          }, icon("copy", 14)),
          h("button", {
            type: "button", class: "cv-rail-act danger", title: "Excluir canvas",
            "aria-label": `Excluir ${canvas.title || "canvas"}`,
            onclick: (e) => { e.stopPropagation(); confirmDeleteCanvas(canvas.id); },
          }, icon("trash", 14)));
        item.append(
          h("span", { class: "cv-rail-idx", "aria-hidden": "true" }, String(index + 1).padStart(2, "0")),
          open,
          actions);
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
      fill(overlay, h("div", { class: "cv-overlay-card cv-titleblock" },
        h("div", { class: "cv-tb-row" },
          h("span", { class: "cv-tb-key" }, "Folha"),
          h("span", { class: "cv-tb-val" }, "00 / 00")),
        h("h2", null, "Nenhum canvas ainda"),
        h("p", { class: "cv-muted" }, "Um canvas é uma folha livre para notas, kanban e planilhas. Fica salvo só nesta máquina."),
        h("button", { type: "button", class: "cv-btn cv-primary", onclick: () => createCanvas() },
          icon("plus", 14), h("span", null, "Novo canvas"))));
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
      const quick = (type, label) => h("button", {
        type: "button", class: "cv-btn cv-quick", onclick: () => addElement(type),
      }, icon(type), h("span", null, label));
      fill(overlay, h("div", { class: "cv-empty-hint" },
        h("span", { class: "cv-origin", "aria-hidden": "true" }, icon("mark", 28)),
        h("strong", null, "Folha em branco"),
        h("span", null, "Comece por um elemento; ele aparece no centro da tela."),
        h("div", { class: "cv-quick-row" },
          quick("note", "Nota"),
          quick("kanban", "Kanban"),
          quick("sheet", "Planilha")),
        h("span", { class: "cv-empty-keys" },
          h("kbd", null, "P"), " desenha · ", h("kbd", null, "R"), " retângulo · ",
          h("kbd", null, "Espaço"), " + arrastar move · ", h("kbd", null, "Ctrl"), " + roda dá zoom")));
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
    if (isDrawn(element)) node.style.setProperty("--cv-ink", inkColor(element.color));
  }

  function inkColor(hex) {
    return String(hex).toLowerCase() === INK ? "var(--text)" : hex;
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
    node.addEventListener("dblclick", (e) => {
      if (e.button !== 0 || isActionTarget(e.target) || isDrawn(element)) return;
      editElement(element);
    });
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
      h("span", { class: "cv-el-glyph", "aria-hidden": "true" }, icon(element.type, 13)),
      title,
      kindText ? h("span", { class: "cv-el-kind" }, kindText) : null);
  }

  // Campo so entra em edicao quando o elemento ja e a unica selecao (segundo
  // clique ou duplo clique). O primeiro clique apenas seleciona/arrasta, para
  // que Delete/Backspace apaguem o elemento em vez de editar o texto.
  function canEditField(element) {
    return !!element && state.selection.size === 1 && state.selection.has(element.id);
  }

  function blurActiveField() {
    const active = document.activeElement;
    if (active && active !== document.body && isEditableTarget(active)) active.blur();
  }

  // Areas internas (colunas do kanban, grade da planilha) nao arrastam o
  // elemento, mas um clique nelas ainda o seleciona.
  function onInnerPointerDown(e, element) {
    e.stopPropagation();
    if (e.button !== 0 || state.space || isActionTarget(e.target)) return;
    if (e.shiftKey) toggleSelect(element.id);
    else if (!state.selection.has(element.id)) selectOnly(element.id);
  }

  function wireElementField(input, element) {
    input.addEventListener("pointerdown", (e) => {
      if (!element || e.button !== 0 || state.space || canEditField(element)) {
        e.stopPropagation();
        return;
      }
      e.preventDefault();
      blurActiveField();
      onElementPointerDown(e, element, true);
    });
    input.addEventListener("focus", () => {
      if (!historyFields.has(input)) {
        historyFields.add(input);
        pushHistory();
      }
      if (element && !state.selection.has(element.id)) selectOnly(element.id);
    });
    return input;
  }

  // Entra em edicao no primeiro campo do elemento (duplo clique fora do
  // campo ou Enter com o elemento selecionado).
  function editElement(element) {
    const node = element && state.nodes.get(element.id);
    const field = node && node.querySelector(
      ".cv-note-text, .cv-text-input, .cv-kb-cardtext, .cv-kb-coltitle, .cv-sh-input");
    if (!field) return false;
    if (!state.selection.has(element.id) || state.selection.size !== 1) selectOnly(element.id);
    field.focus();
    if (field.tagName === "TEXTAREA") field.setSelectionRange(field.value.length, field.value.length);
    return true;
  }

  function buildElement(element) {
    if (isDrawn(element)) return buildDrawn(element);
    if (element.type === "note") return buildNote(element);
    if (element.type === "text") return buildText(element);
    if (element.type === "frame") return buildFrame(element);
    if (element.type === "kanban") return buildKanban(element);
    return buildSheet(element);
  }

  // Traco/forma: o no cobre a caixa mas e transparente ao ponteiro; so o
  // caminho de acerto (mais largo que o traco) recebe cliques.
  function drawnSvg(element) {
    const data = element.data;
    const width = strokeWidth(data);
    const d = drawnPathD(element);
    const filledStroke = element.type === "draw" && data.dash === "solid"
      && data.points.length > 1 && data.points.some((point) => point.length > 2);
    const closed = isClosedShape(element);
    const fill = closed ? data.fill : "none";
    const svg = svgEl("svg", {
      class: "cv-drawn",
      width: Math.max(1, Math.ceil(element.w)),
      height: Math.max(1, Math.ceil(element.h)),
      "aria-hidden": "true",
      focusable: "false",
    });
    svg.style.opacity = String(data.opacity);
    const hit = svgEl("path", {
      class: `cv-hit${closed && fill !== "none" ? " cv-hit-fill" : ""}`,
      d,
      "stroke-width": fmt(width + 14),
    });
    const ink = svgEl("path", {
      class: `cv-ink${filledStroke ? " cv-ink-outline" : ""} cv-fill-${fill}`,
      d,
      "stroke-width": filledStroke ? null : fmt(width),
      "stroke-dasharray": filledStroke ? null : dashArray(data),
    });
    svg.append(hit, ink);
    return svg;
  }

  function buildDrawn(element) {
    const node = elementNode(element);
    node.classList.add("cv-drawn-el");
    if (element.type === "shape") node.classList.add(`cv-shape-${element.data.kind}`);
    node.prepend(drawnSvg(element));
    return node;
  }

  function refreshDrawn(element) {
    const node = state.nodes.get(element.id);
    if (!node) return;
    const svg = node.querySelector(":scope > .cv-drawn");
    const next = drawnSvg(element);
    if (svg) svg.replaceWith(next);
    else node.prepend(next);
    applyGeometry(node, element);
    applyColor(node, element);
  }

  // Redimensiona um traco/forma escalando os pontos na proporcao da caixa.
  function scaleDrawn(element, w, hgt, base) {
    const src = base || { w: element.w, h: element.h, points: element.data.points };
    const nw = round1(clamp(w, 1, DRAWN_MAX));
    const nh = round1(clamp(hgt, 1, DRAWN_MAX));
    if (src.points) {
      const sx = nw / (src.w || 1);
      const sy = nh / (src.h || 1);
      element.data.points = src.points.map((point) => {
        const next = [round1(clamp(point[0] * sx, 0, DRAWN_MAX)), round1(clamp(point[1] * sy, 0, DRAWN_MAX))];
        if (point.length > 2) next.push(point[2]);
        return next;
      });
    }
    element.w = nw;
    element.h = nh;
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
    colsBox.addEventListener("pointerdown", (e) => onInnerPointerDown(e, element));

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
      }, icon("close", 12));
      const colHead = h("div", { class: "cv-kb-colhead" },
        titleInput,
        h("span", { class: "cv-kb-count", "aria-label": `${column.cards.length} cards` }, String(column.cards.length)),
        removeCol);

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
        }, icon("grip", 12));
        const removeCard = h("button", {
          type: "button", class: "cv-kb-carddel", title: "Excluir card",
          "aria-label": "Excluir card",
          onclick: (e) => { e.stopPropagation(); deleteCard(element, column, card); },
        }, icon("close", 11));
        cardNode.append(grip, text, removeCard);
        cardNode.addEventListener("pointerdown", (e) => onCardPointerDown(e, element, column, card, cardNode));
        cardsBox.append(cardNode);
      }
      const addCardBtn = h("button", {
        type: "button", class: "cv-kb-addcard", title: "Adicionar card",
        "aria-label": `Adicionar card na coluna ${column.title || ""}`,
        disabled: column.cards.length >= MAX_KANBAN_CARDS,
        onclick: (e) => { e.stopPropagation(); addCard(element, column); },
      }, icon("plus", 12), h("span", null, "card"));
      colNode.append(colHead, cardsBox, addCardBtn);
      colsBox.append(colNode);
    }

    const addCol = h("button", {
      type: "button", class: "cv-kb-addcol", title: "Adicionar coluna",
      "aria-label": "Adicionar coluna",
      disabled: columns.length >= MAX_KANBAN_COLS,
      onclick: (e) => { e.stopPropagation(); addColumn(element); },
    }, icon("plus", 12), h("span", null, "coluna"));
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

    grid.append(h("div", { class: "cv-sh-corner", "aria-hidden": "true" }));
    for (let c = 0; c < cols; c += 1) {
      grid.append(h("div", { class: "cv-sh-colhead", "aria-hidden": "true" }, colName(c)));
    }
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
    const mkTool = (sign, label, title, onClick) => h("button", {
      type: "button", class: "cv-btn cv-mini", title, "aria-label": title,
      onclick: (e) => { e.stopPropagation(); onClick(); },
    }, icon(sign, 11), label ? h("span", null, label) : null);
    tools.append(
      h("span", { class: "cv-sh-group" },
        h("span", { class: "cv-sh-glabel" }, "Linha"),
        mkTool("plus", "", "Adicionar linha", () => addSheetRow(element, 1)),
        mkTool("minus", "", "Remover linha", () => addSheetRow(element, -1))),
      h("span", { class: "cv-sh-group" },
        h("span", { class: "cv-sh-glabel" }, "Coluna"),
        mkTool("plus", "", "Adicionar coluna", () => addSheetCol(element, 1)),
        mkTool("minus", "", "Remover coluna", () => addSheetCol(element, -1))),
      h("span", { class: "cv-sh-sep" }, `${cols} × ${rows}`));
    tools.addEventListener("pointerdown", (e) => onInnerPointerDown(e, element));
    wrap.addEventListener("pointerdown", (e) => onInnerPointerDown(e, element));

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
    if (isDrawn(element) && (field === "w" || field === "h")) {
      scaleDrawn(element, field === "w" ? value : element.w, field === "h" ? value : element.h);
      refreshDrawn(element);
      scheduleSave();
      return element[field];
    }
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
      }, icon("close", 14)));
    if (!state.doc || !state.current) {
      fill(inspector, headEl, h("p", { class: "cv-empty-insp" }, "Abra ou crie um canvas para começar."));
      return;
    }
    const items = selectedElements();
    if (!items.length) {
      const parts = [headEl];
      if (isDrawTool(state.tool)) {
        const meta = TOOLS.find(([id]) => id === state.tool);
        parts.push(h("div", { class: "cv-insp-section" },
          h("div", { class: "cv-insp-label" }, "Ferramenta"),
          h("div", { class: "cv-type-pill" }, icon(meta[3], 13), h("span", null, meta[1]),
            h("kbd", null, `${toolDigit(meta[0])} / ${meta[2]}`))));
        parts.push(...stylePanel([]));
      }
      fill(inspector, ...parts, ...canvasSettings());
      return;
    }
    const primary = primaryElement();
    const parts = [headEl];
    if (items.length > 1) {
      parts.push(multiSummary(items));
      if (items.every(isDrawn)) parts.push(...stylePanel(items));
      parts.push(h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-actions" },
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(true) }, "Trazer para frente"),
          h("button", { type: "button", class: "cv-btn", onclick: () => commitOrder(false) }, "Enviar para trás"),
          h("button", { type: "button", class: "cv-btn", onclick: () => duplicateSelection() }, "Duplicar"),
          h("button", { type: "button", class: "cv-btn danger", onclick: () => deleteSelection() }, "Excluir"))));
    } else {
      const label = primary.type === "shape" ? SHAPE_LABELS[primary.data.kind] || typeLabel(primary.type) : typeLabel(primary.type);
      const glyph = primary.type === "shape" ? primary.data.kind : primary.type;
      parts.push(h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-insp-label" }, "Elemento"),
        h("div", { class: "cv-type-pill" }, icon(glyph, 13), h("span", null, label))));
      parts.push(...(isDrawn(primary) ? drawnSettings(primary) : elementSettings(primary)));
    }
    fill(inspector, ...parts);
  }

  function selectionBounds(items) {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const item of items) {
      minX = Math.min(minX, item.x);
      minY = Math.min(minY, item.y);
      maxX = Math.max(maxX, item.x + item.w);
      maxY = Math.max(maxY, item.y + item.h);
    }
    return { minX, minY, maxX, maxY };
  }

  function multiSummary(items) {
    const counts = {};
    for (const item of items) counts[item.type] = (counts[item.type] || 0) + 1;
    const box = selectionBounds(items);
    const locked = items.filter((item) => item.locked).length;
    return h("div", { class: "cv-insp-section" },
      h("div", { class: "cv-insp-label" }, "Seleção múltipla"),
      h("div", { class: "cv-insp-line" }, h("span", null, "Elementos"), h("strong", null, String(items.length))),
      ...TYPE_ORDER.filter((type) => counts[type]).map((type) => h("div", { class: "cv-insp-line cv-insp-sub" },
        h("span", null, typeLabel(type)),
        h("strong", null, String(counts[type])))),
      h("div", { class: "cv-insp-line" }, h("span", null, "Área"),
        h("strong", null, `${Math.round(box.maxX - box.minX)} × ${Math.round(box.maxY - box.minY)}`)),
      h("div", { class: "cv-insp-line" }, h("span", null, "Origem"),
        h("strong", null, `${Math.round(box.minX)}, ${Math.round(box.minY)}`)),
      locked ? h("div", { class: "cv-insp-line" }, h("span", null, "Bloqueados"), h("strong", null, String(locked))) : null,
      h("p", { class: "cv-empty-insp" }, "Shift+clique alterna; arraste no vazio para selecionar por área. Ctrl+C copia, Ctrl+D duplica."));
  }

  // Estilo de desenho: sem alvos edita o estilo da ferramenta; com alvos aplica
  // nos tracos/formas selecionados (um passo de historico por mudanca).
  function applyStyle(targets, key, value, history = true) {
    state.style = { ...state.style, [key]: value };
    saveStyle(state.style);
    if (!targets.length) return;
    if (history) pushHistory();
    for (const element of targets) {
      if (key === "color") element.color = value;
      else if (key === "fill") {
        if (isClosedShape(element)) element.data.fill = value;
      } else element.data[key] = value;
      refreshDrawn(element);
    }
    scheduleSave();
  }

  function stylePanel(targets) {
    const ref = targets.length ? (targets.find((item) => item.id === state.primary) || targets[targets.length - 1]) : null;
    const current = ref
      ? { color: ref.color, size: ref.data.size, dash: ref.data.dash, opacity: ref.data.opacity, fill: ref.data.fill || state.style.fill }
      : state.style;
    const showFill = targets.length ? targets.some(isClosedShape) : ["rect", "ellipse", "diamond"].includes(state.tool);

    const segmented = (label, key, options) => h("div", { class: "cv-field cv-style-field" },
      h("span", null, label),
      h("div", { class: "cv-seg-pick", role: "group", "aria-label": label },
        ...options.map(([id, text, title]) => h("button", {
          type: "button",
          class: "cv-seg-opt",
          title: title || text,
          "aria-pressed": current[key] === id ? "true" : "false",
          onclick: () => { applyStyle(targets, key, id); renderInspector(); },
        }, text))));

    const swatches = h("div", { class: "cv-swatches" },
      ...[INK_SWATCH, ...COLORS].map((color) => {
        const swatch = h("button", {
          type: "button",
          class: `cv-swatch${color.hex === INK ? " cv-swatch-ink" : ""}`,
          title: color.name,
          "aria-label": `Cor ${color.name}`,
          "aria-pressed": String(current.color).toLowerCase() === color.hex ? "true" : "false",
          onclick: () => { applyStyle(targets, "color", color.hex); renderInspector(); },
        });
        swatch.style.setProperty("--cv-swatch", inkColor(color.hex));
        return swatch;
      }));

    const opacityValue = h("strong", null, `${Math.round(current.opacity * 100)}%`);
    const opacity = h("input", {
      type: "range", class: "cv-range", min: "10", max: "100", step: "5",
      value: String(Math.round(current.opacity * 100)),
      "aria-label": "Opacidade",
    });
    let started = false;
    opacity.addEventListener("input", () => {
      const value = round2(clamp(Number(opacity.value) / 100, 0.1, 1));
      opacityValue.textContent = `${Math.round(value * 100)}%`;
      applyStyle(targets, "opacity", value, !started);
      started = true;
    });
    opacity.addEventListener("change", () => { started = false; });

    return [
      h("div", { class: "cv-insp-section cv-style" },
        h("div", { class: "cv-insp-label" }, "Estilo"),
        swatches,
        segmented("Espessura", "size", SIZE_OPTIONS),
        showFill ? segmented("Preenchimento", "fill", FILL_OPTIONS) : null,
        segmented("Traço", "dash", DASH_OPTIONS),
        h("label", { class: "cv-field cv-style-field" },
          h("span", { class: "cv-range-head" }, "Opacidade", opacityValue),
          opacity)),
    ];
  }

  function lockAndActions(element) {
    return h("div", { class: "cv-insp-section" },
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
        h("button", { type: "button", class: "cv-btn danger", onclick: () => deleteSelection() }, "Excluir")));
  }

  function drawnSettings(element) {
    const extra = element.type === "draw"
      ? h("div", { class: "cv-insp-line" }, h("span", null, "Pontos"), h("strong", null, String(element.data.points.length)))
      : null;
    return [
      h("div", { class: "cv-insp-section" },
        h("div", { class: "cv-row2" },
          numericField("X", element.x, { onCommit: (n) => setGeometry(element, "x", n) }),
          numericField("Y", element.y, { onCommit: (n) => setGeometry(element, "y", n) })),
        h("div", { class: "cv-row2" },
          numericField("Largura", Math.round(element.w), {
            min: 1, max: DRAWN_MAX,
            onCommit: (n) => Math.round(setGeometry(element, "w", n)),
          }),
          numericField("Altura", Math.round(element.h), {
            min: 1, max: DRAWN_MAX,
            onCommit: (n) => Math.round(setGeometry(element, "h", n)),
          })),
        extra),
      ...stylePanel([element]),
      lockAndActions(element),
    ];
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
      lockAndActions(element),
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

  // options.at: ponto do mundo onde o elemento nasce (centro); sem ele, o
  // centro da tela. options.data substitui os dados padrao; options.focus
  // foca o texto depois do render.
  function addElement(type, options = {}) {
    if (!state.doc) return null;
    if (state.doc.elements.length >= MAX_ELEMENTS) {
      toast(`Limite de ${MAX_ELEMENTS} elementos`);
      return null;
    }
    const meta = TYPE_META[type];
    if (!meta || isDrawn({ type })) return null;
    pushHistory();
    const view = state.doc.view;
    const cw = Math.max(320, stage.clientWidth);
    const ch = Math.max(240, stage.clientHeight);
    const centerX = options.at ? options.at.x : (cw / 2 - view.x) / view.zoom;
    const centerY = options.at ? options.at.y : (ch / 2 - view.y) / view.zoom;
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
      data: options.data || defaultData(type),
    };
    state.doc.elements.push(element);
    state.selection = new Set([element.id]);
    state.primary = element.id;
    if (state.tool !== "select" && state.tool !== "hand") setTool("select");
    renderDoc(options.focus ? () => {
      const node = state.nodes.get(element.id);
      const input = node && node.querySelector("textarea");
      if (input) {
        historyFields.add(input);
        input.focus();
      }
    } : undefined);
    scheduleSave();
    return element;
  }

  // --- ferramentas de desenho ---------------------------------------------

  const DRAW_MODES = new Set(["draw", "shape", "erase", "marquee"]);

  function isDrawTool(tool) {
    return tool === "pen" || SHAPE_KINDS.includes(tool);
  }

  function setTool(tool) {
    if (!TOOLS.some(([id]) => id === tool)) return;
    if (state.gesture && DRAW_MODES.has(state.gesture.mode)) abortGesture();
    state.tool = tool;
    for (const [id, button] of toolBtns) button.setAttribute("aria-pressed", id === tool ? "true" : "false");
    for (const [id] of TOOLS) stage.classList.toggle(`cv-tool-${id}`, id === tool);
    if (tool !== "select" && tool !== "hand" && state.selection.size) {
      state.selection = new Set();
      state.primary = null;
      updateSelectionClasses();
      updateChrome();
    }
    renderInspector();
  }

  function toWorld(clientX, clientY, rect = stage.getBoundingClientRect()) {
    const view = state.doc.view;
    return { x: (clientX - rect.left - view.x) / view.zoom, y: (clientY - rect.top - view.y) / view.zoom };
  }

  function pointerWorld() {
    if (!state.doc || !state.pointer.inside) return null;
    return toWorld(state.pointer.x, state.pointer.y);
  }

  function snapPoint(pt) {
    if (!state.doc.view.snap) return pt;
    return { x: Math.round(pt.x / SNAP_SIZE) * SNAP_SIZE, y: Math.round(pt.y / SNAP_SIZE) * SNAP_SIZE };
  }

  function topZ() {
    return state.doc.elements.reduce((max, element) => Math.max(max, element.z), 0);
  }

  function newDraft(style, outline) {
    const draft = svgEl("svg", { class: "cv-draft", width: 1, height: 1, "aria-hidden": "true" });
    draft.style.setProperty("--cv-ink", inkColor(style.color));
    draft.style.opacity = String(style.opacity);
    const path = svgEl("path", {
      class: `cv-ink${outline ? " cv-ink-outline" : ""}`,
      "stroke-width": outline ? null : fmt(strokeWidth(style)),
      "stroke-dasharray": outline ? null : dashArray(style),
    });
    draft.append(path);
    world.append(draft);
    return { draft, path };
  }

  // Desenha no proximo frame: varios pointermove viram um unico repaint.
  function scheduleDraft(g) {
    if (g.raf) return;
    g.raf = requestAnimationFrame(() => {
      g.raf = 0;
      if (state.gesture !== g) return;
      paintDraft(g);
    });
  }

  function paintDraft(g) {
    if (g.mode === "draw") {
      g.path.setAttribute("d", g.outline ? pressureOutline(g.points, strokeWidth(state.style)) || smoothPath(g.points) : smoothPath(g.points));
    } else if (g.mode === "shape") {
      const shape = shapeFromDrag(g, false);
      g.path.setAttribute("d", drawnPathD(shape));
      g.path.setAttribute("transform", `translate(${fmt(shape.x)} ${fmt(shape.y)})`);
      g.path.classList.toggle("cv-fill-semi", isClosedShape(shape) && shape.data.fill === "semi");
      g.path.classList.toggle("cv-fill-solid", isClosedShape(shape) && shape.data.fill === "solid");
    } else if (g.mode === "erase") {
      g.path.setAttribute("d", smoothPath(g.trail));
    }
  }

  function onStageCaptureDown(e) {
    // Um clique no palco encerra qualquer selecao de texto antiga da pagina,
    // para que Ctrl+C volte a copiar elementos.
    const sel = window.getSelection ? window.getSelection() : null;
    if (sel && !sel.isCollapsed && !isEditableTarget(e.target)) sel.removeAllRanges();
    // Os handlers do palco cancelam o pointerdown, o que impede o navegador de
    // tirar o foco do campo em edicao (nota, inspetor...). Sem isso o Delete
    // seguinte iria para o campo em vez de apagar a selecao.
    if (e.button === 0 && !isEditableTarget(e.target)) blurActiveField();
    if (state.tool === "select" || state.gesture || !state.doc) return;
    if (!overlay.hidden && !overlay.classList.contains("cv-hint")) return;
    if (e.button === 1 || state.space) return; // pan pelos handlers normais
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    blurActiveField();
    if (state.tool === "hand") {
      startPan(e, false);
      return;
    }
    try { stage.setPointerCapture(e.pointerId); } catch { /* ponteiro ja solto */ }
    const rect = stage.getBoundingClientRect();
    const pt = toWorld(e.clientX, e.clientY, rect);
    const base = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, rect, moved: false, raf: 0 };
    if (state.tool === "pen") {
      const pen = e.pointerType === "pen";
      const outline = pen && state.style.dash === "solid";
      state.gesture = {
        ...base, mode: "draw", pen, outline,
        points: [pen ? [pt.x, pt.y, e.pressure || 0.5] : [pt.x, pt.y]],
        ...newDraft(state.style, outline),
      };
    } else if (state.tool === "eraser") {
      const g = {
        ...base, mode: "erase", hits: new Set(), last: pt, trail: [[pt.x, pt.y]],
        ...newDraft({ ...DEFAULT_STYLE, size: "l", opacity: 0.35 }, false),
      };
      g.draft.classList.add("cv-erase-trail");
      state.gesture = g;
      eraseAlong(g, pt, pt);
    } else {
      const start = snapPoint(pt);
      state.gesture = {
        ...base, mode: "shape", kind: state.tool, start, cur: start, shift: e.shiftKey,
        ...newDraft(state.style, false),
      };
    }
    stage.classList.add("cv-drawing");
    paintDraft(state.gesture);
  }

  function shapeFromDrag(g, clicked) {
    const style = state.style;
    const kind = g.kind;
    const x0 = g.start.x;
    const y0 = g.start.y;
    let x1 = g.cur.x;
    let y1 = g.cur.y;
    const common = { id: uid(), type: "shape", z: 0, color: style.color, title: "", locked: false };
    const stroke = { size: style.size, dash: style.dash, opacity: style.opacity, kind };
    if (LINE_KINDS.includes(kind)) {
      if (g.shift) {
        const len = Math.hypot(x1 - x0, y1 - y0);
        const angle = Math.round(Math.atan2(y1 - y0, x1 - x0) / (Math.PI / 4)) * (Math.PI / 4);
        x1 = x0 + len * Math.cos(angle);
        y1 = y0 + len * Math.sin(angle);
      }
      const x = Math.floor(Math.min(x0, x1));
      const y = Math.floor(Math.min(y0, y1));
      return {
        ...common, x, y,
        w: clamp(Math.ceil(Math.max(x0, x1) - x), 1, DRAWN_MAX),
        h: clamp(Math.ceil(Math.max(y0, y1) - y), 1, DRAWN_MAX),
        data: { ...stroke, points: [[round1(x0 - x), round1(y0 - y)], [round1(x1 - x), round1(y1 - y)]] },
      };
    }
    let dx = x1 - x0;
    let dy = y1 - y0;
    if (clicked) {
      dx = g.shift ? 120 : 160;
      dy = g.shift ? 120 : 100;
      return {
        ...common, x: Math.round(x0 - dx / 2), y: Math.round(y0 - dy / 2), w: dx, h: dy,
        data: { ...stroke, fill: style.fill },
      };
    }
    if (g.shift) {
      const side = Math.max(Math.abs(dx), Math.abs(dy));
      dx = (dx < 0 ? -1 : 1) * side;
      dy = (dy < 0 ? -1 : 1) * side;
    }
    return {
      ...common,
      x: Math.round(Math.min(x0, x0 + dx)),
      y: Math.round(Math.min(y0, y0 + dy)),
      w: clamp(Math.round(Math.abs(dx)), 1, DRAWN_MAX),
      h: clamp(Math.round(Math.abs(dy)), 1, DRAWN_MAX),
      data: { ...stroke, fill: style.fill },
    };
  }

  function drawElementFromPoints(g) {
    const zoom = state.doc.view.zoom || 1;
    let epsilon = 0.4 / zoom;
    let points = simplifyPoints(g.points, epsilon);
    while (points.length > MAX_DRAW_POINTS) {
      epsilon *= 2;
      points = simplifyPoints(g.points, epsilon);
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [px, py] of points) {
      minX = Math.min(minX, px);
      minY = Math.min(minY, py);
      maxX = Math.max(maxX, px);
      maxY = Math.max(maxY, py);
    }
    const x = clampInt(Math.floor(minX), -COORD_LIMIT, COORD_LIMIT);
    const y = clampInt(Math.floor(minY), -COORD_LIMIT, COORD_LIMIT);
    const style = state.style;
    return {
      id: uid(),
      type: "draw",
      x,
      y,
      w: clamp(Math.ceil(maxX - x), 1, DRAWN_MAX),
      h: clamp(Math.ceil(maxY - y), 1, DRAWN_MAX),
      z: 0,
      color: style.color,
      title: "",
      locked: false,
      data: {
        size: style.size,
        dash: style.dash,
        opacity: style.opacity,
        points: points.map((point) => {
          const next = [round1(clamp(point[0] - x, 0, DRAWN_MAX)), round1(clamp(point[1] - y, 0, DRAWN_MAX))];
          if (g.pen && point.length > 2) next.push(round2(clamp(point[2], 0, 1)));
          return next;
        }),
      },
    };
  }

  // Insere um elemento novo sem reconstruir o mundo inteiro.
  function commitNewElement(element, select) {
    if (state.doc.elements.length >= MAX_ELEMENTS) {
      toast(`Limite de ${MAX_ELEMENTS} elementos`);
      return false;
    }
    pushHistory();
    element.z = clampInt(topZ() + 1, 0, 100000);
    state.doc.elements.push(element);
    const node = buildElement(element);
    state.nodes.set(element.id, node);
    world.append(node);
    if (select) {
      state.selection = new Set([element.id]);
      state.primary = element.id;
    }
    updateSelectionClasses();
    renderStageOverlay();
    renderInspector();
    updateChrome();
    scheduleSave();
    return true;
  }

  function eraseAlong(g, from, to) {
    const radius = 6 / (state.doc.view.zoom || 1);
    const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / (radius / 2)));
    const candidates = state.doc.elements.filter((element) => isDrawn(element) && !element.locked && !g.hits.has(element.id));
    for (let i = 0; i <= steps && candidates.length; i += 1) {
      const px = from.x + ((to.x - from.x) * i) / steps;
      const py = from.y + ((to.y - from.y) * i) / steps;
      for (let j = candidates.length - 1; j >= 0; j -= 1) {
        const element = candidates[j];
        if (!hitDrawn(element, px, py, radius)) continue;
        g.hits.add(element.id);
        candidates.splice(j, 1);
        const node = state.nodes.get(element.id);
        if (node) node.classList.add("cv-erasing");
      }
    }
  }

  function startMarquee(e) {
    e.preventDefault();
    const box = h("div", { class: "cv-marquee", "aria-hidden": "true" });
    box.hidden = true;
    stage.append(box);
    state.gesture = {
      mode: "marquee",
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      rect: stage.getBoundingClientRect(),
      box,
      base: e.shiftKey ? new Set(state.selection) : new Set(),
      additive: e.shiftKey,
      moved: false,
    };
  }

  function updateMarquee(g, e) {
    const left = Math.min(g.startX, e.clientX);
    const top = Math.min(g.startY, e.clientY);
    const width = Math.abs(e.clientX - g.startX);
    const height = Math.abs(e.clientY - g.startY);
    g.box.style.left = `${left - g.rect.left}px`;
    g.box.style.top = `${top - g.rect.top}px`;
    g.box.style.width = `${width}px`;
    g.box.style.height = `${height}px`;
    const a = toWorld(left, top, g.rect);
    const b = toWorld(left + width, top + height, g.rect);
    const next = new Set(g.base);
    let last = null;
    for (const element of state.doc.elements) {
      const ex2 = element.x + element.w;
      const ey2 = element.y + element.h;
      // Blocos so entram inteiros; o resto basta tocar a area.
      const hit = element.type === "frame"
        ? element.x >= a.x && element.y >= a.y && ex2 <= b.x && ey2 <= b.y
        : element.x <= b.x && ex2 >= a.x && element.y <= b.y && ey2 >= a.y;
      if (hit) {
        next.add(element.id);
        last = element.id;
      }
    }
    state.selection = next;
    if (last) state.primary = last;
    else if (!next.has(state.primary)) state.primary = next.size ? [...next][next.size - 1] : null;
    updateSelectionClasses();
  }

  function onDrawMove(g, e) {
    if (g.pointerId != null && e.pointerId !== g.pointerId) return;
    if (!g.moved && Math.hypot(e.clientX - g.startX, e.clientY - g.startY) > 3) g.moved = true;
    if (g.mode === "marquee") {
      if (!g.moved) return;
      g.box.hidden = false;
      updateMarquee(g, e);
      return;
    }
    if (g.mode === "shape") {
      g.cur = snapPoint(toWorld(e.clientX, e.clientY, g.rect));
      g.shift = e.shiftKey;
      scheduleDraft(g);
      return;
    }
    const coalesced = typeof e.getCoalescedEvents === "function" ? e.getCoalescedEvents() : [];
    const events = coalesced.length ? coalesced : [e];
    if (g.mode === "draw") {
      const minStep = 0.5 / (state.doc.view.zoom || 1);
      for (const ev of events) {
        const pt = toWorld(ev.clientX, ev.clientY, g.rect);
        const last = g.points[g.points.length - 1];
        if (Math.hypot(pt.x - last[0], pt.y - last[1]) < minStep) continue;
        g.points.push(g.pen ? [pt.x, pt.y, ev.pressure || 0.5] : [pt.x, pt.y]);
      }
      scheduleDraft(g);
      return;
    }
    if (g.mode === "erase") {
      for (const ev of events) {
        const pt = toWorld(ev.clientX, ev.clientY, g.rect);
        eraseAlong(g, g.last, pt);
        g.last = pt;
        g.trail.push([pt.x, pt.y]);
      }
      if (g.trail.length > 14) g.trail.splice(0, g.trail.length - 14);
      scheduleDraft(g);
    }
  }

  function onDrawUp(g, e) {
    if (g.pointerId != null && e && e.pointerId !== g.pointerId) return;
    if (g.mode === "marquee") {
      const moved = g.moved;
      gestureCleanup();
      if (!moved) {
        if (!g.additive) clearSelection();
        return;
      }
      afterSelection();
      return;
    }
    if (g.mode === "draw") {
      const element = drawElementFromPoints(g);
      gestureCleanup();
      commitNewElement(element, false);
      return;
    }
    if (g.mode === "shape") {
      const clicked = !g.moved;
      if (clicked && LINE_KINDS.includes(g.kind)) {
        gestureCleanup();
        return;
      }
      const element = shapeFromDrag(g, clicked);
      gestureCleanup();
      setTool("select");
      commitNewElement(element, true);
      return;
    }
    if (g.mode === "erase") {
      const hits = new Set(g.hits);
      gestureCleanup();
      if (!hits.size) return;
      pushHistory();
      state.doc.elements = state.doc.elements.filter((element) => !hits.has(element.id));
      state.selection = new Set([...state.selection].filter((id) => !hits.has(id)));
      if (state.primary && hits.has(state.primary)) state.primary = null;
      renderDoc();
      scheduleSave();
    }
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
    if (state.space || state.tool === "hand") {
      startPan(e, false);
      return;
    }
    startMarquee(e);
  }

  function onElementPointerDown(e, element, fromField = false) {
    if (state.space || e.button === 1) {
      e.stopPropagation();
      startPan(e, false);
      return;
    }
    if (e.button !== 0) return;
    e.stopPropagation();
    if (!fromField && isActionTarget(e.target)) return;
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
      base: isDrawn(element)
        ? { w: element.w, h: element.h, points: element.data.points ? element.data.points.map((point) => point.slice()) : null }
        : null,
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
    if (g.raf) cancelAnimationFrame(g.raf);
    if (g.draft && g.draft.isConnected) g.draft.remove();
    if (g.box && g.box.isConnected) g.box.remove();
    if (g.hits) {
      for (const id of g.hits) {
        const node = state.nodes.get(id);
        if (node) node.classList.remove("cv-erasing");
      }
    }
    if (g.pointerId != null) {
      try {
        if (stage.hasPointerCapture(g.pointerId)) stage.releasePointerCapture(g.pointerId);
      } catch { /* captura ja liberada */ }
    }
    if (g.cardNode) g.cardNode.classList.remove("cv-dragging");
    shell.classList.remove("cv-dragging-card");
    clearDropMarks();
    stage.classList.remove("cv-panning", "cv-moving", "cv-resizing", "cv-drawing");
    state.gesture = null;
  }

  function onPointerMove(e) {
    const g = state.gesture;
    if (!g) return;
    if (DRAW_MODES.has(g.mode)) {
      onDrawMove(g, e);
      return;
    }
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
      if (g.base) {
        let w = g.w + dxScreen / scale;
        let hh = g.h + dyScreen / scale;
        if (e.shiftKey) {
          const k = Math.max(w / (g.w || 1), hh / (g.h || 1));
          w = g.w * k;
          hh = g.h * k;
        }
        scaleDrawn(g.element, Math.max(1, w), Math.max(1, hh), g.base);
        refreshDrawn(g.element);
        return;
      }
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

  function onPointerUp(e) {
    const g = state.gesture;
    if (!g) return;
    if (DRAW_MODES.has(g.mode)) {
      onDrawUp(g, e);
      return;
    }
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

  // --- area de transferencia ---------------------------------------------
  //
  // Copiar guarda os elementos num clipboard interno e escreve JSON marcado
  // (CLIP_MARK) no clipboard do sistema pelo evento copy/cut; se o evento nao
  // vier, cai para navigator.clipboard.writeText. Colar usa o evento paste
  // (nao pede permissao de leitura); sem ele, cola do clipboard interno.

  function hasTextSelection() {
    const sel = window.getSelection ? window.getSelection() : null;
    return !!sel && !sel.isCollapsed && String(sel).trim() !== "";
  }

  function selectAll() {
    if (!state.doc || !state.doc.elements.length) return;
    if (state.tool !== "select" && state.tool !== "hand") setTool("select");
    state.selection = new Set(state.doc.elements.map((element) => element.id));
    state.primary = state.doc.elements[state.doc.elements.length - 1].id;
    afterSelection();
  }

  function copySelection() {
    const items = selectedElements();
    if (!items.length) return false;
    state.clipboard = JSON.parse(JSON.stringify(items));
    state.copyText = JSON.stringify({ [CLIP_MARK]: 1, elements: state.clipboard });
    state.paste = null;
    return true;
  }

  function writeSystemClipboard(text) {
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(text).catch(() => { /* fica so o clipboard interno */ });
      }
    } catch { /* sem API de clipboard */ }
  }

  function parseClip(text) {
    if (typeof text !== "string" || !text.startsWith("{") || !text.includes(CLIP_MARK)) return null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && parsed[CLIP_MARK] === 1 && Array.isArray(parsed.elements)) return parsed.elements.slice(0, MAX_ELEMENTS);
    } catch { /* texto comum */ }
    return null;
  }

  function pasteElements(rawElements, sourceKey) {
    const items = rawElements.map((raw) => normalizeElement(JSON.parse(JSON.stringify(raw)))).filter(Boolean);
    if (!items.length) {
      toast("Nada para colar.");
      return;
    }
    if (state.doc.elements.length + items.length > MAX_ELEMENTS) {
      toast(`Limite de ${MAX_ELEMENTS} elementos`);
      return;
    }
    const box = selectionBounds(items);
    const ptr = state.pointer;
    const key = ptr.inside ? `${Math.round(ptr.x)}:${Math.round(ptr.y)}` : "";
    let paste = state.paste;
    if (paste && paste.source === sourceKey && paste.key === key) {
      paste.n += 1;
    } else {
      // Com o cursor no palco, a primeira colagem centra nele; repetir sem
      // mexer o cursor (ou com ele fora do palco) desloca +20px a cada vez.
      paste = { source: sourceKey, key, n: 1, dx: 0, dy: 0 };
      if (ptr.inside) {
        const at = toWorld(ptr.x, ptr.y);
        paste.dx = at.x - (box.minX + box.maxX) / 2;
        paste.dy = at.y - (box.minY + box.maxY) / 2;
        paste.n = 0;
      }
      state.paste = paste;
    }
    const dx = Math.round(paste.dx + PASTE_STEP * paste.n);
    const dy = Math.round(paste.dy + PASTE_STEP * paste.n);
    pushHistory();
    let z = topZ();
    const created = [];
    for (const item of [...items].sort((a, b) => a.z - b.z)) {
      item.id = uid();
      createMissingIds(item);
      item.x = clampInt(item.x + dx, -COORD_LIMIT, COORD_LIMIT);
      item.y = clampInt(item.y + dy, -COORD_LIMIT, COORD_LIMIT);
      z = clampInt(z + 1, 0, 100000);
      item.z = z;
      state.doc.elements.push(item);
      created.push(item.id);
    }
    if (state.tool !== "select" && state.tool !== "hand") setTool("select");
    state.selection = new Set(created);
    state.primary = created[created.length - 1];
    renderDoc();
    scheduleSave();
  }

  function pasteAsText(text) {
    const clean = text.replace(/\r\n?/g, "\n").slice(0, MAX_TEXT);
    const short = !clean.includes("\n") && clean.length <= 80;
    if (short) addElement("text", { at: pointerWorld(), data: { text: clean, size: "body" } });
    else addElement("note", { at: pointerWorld(), data: { text: clean } });
  }

  function pasteText(text) {
    const parsed = parseClip(text);
    if (parsed) {
      pasteElements(parsed, text);
      return;
    }
    if (text && text.trim()) {
      pasteAsText(text);
      return;
    }
    if (state.clipboard) pasteElements(state.clipboard, state.copyText);
  }

  function canvasClipboardContext(e) {
    return !!state.doc && !isEditableTarget(e.target) && !isEditableTarget(document.activeElement)
      && !document.querySelector(".modal-back");
  }

  function onCopyOrCut(e) {
    if (!canvasClipboardContext(e) || hasTextSelection()) return;
    const cut = e.type === "cut";
    if (!state.clipPending) {
      if (!copySelection()) return;
    }
    state.clipPending = null;
    if (e.clipboardData) {
      e.clipboardData.setData("text/plain", state.copyText);
      e.preventDefault();
    } else {
      writeSystemClipboard(state.copyText);
    }
    if (cut) deleteSelection();
  }

  function onPaste(e) {
    if (!canvasClipboardContext(e)) return;
    state.pasteHandled = true;
    const text = e.clipboardData ? e.clipboardData.getData("text/plain") : "";
    e.preventDefault();
    pasteText(text);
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
    const lower = key.length === 1 ? key.toLowerCase() : key;
    if (mod && lower === "a") {
      e.preventDefault();
      selectAll();
      return;
    }
    if (mod && (lower === "c" || lower === "x") && !e.shiftKey && !e.altKey) {
      if (hasTextSelection() || !copySelection()) return;
      // Sem preventDefault: o evento copy/cut do navegador grava no clipboard
      // do sistema. Se ele nao chegar, o timer faz o trabalho.
      const pending = lower;
      state.clipPending = pending;
      setTimeout(() => {
        if (state.disposed || state.clipPending !== pending) return;
        state.clipPending = null;
        writeSystemClipboard(state.copyText);
        if (pending === "x") deleteSelection();
      }, 80);
      return;
    }
    if (mod && lower === "v" && !e.altKey) {
      state.pasteHandled = false;
      setTimeout(() => {
        if (state.disposed || state.pasteHandled || !state.doc) return;
        state.pasteHandled = true;
        if (state.clipboard) pasteElements(state.clipboard, state.copyText);
      }, 120);
      return;
    }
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
    if (key === "Enter" && !mod && !e.altKey && state.selection.size === 1 && !isActionTarget(e.target)) {
      const element = selectedElements()[0];
      if (element && editElement(element)) e.preventDefault();
      return;
    }
    if (key === "Escape") {
      if (state.gesture && DRAW_MODES.has(state.gesture.mode)) {
        abortGesture();
        return;
      }
      if (state.tool !== "select") {
        setTool("select");
        return;
      }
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
    if (!mod && !e.altKey && key.length === 1 && !state.gesture) {
      // Digito cru (nao lower): Shift+1 vira "!" e nao deve trocar de ferramenta.
      if (Object.prototype.hasOwnProperty.call(TOOL_DIGITS, key)) {
        e.preventDefault();
        setTool(TOOL_DIGITS[key]);
        return;
      }
      if (Object.prototype.hasOwnProperty.call(TOOL_KEYS, lower)) {
        e.preventDefault();
        setTool(TOOL_KEYS[lower]);
        return;
      }
      if ((lower === "t" || lower === "n") && !e.repeat) {
        e.preventDefault();
        addElement(lower === "t" ? "text" : "note", { at: pointerWorld(), focus: true });
        return;
      }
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
    if (DRAW_MODES.has(mode)) {
      if (mode === "marquee") afterSelection();
      return;
    }
    if (moved) {
      scheduleSave();
      if (mode === "move" || mode === "resize") renderInspector();
    }
  }

  // --- listeners -----------------------------------------------------------

  stage.addEventListener("pointerdown", onStageCaptureDown, { capture: true, signal });
  stage.addEventListener("pointerdown", onStagePointerDown, { signal });
  stage.addEventListener("pointermove", (e) => {
    state.pointer.x = e.clientX;
    state.pointer.y = e.clientY;
    state.pointer.inside = true;
  }, { passive: true, signal });
  stage.addEventListener("pointerleave", () => { state.pointer.inside = false; }, { signal });
  document.addEventListener("copy", onCopyOrCut, { signal });
  document.addEventListener("cut", onCopyOrCut, { signal });
  document.addEventListener("paste", onPaste, { signal });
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
