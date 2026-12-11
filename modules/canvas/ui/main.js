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
// O palco passa por baixo da barra flutuante; a origem do mundo (view 0,0) fica
// logo abaixo dela. Toda conversao ponteiro <-> mundo desconta esta altura.
const INSET_TOP = 56;
const INSET_BOTTOM = 64;
// Abaixo desta largura a lista e o inspetor viram paineis sobre o palco.
const COMPACT_W = 860;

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
// Opcoes dos controles segmentados: [id, nome, icone] (sem icone, mostra o nome).
const SIZE_OPTIONS = [["s", "Fino", "sizeS"], ["m", "Médio", "sizeM"], ["l", "Grosso", "sizeL"], ["xl", "Muito grosso", "sizeXl"]];
const FILL_OPTIONS = [["none", "Vazio", "fillNone"], ["semi", "Véu", "fillSemi"], ["solid", "Cheio", "fillSolid"]];
const DASH_OPTIONS = [["solid", "Contínuo", "dashSolid"], ["dashed", "Tracejado", "dashDashed"], ["dotted", "Pontilhado", "dashDotted"]];
const TEXT_SIZES = [["h1", "Título"], ["h2", "Subtítulo"], ["body", "Corpo"]];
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
  ext: { label: "Extensão", w: 420, h: 320, color: "#8b93a7" },
};

const TYPE_ORDER = ["note", "text", "kanban", "sheet", "frame", "ext", "draw", "shape"];

const SHORTCUT_GROUPS = [
  {
    title: "Navegação",
    items: [
      ["Espaço + arrastar", "Mover o canvas (ou ferramenta H)"],
      ["Botão direito + arrastar", "Mover o canvas"],
      ["Ctrl+= / Ctrl+-", "Zoom"],
    ],
  },
  {
    title: "Ferramentas",
    items: [
      ["1 2 3 4", "Selecionar, mão, caneta, borracha (V H P E)"],
      ["5 6 7 8 9", "Retângulo, elipse, losango, linha, seta (R O G L A)"],
      ["T N", "Texto / nota no cursor"],
      ["Shift", "Formas: quadrado, círculo, 45°"],
    ],
  },
  {
    title: "Seleção",
    items: [
      ["Arrastar no vazio", "Seleção por área"],
      ["Shift+clique", "Alternar na seleção"],
      ["Ctrl+A", "Selecionar tudo"],
      ["Esc", "Voltar à seleção / desselecionar"],
    ],
  },
  {
    title: "Edição",
    items: [
      ["Botão direito no vazio", "Adicionar elemento/widget"],
      ["Setas", "Mover 1px (Shift: 10px)"],
      ["Ctrl+C / Ctrl+X", "Copiar / recortar"],
      ["Ctrl+V", "Colar (texto vira nota)"],
      ["Delete", "Excluir seleção"],
      ["Ctrl+D", "Duplicar"],
      ["Ctrl+Z", "Desfazer"],
      ["Ctrl+Shift+Z", "Refazer"],
      ["Ctrl+Y", "Refazer"],
    ],
  },
  {
    title: "Arquivo",
    items: [
      ["Ctrl+S", "Salvar agora"],
    ],
  },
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

// Icones originais desenhados via DOM (nunca innerHTML), viewBox 24x24. Cada
// parte e um path em currentColor ou [path, opcoes]: soft (preenchimento leve),
// solid (preenchido), w (espessura), dash (tracejado), ink (cor da caneta).
const SVG_NS = "http://www.w3.org/2000/svg";
const tile = (x, y, w, h, r) =>
  `M${x + r} ${y}h${w - 2 * r}a${r} ${r} 0 0 1 ${r} ${r}v${h - 2 * r}a${r} ${r} 0 0 1 ${-r} ${r}h${2 * r - w}a${r} ${r} 0 0 1 ${-r} ${-r}v${2 * r - h}a${r} ${r} 0 0 1 ${r} ${-r}z`;
const SOFT = { soft: true };
const DOT = { w: 2.6 };
const ICONS = {
  note: [["M6.5 4h11A2.5 2.5 0 0 1 20 6.5v8L14.5 20h-8A2.5 2.5 0 0 1 4 17.5v-11A2.5 2.5 0 0 1 6.5 4z", SOFT], "M14.5 20v-3a2.5 2.5 0 0 1 2.5-2.5h3", "M8 8.75h8", "M8 12.25h4"],
  text: ["M5 8V6.5A1.5 1.5 0 0 1 6.5 5h11A1.5 1.5 0 0 1 19 6.5V8", "M12 5v14", "M9.25 19h5.5"],
  kanban: [[tile(3.5, 4.5, 4.75, 15, 1.6), SOFT], [tile(9.75, 4.5, 4.75, 10, 1.6), SOFT], [tile(16, 4.5, 4.75, 6.5, 1.6), SOFT]],
  sheet: [[tile(3.5, 5, 17, 14, 2.6), SOFT], "M3.5 9.75h17", "M3.5 14.4h17", "M9.5 9.75V19"],
  frame: [[tile(3.5, 4.5, 17, 15, 3.6), SOFT], "M7.25 8.5h5"],
  terminal: ["M5.5 7.5 10.5 12l-5 4.5", "M12.5 17h6"],
  undo: ["M8.5 13.5l-4-4 4-4", "M4.5 9.5h9.75a5 5 0 0 1 0 10H11"],
  redo: ["M15.5 13.5l4-4-4-4", "M19.5 9.5H9.75a5 5 0 0 0 0 10H13"],
  minus: ["M6 12h12"],
  plus: ["M12 6v12", "M6 12h12"],
  fit: ["M4.5 9V7A2.5 2.5 0 0 1 7 4.5h2", "M15 4.5h2A2.5 2.5 0 0 1 19.5 7v2", "M19.5 15v2a2.5 2.5 0 0 1-2.5 2.5h-2", "M9 19.5H7A2.5 2.5 0 0 1 4.5 17v-2", [tile(8.75, 9.5, 6.5, 5, 1.2), SOFT]],
  rail: [tile(3.5, 5, 17, 14, 3), ["M6.5 5h3v14h-3a3 3 0 0 1-3-3V8a3 3 0 0 1 3-3z", SOFT]],
  adjust: ["M4 8h7.5", "M16.5 8H20", "M4 16h3.5", "M12.5 16H20", ["M16.5 8a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0", SOFT], ["M12.5 16a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0", SOFT]],
  close: ["M7.5 7.5l9 9", "M16.5 7.5l-9 9"],
  more: [["M6 12h.01", DOT], ["M12 12h.01", DOT], ["M18 12h.01", DOT]],
  chevron: ["M9.5 6.5 15 12l-5.5 5.5"],
  search: ["M16 10.5a5.5 5.5 0 1 1-11 0a5.5 5.5 0 1 1 11 0", "M14.75 14.75 19 19"],
  lock: [[tile(5.75, 10.75, 12.5, 9, 2.5), SOFT], "M8.5 10.75V8a3.5 3.5 0 0 1 7 0v2.75"],
  pencil: ["M15.2 5l3.8 3.8L9 18.8l-4.6.8.8-4.6z", "M13 7.2l3.8 3.8"],
  copy: [[tile(8.5, 8.5, 11.5, 11.5, 2.6), SOFT], "M15.5 5.6A2.6 2.6 0 0 0 13.4 4H6.6A2.6 2.6 0 0 0 4 6.6v6.8a2.6 2.6 0 0 0 1.6 2.1"],
  trash: ["M4.5 7h15", "M9.5 7V5.5A1.5 1.5 0 0 1 11 4h2a1.5 1.5 0 0 1 1.5 1.5V7", "M6.5 7l.8 10.7a2 2 0 0 0 2 1.8h5.4a2 2 0 0 0 2-1.8L17.5 7"],
  front: ["M4.5 14.5V7A2.5 2.5 0 0 1 7 4.5h7.5", [tile(8.5, 8.5, 11, 11, 2.5), { solid: true }]],
  back: [[tile(4.5, 4.5, 11, 11, 2.5), SOFT], "M19.5 9.5V17a2.5 2.5 0 0 1-2.5 2.5H9.5"],
  grip: [["M9 6h.01", DOT], ["M15 6h.01", DOT], ["M9 12h.01", DOT], ["M15 12h.01", DOT], ["M9 18h.01", DOT], ["M15 18h.01", DOT]],
  select: [["M6.1 4.7l12 5.6a.7.7 0 0 1-.1 1.3l-4.7 1.5-2 4.6a.7.7 0 0 1-1.3-.1L5.2 5.6a.7.7 0 0 1 .9-.9z", SOFT]],
  hand: ["M8 12.5V6.5a1.5 1.5 0 0 1 3 0V11", "M11 10.5V5a1.5 1.5 0 0 1 3 0v5.5", "M14 10.5V7a1.5 1.5 0 0 1 3 0v7a6 6 0 0 1-6 6h-.6a5.4 5.4 0 0 1-4.5-2.4L4.6 14.3a1.5 1.5 0 0 1 2.4-1.8L8 14"],
  draw: [["M15.7 3.7l3.6 3.6-9.2 9.2-4.4.8.8-4.4z", SOFT], ["M4.5 20.5h15", { ink: true, w: 2.6 }]],
  eraser: ["M10 19.5h9.5", ["M4.7 14.3l9.1-9.1a1.8 1.8 0 0 1 2.6 0l2.4 2.4a1.8 1.8 0 0 1 0 2.6L10.6 18.4a3.5 3.5 0 0 1-2.5 1.1H8a3.5 3.5 0 0 1-2.5-1L4.7 17a1.9 1.9 0 0 1 0-2.7z", SOFT], "M9 10l5 5"],
  rect: [tile(4, 6, 16, 12, 2)],
  ellipse: ["M20.5 12c0 3.6-3.8 6.5-8.5 6.5S3.5 15.6 3.5 12 7.3 5.5 12 5.5s8.5 2.9 8.5 6.5z"],
  diamond: ["M13 4.2l6.8 6.8a1.4 1.4 0 0 1 0 2L13 19.8a1.4 1.4 0 0 1-2 0L4.2 13a1.4 1.4 0 0 1 0-2L11 4.2a1.4 1.4 0 0 1 2 0z"],
  line: ["M5 19 19 5"],
  arrow: ["M5 19 19 5", "M10.5 5H19v8.5"],
  shape: [[tile(3.5, 10, 9.5, 9.5, 2), SOFT], "M9.8 7a5 5 0 1 1 6.2 7.3"],
  sizeS: [["M4 12h16", { w: 1.5 }]],
  sizeM: [["M4 12h16", { w: 3 }]],
  sizeL: [["M5 12h14", { w: 5.5 }]],
  sizeXl: [["M6.5 12h11", { w: 9 }]],
  fillNone: [tile(5, 5, 14, 14, 3.5)],
  fillSemi: [[tile(5, 5, 14, 14, 3.5), SOFT]],
  fillSolid: [[tile(5, 5, 14, 14, 3.5), { solid: true }]],
  dashSolid: [["M3 12h18", { w: 2 }]],
  dashDashed: [["M3 12h18", { w: 2, dash: "3.5 3.75" }]],
  dashDotted: [["M3.5 12h17.5", { w: 2.4, dash: "0 4.2" }]],
};

function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", String(size));
  svg.setAttribute("height", String(size));
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", `cv-ico cv-ico-${name}`);
  for (const part of ICONS[name] || []) {
    const [d, opts] = Array.isArray(part) ? part : [part, {}];
    const path = document.createElementNS(SVG_NS, "path");
    path.setAttribute("d", d);
    if (opts.soft || opts.solid) path.setAttribute("fill", "currentColor");
    if (opts.soft) path.setAttribute("fill-opacity", "0.2");
    if (opts.w) path.setAttribute("stroke-width", String(opts.w));
    if (opts.dash) path.setAttribute("stroke-dasharray", opts.dash);
    if (opts.ink) path.setAttribute("class", "cv-ico-ink");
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

// --- blocos de extensao ----------------------------------------------------
//
// O canvas nao conhece extensions concretas: le o registro global que cada
// extensao publica em window.__easyworkCanvasExt antes do canvas montar (e
// tolera registro tardio). O registro pode estar ausente quando o modulo esta
// desligado; nesse caso o bloco continua no documento e mostra um aviso.

const EXT_KIND_RE = /^[a-z][a-z0-9-]{1,30}$/;
const EXT_MAX_KEYS = 60;
const EXT_MAX_STRING = 8000;
const EXT_MAX_JSON = 20000;

function extRegistry() {
  try {
    const registry = typeof window !== "undefined" ? window.__easyworkCanvasExt : null;
    return registry && typeof registry === "object" && !Array.isArray(registry) ? registry : {};
  } catch {
    return {};
  }
}

function extDefinition(kind) {
  if (typeof kind !== "string" || !EXT_KIND_RE.test(kind)) return null;
  const def = extRegistry()[kind];
  return def && typeof def === "object" && !Array.isArray(def) ? def : null;
}

function isPlainObject(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extColor(def) {
  return def && isHex(def.color) ? String(def.color).toLowerCase() : TYPE_META.ext.color;
}

function extIconName(def) {
  const name = def && typeof def.icon === "string" ? def.icon : "";
  return Object.prototype.hasOwnProperty.call(ICONS, name) ? name : "frame";
}

function extPayload(raw) {
  if (!isPlainObject(raw)) return {};
  const out = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (count >= EXT_MAX_KEYS) break;
    if (typeof key !== "string") continue;
    if (typeof value === "string") out[key] = value.slice(0, EXT_MAX_STRING);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean" || value === null) out[key] = value;
    else continue;
    count += 1;
  }
  // O backend limita o JSON do payload; descarta as ultimas chaves se preciso.
  const keys = Object.keys(out);
  while (keys.length) {
    const json = JSON.stringify(out);
    const size = typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(json).length
      : json.length;
    if (size <= EXT_MAX_JSON) break;
    delete out[keys.pop()];
  }
  return out;
}

function extDefaults(def) {
  if (!def || typeof def.defaults !== "function") return {};
  try {
    return extPayload(def.defaults());
  } catch {
    return {};
  }
}

function extLabel(def, fallback = "Extensão") {
  const label = def && typeof def.label === "string" ? def.label.trim() : "";
  return label || fallback;
}

function elementLabel(element) {
  if (!element) return "Bloco";
  if (element.type === "ext") {
    const data = isPlainObject(element.data) ? element.data : {};
    return extLabel(extDefinition(data.kind));
  }
  return typeLabel(element.type);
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
  if (type === "ext") return { kind: "", payload: {} };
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
  else if (type === "ext") {
    const kind = typeof data.kind === "string" ? data.kind : "";
    if (!EXT_KIND_RE.test(kind)) return null;
    const def = extDefinition(kind);
    const source = isPlainObject(data.payload) ? data.payload : {};
    let payloadSource = source;
    if (def && typeof def.normalize === "function") {
      try {
        payloadSource = def.normalize(source);
      } catch {
        payloadSource = source;
      }
    }
    normalizedData = { kind, payload: extPayload(payloadSource) };
  }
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
    railOpen: true,
    compact: false,
    widePanels: null,
    openGroups: new Set(),
    space: false,
    gesture: null,
    rightPanMoved: false,
    rightPanAt: 0,
    insertAt: null,
    insertOpenedAt: 0,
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
  // Limpezas registradas pelos blocos de extensao (ex.: fechar um terminal ao
  // reconstruir o DOM ou sair da rota). Uma lista por id de elemento.
  const extCleanups = new Map();
  let toastTimer = 0;
  let railTimer = 0;

  // --- shell ---------------------------------------------------------------

  const addBtns = new Map();
  const extAddBtns = new Map();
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

  // Botao so com icone: nome no aria-label, nome + atalho na dica (data-tip).
  function iconButton(glyph, label, keys, onclick, extra = {}) {
    return h("button", {
      type: "button",
      ...extra,
      class: `cv-btn cv-icon${extra.class ? ` ${extra.class}` : ""}`,
      "aria-label": label,
      "data-tip": keys ? `${label}  ·  ${keys}` : label,
      onclick,
    }, icon(glyph));
  }

  const undoBtn = iconButton("undo", "Desfazer", "Ctrl+Z", () => undo());
  const redoBtn = iconButton("redo", "Refazer", "Ctrl+Shift+Z", () => redo());
  const zoomOutBtn = iconButton("minus", "Diminuir zoom", "Ctrl+-", () => zoomBy(1 / 1.2));
  const zoomInBtn = iconButton("plus", "Aumentar zoom", "Ctrl+=", () => zoomBy(1.2));
  const fitBtn = iconButton("fit", "Ajustar à tela", "", () => fitView());
  const railBtn = iconButton("rail", "Lista de canvases", "", () => toggleRail(),
    { class: "cv-toggle cv-tip-start", "aria-expanded": "true" });
  const inspectorBtn = iconButton("adjust", "Inspetor", "", () => toggleInspector(),
    { class: "cv-toggle cv-insp-toggle cv-tip-end", "aria-expanded": "true" });

  function addButton(type) {
    const { label, color } = TYPE_META[type];
    const button = iconButton(type, `Adicionar ${label.toLowerCase()}`, { note: "N", text: "T" }[type], () => {
      closePops();
      addElement(type);
    }, { class: "cv-tool", "data-type": type });
    button.append(h("span", { class: "cv-btn-label", "aria-hidden": "true" }, label));
    button.style.setProperty("--cv-mini", color);
    addBtns.set(type, button);
    return button;
  }

  function addExtButton(kind, def) {
    const label = extLabel(def, kind);
    const button = iconButton(extIconName(def), `Adicionar ${label.toLowerCase()}`, "", () => {
      closePops();
      addElement("ext", { kind });
    }, { class: "cv-tool", "data-type": "ext", "data-kind": kind });
    button.append(h("span", { class: "cv-btn-label", "aria-hidden": "true" }, label));
    button.style.setProperty("--cv-mini", extColor(def));
    extAddBtns.set(kind, button);
    return button;
  }

  // O registro pode aparecer depois do mount: completa o menu sob demanda e
  // remove botoes cuja extensao saiu do registro.
  function syncExtButtons() {
    const items = addGroup.wrap.querySelector(".cv-dock-items");
    if (!items) return;
    const registry = extRegistry();
    for (const kind of Object.keys(registry)) {
      if (extAddBtns.has(kind)) continue;
      const def = extDefinition(kind);
      if (!def) continue;
      items.append(addExtButton(kind, def));
    }
    for (const [kind, button] of extAddBtns) {
      if (!extDefinition(kind)) {
        button.remove();
        extAddBtns.delete(kind);
      }
    }
  }

  function toolButton([id, label, key, glyph]) {
    const button = iconButton(glyph, label, `${toolDigit(id)} ou ${key}`, () => {
      closePops();
      setTool(id);
    }, {
      class: "cv-pick",
      "aria-keyshortcuts": `${toolDigit(id)} ${key}`,
      "aria-pressed": id === state.tool ? "true" : "false",
      "data-tool": id,
    });
    button.append(h("span", { class: "cv-btn-label", "aria-hidden": "true" }, label));
    toolBtns.set(id, button);
    return button;
  }

  // Grupo do dock que vira um botao + popover quando falta largura (no CSS).
  function dockGroup(name, label, glyph, buttons) {
    const trigger = iconButton(glyph, label, "", () => {
      const open = !wrap.classList.contains("is-open");
      closePops();
      wrap.classList.toggle("is-open", open);
      trigger.setAttribute("aria-expanded", open ? "true" : "false");
    }, { class: "cv-more", "aria-expanded": "false" });
    const wrap = h("div", { class: `cv-dock-group cv-dock-${name}` },
      trigger,
      h("div", { class: "cv-dock-items", role: "group", "aria-label": label }, ...buttons));
    return { wrap, trigger };
  }

  const shapesGroup = dockGroup("shapes", "Formas", "shape", TOOLS.slice(4).map(toolButton));
  const addGroup = dockGroup("add", "Adicionar elemento", "plus", ["note", "text", "kanban", "sheet", "frame"].map(addButton));
  syncExtButtons();
  addGroup.trigger.addEventListener("click", syncExtButtons);
  const dockSep = () => h("span", { class: "cv-dock-sep", "aria-hidden": "true" });

  function closePops() {
    let closed = false;
    for (const { wrap, trigger } of [shapesGroup, addGroup]) {
      if (!wrap.classList.contains("is-open")) continue;
      if (wrap.contains(document.activeElement)) trigger.focus();
      wrap.classList.remove("is-open");
      trigger.setAttribute("aria-expanded", "false");
      closed = true;
    }
    return closed;
  }

  const dock = h("div", { class: "cv-dock cv-glass", role: "toolbar", "aria-label": "Ferramentas do canvas" },
    h("div", { class: "cv-dock-items", role: "group", "aria-label": "Navegar" }, ...TOOLS.slice(0, 2).map(toolButton)),
    dockSep(),
    h("div", { class: "cv-dock-items", role: "group", "aria-label": "Desenhar" }, ...TOOLS.slice(2, 4).map(toolButton)),
    dockSep(),
    shapesGroup.wrap,
    dockSep(),
    addGroup.wrap);
  const dockSlot = h("div", { class: "cv-dock-slot" }, dock);

  const toolbar = h("div", { class: "cv-toolbar", role: "toolbar", "aria-label": "Barra do canvas" },
    h("div", { class: "cv-tgroup cv-glass cv-ident" }, railBtn, titleLabel, statusBtn),
    h("span", { class: "cv-spacer" }),
    h("div", { class: "cv-tgroup cv-glass", role: "group", "aria-label": "Histórico" }, undoBtn, redoBtn),
    h("div", { class: "cv-tgroup cv-glass cv-zoom", role: "group", "aria-label": "Zoom" },
      zoomOutBtn, zoomLabel, zoomInBtn, fitBtn),
    h("div", { class: "cv-tgroup cv-glass" }, inspectorBtn));

  const railCount = h("span", { class: "cv-rail-count" });
  const filterInput = h("input", {
    type: "search",
    class: "cv-filter",
    placeholder: "Buscar por título",
    "aria-label": "Filtrar canvases por título",
    autocomplete: "off",
    oninput: (e) => { state.filter = e.target.value; renderRailList(); },
  });
  const newBtn = iconButton("plus", "Novo canvas", "", () => createCanvas(), { class: "cv-new cv-tip-end" });
  const railList = h("div", { class: "cv-rail-list", role: "list", "aria-label": "Canvases" });
  const rail = h("aside", { class: "cv-rail", "aria-label": "Canvases" },
    h("div", { class: "cv-rail-head" },
      h("h2", { class: "cv-rail-title" }, "Canvases"),
      railCount,
      h("span", { class: "cv-spacer" }),
      newBtn),
    h("div", { class: "cv-search" }, icon("search", 15), filterInput),
    railList);

  const world = h("div", { class: "cv-world" });
  const overlay = h("div", { class: "cv-stage-overlay" });
  const stage = h("div", {
    class: "cv-stage cv-tool-select", tabindex: "0", "aria-label": "Palco do canvas",
  }, world, overlay);
  const inspectorHead = h("div", { class: "cv-insp-head" });
  const inspectorBody = h("div", { class: "cv-insp-body" });
  const inspector = h("aside", { class: "cv-inspector cv-glass", "aria-label": "Inspetor" }, inspectorHead, inspectorBody);
  // Barra, dock e inspetor sao irmaos do palco, nao filhos: fora dos proprios
  // limites eles nao interceptam nenhum evento de ponteiro do canvas.
  const area = h("div", { class: "cv-area" }, stage, toolbar, inspector, dockSlot);
  const shell = h("div", { class: "cv-shell" }, rail, area);
  shell.style.setProperty("--cv-inset-top", `${INSET_TOP}px`);

  fill(el, shell);

  // --- paineis e menu -------------------------------------------------------

  function syncPanels() {
    shell.classList.toggle("cv-compact", state.compact);
    shell.classList.toggle("cv-rail-closed", !state.railOpen);
    shell.classList.toggle("cv-inspector-closed", !state.inspectorOpen);
    railBtn.setAttribute("aria-expanded", state.railOpen ? "true" : "false");
    inspectorBtn.setAttribute("aria-expanded", state.inspectorOpen ? "true" : "false");
  }

  function toggleRail(open = !state.railOpen) {
    state.railOpen = open;
    if (open && state.compact && state.inspectorOpen) toggleInspector();
    syncPanels();
  }

  // Ao estreitar, os paineis fecham para devolver o palco; ao alargar, voltam
  // ao estado em que estavam.
  function onShellResize() {
    const width = shell.clientWidth;
    if (!width) return;
    closePops();
    const compact = width < COMPACT_W;
    if (compact === state.compact) return;
    state.compact = compact;
    if (compact) {
      state.widePanels = { rail: state.railOpen, inspector: state.inspectorOpen };
      state.railOpen = false;
      state.inspectorOpen = false;
    } else if (state.widePanels) {
      state.railOpen = state.widePanels.rail;
      state.inspectorOpen = state.widePanels.inspector;
    }
    closeMenu();
    renderInspector();
  }

  let menu = null;

  function closeMenu(refocus = false) {
    if (!menu) return;
    const { node, anchorFor } = menu;
    menu = null;
    node.remove();
    const anchor = anchorFor();
    if (!anchor) return;
    anchor.setAttribute("aria-expanded", "false");
    if (refocus) anchor.focus();
  }

  // items: [icone, rotulo, acao, perigoso]. anchorFor devolve o botao atual (a
  // lista pode ter sido redesenhada enquanto o menu estava aberto).
  function openMenu(x, y, anchorFor, label, items) {
    closeMenu();
    const buttons = items.map(([glyph, text, action, danger]) => h("button", {
      type: "button", role: "menuitem", tabindex: "-1", class: `cv-menu-item${danger ? " danger" : ""}`,
      onclick: () => { closeMenu(true); action(); },
    }, icon(glyph, 16), h("span", null, text)));
    const node = h("div", { class: "cv-menu", role: "menu", "aria-label": label }, ...buttons);
    node.addEventListener("keydown", (e) => {
      const at = buttons.indexOf(document.activeElement);
      const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[e.key];
      if (to !== undefined) {
        e.preventDefault();
        buttons[(to + buttons.length) % buttons.length].focus();
      } else if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        closeMenu(true);
      }
      // Com o menu aberto, so Ctrl+S continua chegando aos atalhos do canvas.
      if (!(e.ctrlKey || e.metaKey)) e.stopPropagation();
    });
    shell.append(node);
    const rect = shell.getBoundingClientRect();
    node.style.left = `${clamp(x - rect.left, 8, Math.max(8, rect.width - node.offsetWidth - 8))}px`;
    node.style.top = `${clamp(y - rect.top, 8, Math.max(8, rect.height - node.offsetHeight - 8))}px`;
    menu = { node, anchorFor };
    const anchor = anchorFor();
    if (anchor) anchor.setAttribute("aria-expanded", "true");
    buttons[0].focus({ preventScroll: true });
  }

  function openCanvasMenu(canvas, x, y) {
    const row = () => [...railList.children].find((item) => item.dataset.id === canvas.id);
    openMenu(x, y, () => row() && row().querySelector(".cv-rail-more"), `Ações de ${canvas.title || "canvas"}`, [
      ["pencil", "Renomear", () => startRename(canvas.id)],
      ["copy", "Duplicar", () => duplicateCanvas(canvas.id)],
      ["trash", "Excluir…", () => confirmDeleteCanvas(canvas.id), true],
    ]);
  }

  // Menu de insercao do botao direito: basicos + widgets registrados, agrupados
  // pelo campo `group` do registro (widgets sem group caem em "Dashboard").
  function insertMenuSections() {
    const sections = [{
      title: "Básico",
      items: ["note", "text", "kanban", "sheet", "frame"].map((type) => ({
        type,
        label: TYPE_META[type].label,
        icon: type,
        color: TYPE_META[type].color,
      })),
    }];
    const groups = new Map();
    const registry = extRegistry();
    for (const kind of Object.keys(registry)) {
      const def = extDefinition(kind);
      if (!def) continue;
      const group = typeof def.group === "string" && def.group.trim() ? def.group.trim() : "Dashboard";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({
        kind,
        label: extLabel(def, kind),
        icon: extIconName(def),
        color: extColor(def),
      });
    }
    for (const [title, items] of groups) {
      if (title !== "Dashboard") sections.push({ title, items });
    }
    if (groups.has("Dashboard")) sections.push({ title: "Dashboard", items: groups.get("Dashboard") });
    return sections;
  }

  function openInsertMenu(clientX, clientY) {
    if (!state.doc) return;
    const at = toWorld(clientX, clientY);
    const buttons = [];
    const children = [];
    for (const section of insertMenuSections()) {
      if (!section.items.length) continue;
      if (children.length) children.push(h("div", { class: "cv-menu-sep", role: "separator" }));
      children.push(h("div", { class: "cv-menu-head", role: "presentation" }, section.title));
      for (const item of section.items) {
        const button = h("button", {
          type: "button",
          role: "menuitem",
          tabindex: "-1",
          class: "cv-menu-item",
          onclick: () => {
            closeMenu();
            if (item.type) addElement(item.type, { at });
            else addElement("ext", { kind: item.kind, at });
            stage.focus({ preventScroll: true });
          },
        }, icon(item.icon, 16), h("span", null, item.label));
        if (item.color) button.style.setProperty("--cv-mini", item.color);
        buttons.push(button);
        children.push(button);
      }
    }
    if (!buttons.length) return;
    closeMenu();
    const node = h("div", {
      class: "cv-menu cv-menu-insert", role: "menu", "aria-label": "Adicionar ao canvas",
    }, ...children);
    node.addEventListener("keydown", (e) => {
      const index = buttons.indexOf(document.activeElement);
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        e.preventDefault();
        let next;
        if (e.key === "Home") next = 0;
        else if (e.key === "End") next = buttons.length - 1;
        else if (e.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % buttons.length;
        else next = index < 0 ? buttons.length - 1 : (index - 1 + buttons.length) % buttons.length;
        buttons[next].focus();
      } else if (e.key === "Escape" || e.key === "Tab") {
        e.preventDefault();
        closeMenu();
        stage.focus({ preventScroll: true });
      }
      if (!(e.ctrlKey || e.metaKey)) e.stopPropagation();
    });
    shell.append(node);
    const rect = shell.getBoundingClientRect();
    node.style.left = `${clamp(clientX - rect.left, 8, Math.max(8, rect.width - node.offsetWidth - 8))}px`;
    node.style.top = `${clamp(clientY - rect.top, 8, Math.max(8, rect.height - node.offsetHeight - 8))}px`;
    menu = { node, anchorFor: () => null };
    buttons[0].focus({ preventScroll: true });
  }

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

  // --- limpeza de blocos de extensao ---------------------------------------

  function registerExtCleanup(element, fn) {
    if (!element || typeof fn !== "function") return;
    let list = extCleanups.get(element.id);
    if (!list) {
      list = [];
      extCleanups.set(element.id, list);
    }
    list.push(fn);
  }

  function runExtCleanups(ids = null) {
    const targets = ids ? [...ids] : [...extCleanups.keys()];
    for (const id of targets) {
      const list = extCleanups.get(id);
      if (!list) continue;
      extCleanups.delete(id);
      for (const fn of list) {
        try { fn(); } catch { /* limpeza best effort */ }
      }
    }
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
    world.style.transform = `translate(${view.x}px, ${view.y + INSET_TOP}px) scale(${view.zoom})`;
    // Contorno e alca de selecao dividem por --cv-zoom para manter o tamanho na tela.
    world.style.setProperty("--cv-zoom", String(view.zoom));
    stage.classList.toggle("cv-grid-on", !!view.grid);
    // Os pontos da grade (um a cada SNAP_SIZE) sao desenhados no CSS; aqui so
    // passam a escala e a origem do mundo.
    stage.style.setProperty("--cv-cell", `${SNAP_SIZE * view.zoom}px`);
    stage.style.setProperty("--cv-ox", `${view.x}px`);
    stage.style.setProperty("--cv-oy", `${view.y + INSET_TOP}px`);
    // Abaixo de 60% os pontos viram ruido: fica um a cada 5.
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
    const sy = clientY - rect.top - INSET_TOP;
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
    const free = freeArea();
    zoomAt(rect.left + free.w / 2, rect.top + INSET_TOP + free.h / 2, factor);
  }

  // Parte do palco que barra, dock e inspetor deixam livre, a partir da origem
  // do mundo. Centrar e ajustar usam esta area, nao o palco inteiro.
  function freeArea() {
    const width = stage.clientWidth;
    const side = inspector.offsetWidth ? inspector.offsetWidth + 16 : 0;
    return {
      w: width - side >= 360 ? width - side : width,
      h: Math.max(160, stage.clientHeight - INSET_TOP - INSET_BOTTOM),
    };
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
    const pad = 32;
    const free = freeArea();
    const cw = Math.max(200, free.w);
    const ch = free.h;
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
        item.classList.add("is-renaming");
        item.append(input);
      } else {
        const open = h("button", {
          type: "button",
          class: "cv-rail-open",
          title: canvas.title || "Sem título",
          "aria-current": current ? "true" : null,
          onclick: () => {
            if (state.compact) toggleRail(false);
            openCanvas(canvas.id);
          },
        },
          h("span", { class: "cv-rail-name" }, canvas.title || "Sem título"),
          h("span", { class: "cv-rail-meta" },
            `${relAgo(canvas.updated_at)} · ${Number(canvas.element_count) || 0} ${(Number(canvas.element_count) || 0) === 1 ? "elemento" : "elementos"}`),
          canvas.preview ? h("span", { class: "cv-rail-preview" }, canvas.preview) : null);
        const more = h("button", {
          type: "button", class: "cv-btn cv-icon cv-rail-more", title: "Mais ações",
          "aria-label": `Ações de ${canvas.title || "canvas"}`,
          "aria-haspopup": "menu", "aria-expanded": "false",
          onclick: () => {
            if (more.getAttribute("aria-expanded") === "true") {
              closeMenu();
              return;
            }
            const rect = more.getBoundingClientRect();
            openCanvasMenu(canvas, rect.left, rect.bottom + 4);
          },
        }, icon("more", 16));
        item.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          openCanvasMenu(canvas, e.clientX, e.clientY);
        });
        item.append(open, more);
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
    // Sem nenhum canvas, ferramentas e inspetor nao tem o que fazer: saem de cena.
    shell.classList.toggle("cv-no-canvas", !state.current && !state.docLoading && !state.listLoading);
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
      fill(overlay, h("div", { class: "cv-empty" },
        h("span", { class: "cv-empty-art", "aria-hidden": "true" },
          h("i", { class: "cv-art-sheet" }), h("i", { class: "cv-art-board" }), h("i", { class: "cv-art-note" })),
        h("h2", null, "Nenhum canvas ainda"),
        h("p", null, "Um canvas é um espaço livre para notas, kanban, planilhas e desenhos. Fica salvo só nesta máquina."),
        h("button", { type: "button", class: "cv-btn cv-primary", onclick: () => createCanvas() }, "Novo canvas")));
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
      const quick = (type) => {
        const button = h("button", {
          type: "button", class: "cv-quick", onclick: () => addElement(type),
        }, icon(type, 30), h("span", null, typeLabel(type)));
        button.style.setProperty("--cv-mini", TYPE_META[type].color);
        return button;
      };
      fill(overlay, h("div", { class: "cv-empty" },
        h("h2", null, "Comece por qualquer lugar"),
        h("p", null, "Escolha um elemento ou desenhe direto no canvas."),
        h("div", { class: "cv-quick-row" }, ...["note", "text", "kanban", "sheet"].map(quick)),
        h("div", { class: "cv-empty-keys" },
          h("span", null, h("kbd", null, "P"), " caneta"),
          h("span", null, h("kbd", null, "Espaço"), " + arrastar move"),
          h("span", null, h("kbd", null, "Ctrl"), " + roda dá zoom"))));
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
    // Blocos de extensao podem ter recursos vivos (sockets, terminadores); a
    // limpeza roda antes de qualquer no do mundo ser descartado.
    runExtCleanups();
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
      "aria-label": `${elementLabel(element)}${element.title ? `: ${element.title}` : ""}${element.locked ? " (bloqueado)" : ""}`,
    });
    applyGeometry(node, element);
    applyColor(node, element);
    // Sem titulo, o cabecalho so aparece no hover ou na selecao.
    node.classList.toggle("cv-untitled", !element.title);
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
    const isExt = element.type === "ext";
    const def = isExt ? extDefinition(element.data && element.data.kind) : null;
    const glyph = isExt ? extIconName(def) : element.type;
    const title = h("span", {
      class: `cv-el-title${placeholder ? " is-placeholder" : ""}`,
    }, element.title || elementLabel(element));
    state.titleNodes.set(element.id, title);
    return h("div", { class: "cv-el-head" },
      h("span", { class: "cv-el-glyph", "aria-hidden": "true" }, icon(glyph, 16)),
      title,
      element.locked ? h("span", { class: "cv-el-lock", title: "Bloqueado" }, icon("lock", 14)) : null,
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
    if (element.type === "ext") return buildExt(element);
    if (isDrawn(element)) return buildDrawn(element);
    if (element.type === "note") return buildNote(element);
    if (element.type === "text") return buildText(element);
    if (element.type === "frame") return buildFrame(element);
    if (element.type === "kanban") return buildKanban(element);
    return buildSheet(element);
  }

  // API oferecida ao build/inspector de uma extensao. update() mexe apenas no
  // payload plano; rerender/history sao opt-in para nao reconstruir sem querer.
  function extApi(element) {
    return {
      element,
      canvasId: state.current && state.current.id,
      update(patch, opts = {}) {
        if (!element.data || typeof element.data !== "object") element.data = { kind: "", payload: {} };
        if (!patch || typeof patch !== "object" || Array.isArray(patch)) return;
        if (opts.history) pushHistory();
        const current = isPlainObject(element.data.payload) ? element.data.payload : {};
        element.data.payload = extPayload({ ...current, ...patch });
        scheduleSave();
        if (opts.rerender) renderDoc();
      },
      save() { scheduleSave(); },
      history() { pushHistory(); },
      toast(message) { toast(message); },
      select() { if (!state.selection.has(element.id)) selectOnly(element.id); },
      isSelected() { return state.selection.has(element.id); },
      remove() { removeElement(element); },
      onCleanup(fn) { registerExtCleanup(element, fn); },
    };
  }

  function buildExt(element) {
    const node = elementNode(element);
    node.classList.add("cv-el-ext");
    const kind = element.data && element.data.kind;
    if (typeof kind === "string" && EXT_KIND_RE.test(kind)) node.classList.add(`cv-ext-${kind}`);
    const def = extDefinition(kind);
    if (!def) {
      node.append(head(element),
        h("div", { class: "cv-ext-body" },
          h("p", { class: "cv-muted" }, "Extensão indisponível (ligue o módulo nas Extensões)")));
      return node;
    }
    node.append(head(element));
    const body = h("div", { class: "cv-ext-body" });
    try {
      const content = typeof def.build === "function" ? def.build(element, extApi(element)) : null;
      if (content) body.append(content);
    } catch {
      body.append(h("p", { class: "cv-muted" }, "Não foi possível carregar esta extensão."));
    }
    node.append(body);
    return node;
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
    node.append(head(element), text);
    return node;
  }

  function buildFrame(element) {
    const node = elementNode(element);
    const title = h("span", {
      class: `cv-el-title${element.title ? "" : " is-placeholder"}`,
    }, element.title || "Bloco");
    state.titleNodes.set(element.id, title);
    node.append(h("div", { class: "cv-frame-head" }, title,
      element.locked ? h("span", { class: "cv-el-lock", title: "Bloqueado" }, icon("lock", 14)) : null));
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
      }, icon("close", 14));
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
        }, icon("close", 14));
        cardNode.append(grip, text, removeCard);
        cardNode.addEventListener("pointerdown", (e) => onCardPointerDown(e, element, column, card, cardNode));
        cardsBox.append(cardNode);
      }
      const addCardBtn = h("button", {
        type: "button", class: "cv-kb-addcard", title: "Adicionar card",
        "aria-label": `Adicionar card na coluna ${column.title || ""}`,
        disabled: column.cards.length >= MAX_KANBAN_CARDS,
        onclick: (e) => { e.stopPropagation(); addCard(element, column); },
      }, icon("plus", 14), h("span", null, "Card"));
      colNode.append(colHead, cardsBox, addCardBtn);
      colsBox.append(colNode);
    }

    const addCol = h("button", {
      type: "button", class: "cv-kb-addcol", title: "Adicionar coluna",
      "aria-label": "Adicionar coluna",
      disabled: columns.length >= MAX_KANBAN_COLS,
      onclick: (e) => { e.stopPropagation(); addColumn(element); },
    }, icon("plus", 14), h("span", null, "Coluna"));
    colsBox.append(addCol);

    node.append(head(element), colsBox);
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
    const mkTool = (sign, title, onClick) => h("button", {
      type: "button", class: "cv-btn cv-mini", title, "aria-label": title,
      onclick: (e) => { e.stopPropagation(); onClick(); },
    }, icon(sign, 14));
    tools.append(
      h("span", { class: "cv-sh-group" },
        h("span", { class: "cv-sh-glabel" }, "Linha"),
        mkTool("plus", "Adicionar linha", () => addSheetRow(element, 1)),
        mkTool("minus", "Remover linha", () => addSheetRow(element, -1))),
      h("span", { class: "cv-sh-group" },
        h("span", { class: "cv-sh-glabel" }, "Coluna"),
        mkTool("plus", "Adicionar coluna", () => addSheetCol(element, 1)),
        mkTool("minus", "Remover coluna", () => addSheetCol(element, -1))));
    tools.addEventListener("pointerdown", (e) => onInnerPointerDown(e, element));
    wrap.addEventListener("pointerdown", (e) => onInnerPointerDown(e, element));

    node.append(head(element, `${cols} × ${rows}`), wrap, tools);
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
      title.textContent = element.title || elementLabel(element);
      title.classList.toggle("is-placeholder", !element.title);
    }
    node.classList.toggle("cv-untitled", !element.title);
    node.setAttribute("aria-label", `${elementLabel(element)}${element.title ? `: ${element.title}` : ""}${element.locked ? " (bloqueado)" : ""}`);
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
    return h("label", { class: "cv-field cv-num-field" }, h("span", null, label), input);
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

  function removeElements(items) {
    if (!items || !items.length || !state.doc) return;
    pushHistory();
    const ids = new Set(items.map((element) => element.id));
    for (const element of items) {
      if (element.type !== "ext") continue;
      const def = extDefinition(element.data && element.data.kind);
      if (!def || typeof def.onRemove !== "function") continue;
      try { def.onRemove(element); } catch { /* a extensao nao pode impedir a remocao */ }
    }
    runExtCleanups(ids);
    state.doc.elements = state.doc.elements.filter((element) => !ids.has(element.id));
    state.selection = new Set([...state.selection].filter((id) => !ids.has(id)));
    if (state.primary && ids.has(state.primary)) {
      state.primary = state.selection.size ? [...state.selection][0] : null;
    }
    renderDoc();
    scheduleSave();
  }

  function removeElement(element) {
    if (!element || !state.doc) return;
    if (!state.doc.elements.some((item) => item.id === element.id)) return;
    removeElements([element]);
  }

  function deleteSelection() {
    removeElements(selectedElements());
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
    // Duplicar/colar um bloco de extensao nunca compartilha a sessao viva.
    if (element.type === "ext" && isPlainObject(data.payload)
      && Object.prototype.hasOwnProperty.call(data.payload, "session")) {
      data.payload.session = null;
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
    if (state.inspectorOpen && state.compact) state.railOpen = false;
    renderInspector();
  }

  // --- pecas do inspetor ---------------------------------------------------

  function inspGroup(label, ...rows) {
    return h("section", { class: "cv-insp-section" },
      label ? h("h3", { class: "cv-insp-label" }, label) : null,
      h("div", { class: "cv-group" }, ...rows));
  }

  function valueRow(label, value) {
    return h("div", { class: "cv-insp-line" }, h("span", null, label), h("strong", null, String(value)));
  }

  function switchRow(label, key, on, onToggle) {
    return h("button", {
      type: "button", class: "cv-switch-row", role: "switch", "aria-checked": on ? "true" : "false",
      "data-focus": key, onclick: () => onToggle(!on),
    }, h("span", null, label), h("i", { class: "cv-switch", "aria-hidden": "true" }));
  }

  function actionRow(glyph, label, keys, onclick, danger = false) {
    return h("button", {
      type: "button", class: `cv-action${danger ? " danger" : ""}`, "data-focus": `act:${glyph}`, onclick,
    }, icon(glyph, 17), h("span", null, label), keys ? h("kbd", { "aria-hidden": "true" }, keys) : null);
  }

  // Grupo que abre e fecha; fica lembrado enquanto a pagina estiver aberta.
  function disclosure(key, label, detail, build) {
    const open = state.openGroups.has(key);
    return h("section", { class: "cv-insp-section" },
      h("div", { class: "cv-group" },
        h("button", {
          type: "button", class: "cv-disclosure", "aria-expanded": open ? "true" : "false",
          "data-focus": `open:${key}`,
          onclick: () => {
            if (open) state.openGroups.delete(key);
            else state.openGroups.add(key);
            renderInspector();
          },
        }, h("span", null, label), detail ? h("strong", null, detail) : null, icon("chevron", 14)),
        ...(open ? build() : [])));
  }

  // Escolha exclusiva (segmentos e cores): radiogroup com setas e um so ponto de Tab.
  function choiceGroup(className, label, key, items, current, onPick) {
    const index = items.findIndex((item) => item.id === current);
    const group = h("div", { class: className, role: "radiogroup", "aria-label": label },
      ...items.map((item, i) => {
        const button = h("button", {
          type: "button",
          class: item.class,
          role: "radio",
          title: item.name,
          "aria-label": item.name,
          "aria-checked": i === index ? "true" : "false",
          tabindex: i === Math.max(0, index) ? "0" : "-1",
          "data-focus": `${key}:${item.id}`,
          onclick: () => onPick(item.id),
        }, item.content);
        if (item.swatch) button.style.setProperty("--cv-swatch", item.swatch);
        return button;
      }));
    group.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      e.stopPropagation(); // senao as setas tambem moveriam a selecao
      const from = [...group.children].indexOf(document.activeElement);
      const next = items[(from + step + items.length) % items.length];
      onPick(next.id);
      focusInspector(`${key}:${next.id}`);
    });
    return group;
  }

  function segmented(label, key, options, current, onPick) {
    return h("div", { class: "cv-control" },
      h("span", { class: "cv-control-label" }, label),
      choiceGroup("cv-seg-pick", label, key, options.map(([id, name, glyph]) => ({
        id, name, class: "cv-seg-opt", content: glyph ? icon(glyph, 20) : name,
      })), current, onPick));
  }

  function swatchPicker(colors, current, onPick) {
    return choiceGroup("cv-swatches", "Cor", "color", colors.map((color) => ({
      id: color.hex, name: color.name, class: "cv-swatch", swatch: inkColor(color.hex),
    })), String(current).toLowerCase(), onPick);
  }

  function focusInspector(key) {
    const target = [...inspector.querySelectorAll("[data-focus]")].find((node) => node.dataset.focus === key);
    if (target) target.focus({ preventScroll: true });
  }

  function renderInspector() {
    inspector.hidden = !state.inspectorOpen;
    syncPanels();
    if (!state.inspectorOpen) {
      fill(inspectorHead);
      fill(inspectorBody);
      return;
    }
    // Quem navega por teclado nao perde o foco quando o painel e redesenhado.
    const active = document.activeElement;
    const focusKey = inspector.contains(active) && active.matches(":focus-visible") ? active.dataset.focus : null;
    const [glyph, title, keys, parts] = inspectorContent();
    fill(inspectorHead,
      glyph ? icon(glyph, 18) : null,
      h("h2", null, title),
      keys ? h("kbd", null, keys) : null,
      h("span", { class: "cv-spacer" }),
      h("button", {
        type: "button", class: "cv-btn cv-icon cv-insp-close", title: "Fechar inspetor",
        "aria-label": "Fechar inspetor", onclick: () => toggleInspector(),
      }, icon("close", 16)));
    fill(inspectorBody, ...parts);
    if (focusKey) focusInspector(focusKey);
  }

  // [icone, titulo, atalho, secoes] conforme a selecao e a ferramenta.
  function inspectorContent() {
    if (!state.doc || !state.current) {
      return [null, "Canvas", "", [h("p", { class: "cv-empty-insp" }, "Abra ou crie um canvas para começar.")]];
    }
    const items = selectedElements();
    if (!items.length) {
      if (!isDrawTool(state.tool)) return [null, "Canvas", "", canvasSettings()];
      const [id, label, key, glyph] = TOOLS.find(([tid]) => tid === state.tool);
      return [glyph, label, `${toolDigit(id)} ou ${key}`, [...stylePanel([]), ...canvasSettings()]];
    }
    if (items.length > 1) {
      return [null, `${items.length} elementos`, "", [
        ...(items.every(isDrawn) ? stylePanel(items) : []),
        multiSummary(items),
        arrangeGroup(),
      ]];
    }
    const primary = primaryElement();
    const shape = primary.type === "shape";
    const isExt = primary.type === "ext";
    const extDef = isExt ? extDefinition(primary.data && primary.data.kind) : null;
    return [
      isExt ? extIconName(extDef) : shape ? primary.data.kind : primary.type,
      isExt ? elementLabel(primary) : shape ? SHAPE_LABELS[primary.data.kind] || typeLabel(primary.type) : typeLabel(primary.type),
      "",
      isDrawn(primary) ? drawnSettings(primary) : elementSettings(primary),
    ];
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
    return inspGroup("Seleção",
      ...TYPE_ORDER.filter((type) => counts[type]).map((type) => valueRow(typeLabel(type), counts[type])),
      valueRow("Área", `${Math.round(box.maxX - box.minX)} × ${Math.round(box.maxY - box.minY)}`),
      valueRow("Origem", `${Math.round(box.minX)}, ${Math.round(box.minY)}`),
      locked ? valueRow("Bloqueados", locked) : null);
  }

  // Estilo de desenho: sem alvos edita o estilo da ferramenta; com alvos aplica
  // nos tracos/formas selecionados (um passo de historico por mudanca).
  function applyStyle(targets, key, value, history = true) {
    state.style = { ...state.style, [key]: value };
    saveStyle(state.style);
    syncToolInk();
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

  // O risco sob o icone da caneta mostra a cor com que ela vai desenhar.
  function syncToolInk() {
    shell.style.setProperty("--cv-tool-ink", inkColor(state.style.color));
  }

  function stylePanel(targets) {
    const ref = targets.length ? (targets.find((item) => item.id === state.primary) || targets[targets.length - 1]) : null;
    const current = ref
      ? { color: ref.color, size: ref.data.size, dash: ref.data.dash, opacity: ref.data.opacity, fill: ref.data.fill || state.style.fill }
      : state.style;
    const showFill = targets.length ? targets.some(isClosedShape) : ["rect", "ellipse", "diamond"].includes(state.tool);

    const pick = (key) => (id) => { applyStyle(targets, key, id); renderInspector(); };

    const opacityValue = h("strong", null, `${Math.round(current.opacity * 100)}%`);
    const opacity = h("input", {
      type: "range", class: "cv-range", min: "10", max: "100", step: "5",
      value: String(Math.round(current.opacity * 100)),
      "aria-label": "Opacidade",
    });
    const paintTrack = () => opacity.style.setProperty("--cv-fill", `${((Number(opacity.value) - 10) / 90) * 100}%`);
    paintTrack();
    let started = false;
    opacity.addEventListener("input", () => {
      paintTrack();
      const value = round2(clamp(Number(opacity.value) / 100, 0.1, 1));
      opacityValue.textContent = `${Math.round(value * 100)}%`;
      applyStyle(targets, "opacity", value, !started);
      started = true;
    });
    opacity.addEventListener("change", () => { started = false; });

    return [
      inspGroup("Estilo",
        swatchPicker([INK_SWATCH, ...COLORS], current.color, pick("color")),
        segmented("Espessura", "size", SIZE_OPTIONS, current.size, pick("size")),
        segmented("Traço", "dash", DASH_OPTIONS, current.dash, pick("dash")),
        showFill ? segmented("Fundo", "fill", FILL_OPTIONS, current.fill, pick("fill")) : null,
        h("label", { class: "cv-control cv-range-row" },
          h("span", { class: "cv-control-label" }, "Opacidade"), opacity, opacityValue)),
    ];
  }

  function arrangeGroup(...first) {
    return inspGroup("Organizar",
      ...first,
      actionRow("front", "Trazer para frente", "", () => commitOrder(true)),
      actionRow("back", "Enviar para trás", "", () => commitOrder(false)),
      actionRow("copy", "Duplicar", "Ctrl+D", () => duplicateSelection()),
      actionRow("trash", "Excluir", "Delete", () => deleteSelection(), true));
  }

  function lockAndActions(element) {
    return arrangeGroup(switchRow("Bloqueado", "lock", element.locked, (on) => commitLock(element, on)));
  }

  function geometryGroup(element, limits) {
    const size = (field) => ({ ...limits[field], onCommit: (n) => Math.round(setGeometry(element, field, n)) });
    return inspGroup("Posição e tamanho",
      h("div", { class: "cv-row2" },
        numericField("X", element.x, { onCommit: (n) => setGeometry(element, "x", n) }),
        numericField("Y", element.y, { onCommit: (n) => setGeometry(element, "y", n) })),
      h("div", { class: "cv-row2" },
        numericField("Largura", Math.round(element.w), size("w")),
        numericField("Altura", Math.round(element.h), size("h"))),
      element.type === "draw" ? valueRow("Pontos", element.data.points.length) : null);
  }

  function drawnSettings(element) {
    const limit = { min: 1, max: DRAWN_MAX };
    return [...stylePanel([element]), geometryGroup(element, { w: limit, h: limit }), lockAndActions(element)];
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

    const total = doc.elements.length;
    return [
      inspGroup(isDrawTool(state.tool) ? "Canvas" : null,
        h("label", { class: "cv-field" }, h("span", null, "Título"), titleInput),
        switchRow("Mostrar grade", "grid", view.grid, (on) => setViewFlag("grid", on)),
        switchRow("Alinhar à grade", "snap", view.snap, (on) => setViewFlag("snap", on))),
      disclosure("stats", "Elementos", String(total), () => (total
        ? TYPE_ORDER.filter((type) => counts[type]).map((type) => valueRow(typeLabel(type), counts[type]))
        : [h("p", { class: "cv-empty-insp" }, "Nada no canvas ainda.")])),
      disclosure("keys", "Atalhos de teclado", "", () => [h("div", { class: "cv-keys-groups" },
        ...SHORTCUT_GROUPS.map((group) => h("section", { class: "cv-keys-group" },
          h("h3", { class: "cv-keys-title" }, group.title),
          h("dl", { class: "cv-keys" },
            ...group.items.map(([key, label]) => h("div", null, h("dt", null, h("kbd", null, key)), h("dd", null, label)))))))]),
    ];
  }

  function extInspectorNodes(element) {
    const def = extDefinition(element.data && element.data.kind);
    if (!def || typeof def.inspector !== "function") return [];
    try {
      const nodes = def.inspector(element, extApi(element));
      return Array.isArray(nodes) ? nodes.filter(Boolean) : [];
    } catch {
      return [];
    }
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

    return [
      inspGroup(null,
        h("label", { class: "cv-field" }, h("span", null, "Título"), titleInput),
        swatchPicker(COLORS, element.color, (hex) => commitColor(element, hex)),
        element.type === "text" ? segmented("Estilo", "text", TEXT_SIZES, element.data.size || "body", (size) => {
          if (size === element.data.size) return;
          pushHistory();
          element.data.size = size;
          renderDoc();
          scheduleSave();
        }) : null),
      geometryGroup(element, { w: { min: MIN_W, max: MAX_W }, h: { min: MIN_H, max: MAX_H } }),
      lockAndActions(element),
      ...(element.type === "ext" ? extInspectorNodes(element) : []),
    ];
  }

  function updateChrome() {
    const hasDoc = !!state.doc;
    const atLimit = hasDoc && state.doc.elements.length >= MAX_ELEMENTS;
    syncExtButtons();
    for (const button of addBtns.values()) button.disabled = !hasDoc || atLimit;
    for (const button of extAddBtns.values()) button.disabled = !hasDoc || atLimit;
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
    let meta = TYPE_META[type];
    let extDef = null;
    if (type === "ext") {
      extDef = extDefinition(options.kind);
      if (!extDef) {
        toast("Extensão indisponível.");
        return null;
      }
      const rawW = Number(extDef.w);
      const rawH = Number(extDef.h);
      meta = {
        ...TYPE_META.ext,
        label: extLabel(extDef),
        color: extColor(extDef),
        w: clampInt(Number.isFinite(rawW) ? rawW : TYPE_META.ext.w, MIN_W, MAX_W),
        h: clampInt(Number.isFinite(rawH) ? rawH : TYPE_META.ext.h, MIN_H, MAX_H),
      };
    }
    if (!meta || isDrawn({ type })) return null;
    pushHistory();
    const view = state.doc.view;
    const free = freeArea();
    const centerX = options.at ? options.at.x : (free.w / 2 - view.x) / view.zoom;
    const centerY = options.at ? options.at.y : (free.h / 2 - view.y) / view.zoom;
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
      title: type === "kanban" ? "Kanban" : type === "sheet" ? "Planilha" : type === "frame" ? "Bloco"
        : type === "ext" ? meta.label.slice(0, MAX_ELEMENT_TITLE) : "",
      locked: false,
      data: type === "ext"
        ? { kind: options.kind, payload: extDefaults(extDef) }
        : (options.data || defaultData(type)),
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
    // Com as formas recolhidas num botao, ele mostra a forma em uso.
    const shape = SHAPE_KINDS.includes(tool);
    shapesGroup.trigger.classList.toggle("is-on", shape);
    shapesGroup.trigger.setAttribute("aria-label", shape ? `Formas: ${SHAPE_LABELS[tool]}` : "Formas");
    shapesGroup.trigger.querySelector("svg").replaceWith(icon(shape ? tool : "shape"));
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
    return { x: (clientX - rect.left - view.x) / view.zoom, y: (clientY - rect.top - INSET_TOP - view.y) / view.zoom };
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
    closePops();
    if (state.compact && state.railOpen) toggleRail(false);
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
    if (e.button === 2) {
      state.rightPanMoved = false;
      state.rightPanAt = 0;
    }
    state.gesture = {
      mode: "pan",
      button: e.button,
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
    if (e.button === 1 || e.button === 2) {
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
    if (state.space || e.button === 1 || e.button === 2) {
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

  // O palco nunca mostra o menu nativo. No vazio, o botao direito abre o menu
  // de insercao; sobre um elemento, so bloqueia o menu do navegador.
  function onStageContextMenu(e) {
    e.preventDefault();
    if (!e.target || !e.target.closest) return;
    const blockedTarget = !!e.target.closest(
      ".cv-el, .cv-menu, .cv-dock, .cv-toolbar, .cv-inspector, .cv-rail");
    const gesture = state.gesture;
    // O Chrome no Linux dispara contextmenu no mousedown. Se o pan de botao
    // direito esta comecando, guarda o ponto e decide no pointerup: arrastou =
    // nao abre; clique parado = abre o menu.
    if (gesture && gesture.mode === "pan" && gesture.button === 2) {
      if (!gesture.moved && !blockedTarget) state.insertAt = { x: e.clientX, y: e.clientY };
      return;
    }
    if (state.insertOpenedAt && Date.now() - state.insertOpenedAt < 500) {
      state.insertOpenedAt = 0;
      return;
    }
    const dragStored = state.rightPanMoved && Date.now() - state.rightPanAt < 1000;
    state.rightPanMoved = false;
    state.rightPanAt = 0;
    if (dragStored) return;
    if (!state.doc) return;
    if (!overlay.hidden && !overlay.classList.contains("cv-hint")) return;
    if (blockedTarget) return;
    openInsertMenu(e.clientX, e.clientY);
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
      const button = g.button;
      const insertAt = state.insertAt;
      state.insertAt = null;
      gestureCleanup();
      if (button === 2) {
        state.rightPanMoved = moved;
        state.rightPanAt = Date.now();
        if (!moved) {
          const at = insertAt || { x: e.clientX, y: e.clientY };
          const target = document.elementFromPoint
            ? document.elementFromPoint(at.x, at.y)
            : null;
          const blocked = !!(target && target.closest
            && target.closest(".cv-el, .cv-menu, .cv-dock, .cv-toolbar, .cv-inspector, .cv-rail"));
          if (!blocked && state.doc && (overlay.hidden || overlay.classList.contains("cv-hint"))) {
            state.insertOpenedAt = Date.now();
            openInsertMenu(at.x, at.y);
          }
        }
      }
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
    if (key === "Escape" && menu) {
      e.preventDefault();
      closeMenu();
      stage.focus({ preventScroll: true });
      return;
    }
    if (key === "Escape" && closePops()) return;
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
    state.insertAt = null;
    const moved = gesture.moved;
    const mode = gesture.mode;
    if (mode === "pan" && gesture.button === 2) {
      state.rightPanMoved = moved;
      state.rightPanAt = Date.now();
    }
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
  stage.addEventListener("contextmenu", onStageContextMenu, { signal });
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
  // Barra e dock flutuam sobre o palco: a roda em cima deles move o canvas.
  toolbar.addEventListener("wheel", onWheel, { passive: false, signal });
  dock.addEventListener("wheel", onWheel, { passive: false, signal });
  window.addEventListener("pointerdown", (e) => {
    if (menu && !menu.node.contains(e.target) && !e.target.closest('.cv-rail-more[aria-expanded="true"]')) closeMenu();
  }, { capture: true, signal });
  const resizeWatch = new ResizeObserver(onShellResize);
  resizeWatch.observe(shell);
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
  // Ao sair do canvas, blocos de extensao precisam soltar recursos (sessoes,
  // sockets, listeners) mesmo que o DOM seja trocado pelo roteador.
  window.addEventListener("easywork:route", (event) => {
    const path = event && event.detail ? event.detail.path : "";
    if (path !== "/canvas") runExtCleanups();
  }, { signal });

  railTimer = setInterval(() => {
    if (state.disposed) return;
    if (state.renamingId) return;
    if (!state.listLoading && !state.listError) renderRailList();
  }, 60000);

  dispose = () => {
    if (state.disposed) return;
    flushKeepalive();
    state.disposed = true;
    runExtCleanups();
    if (state.saveTimer) clearTimeout(state.saveTimer);
    if (toastTimer) clearTimeout(toastTimer);
    if (railTimer) clearInterval(railTimer);
    gestureCleanup();
    resizeWatch.disconnect();
    ac.abort();
  };

  syncToolInk();
  onShellResize();
  renderRail();
  renderStageOverlay();
  renderInspector();
  updateChrome();
  renderStatus();
  await boot();
}
