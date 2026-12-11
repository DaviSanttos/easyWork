// Helpers ANSI compartilhados pela pagina DO Apps e pelos widgets do canvas.
//
// Os logs da DigitalOcean chegam com sequencias SGR (cores 16/256/truecolor).
// Convertemos cada trecho para um span estilizado; o texto nunca passa por
// innerHTML. O mesmo parser alimenta o drawer de logs e o widget "DO Apps ·
// Logs", entao as cores ficam identicas nos dois lugares.

const ANSI16 = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510",
  "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543",
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

const ANSI_ESCAPE_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

function ansi256(n) {
  const index = Number(n);
  if (!Number.isFinite(index) || index < 0) return null;
  if (index < 16) return ANSI16[index];
  if (index < 232) {
    const i = index - 16;
    const steps = [0, 95, 135, 175, 215, 255];
    return `rgb(${steps[Math.floor(i / 36)]},${steps[Math.floor((i % 36) / 6)]},${steps[i % 6]})`;
  }
  if (index < 256) {
    const v = 8 + (index - 232) * 10;
    return `rgb(${v},${v},${v})`;
  }
  return null;
}

function ansiState() {
  return { fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, strike: false, inverse: false };
}

function applySgr(state, raw) {
  const parts = String(raw || "").split(";");
  for (let i = 0; i < parts.length; i += 1) {
    const n = parts[i] === "" ? 0 : Number(parts[i]);
    if (!Number.isFinite(n)) continue;
    if (n === 0) Object.assign(state, ansiState());
    else if (n === 1) state.bold = true;
    else if (n === 2) state.dim = true;
    else if (n === 3) state.italic = true;
    else if (n === 4) state.underline = true;
    else if (n === 7) state.inverse = true;
    else if (n === 9) state.strike = true;
    else if (n === 22) { state.bold = false; state.dim = false; }
    else if (n === 23) state.italic = false;
    else if (n === 24) state.underline = false;
    else if (n === 27) state.inverse = false;
    else if (n === 29) state.strike = false;
    else if (n >= 30 && n <= 37) state.fg = ANSI16[n - 30];
    else if (n === 39) state.fg = null;
    else if (n >= 40 && n <= 47) state.bg = ANSI16[n - 40];
    else if (n === 49) state.bg = null;
    else if (n >= 90 && n <= 97) state.fg = ANSI16[8 + (n - 90)];
    else if (n >= 100 && n <= 107) state.bg = ANSI16[8 + (n - 100)];
    else if (n === 38 || n === 48) {
      const target = n === 38 ? "fg" : "bg";
      const mode = Number(parts[i + 1]);
      if (mode === 5) {
        state[target] = ansi256(Number(parts[i + 2]));
        i += 2;
      } else if (mode === 2) {
        const r = Number(parts[i + 2]);
        const g = Number(parts[i + 3]);
        const b = Number(parts[i + 4]);
        state[target] = [r, g, b].every(Number.isFinite) ? `rgb(${r},${g},${b})` : null;
        i += 4;
      }
    }
  }
}

/** Divide o texto em linhas; cada linha e uma lista de trechos {text, style}. */
export function parseAnsiLines(text) {
  const lines = [];
  let runs = [];
  let buf = "";
  const state = ansiState();
  const flush = () => {
    if (!buf) return;
    runs.push({ text: buf, style: { ...state } });
    buf = "";
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\x1b") {
      const rest = text.slice(i);
      const sgr = /^\x1b\[([0-9;]*)m/.exec(rest);
      if (sgr) {
        flush();
        applySgr(state, sgr[1]);
        i += sgr[0].length - 1;
        continue;
      }
      const csi = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(rest);
      if (csi) { i += csi[0].length - 1; continue; }
      const osc = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest);
      if (osc) { i += osc[0].length - 1; continue; }
      continue;
    }
    if (ch === "\n") { flush(); lines.push(runs); runs = []; continue; }
    if (ch === "\r") continue;
    if (ch.charCodeAt(0) < 32 && ch !== "\t") continue;
    buf += ch;
  }
  flush();
  lines.push(runs);
  return lines;
}

/** Texto puro (sem escapes), com quebras normalizadas. */
export function stripAnsi(text) {
  return String(text || "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/g, "\n");
}

/** Span com a cor/estilo de um trecho retornado por parseAnsiLines. */
export function ansiRunNode(run) {
  const span = document.createElement("span");
  span.textContent = run.text || "";
  const style = run.style || {};
  if (style.bold) span.style.fontWeight = "600";
  if (style.dim) span.style.opacity = "0.72";
  if (style.italic) span.style.fontStyle = "italic";
  const deco = [style.underline ? "underline" : "", style.strike ? "line-through" : ""].filter(Boolean).join(" ");
  if (deco) span.style.textDecoration = deco;
  let fg = style.fg;
  let bg = style.bg;
  if (style.inverse) {
    const swap = fg;
    fg = bg || "#07090d";
    bg = swap || "#c9d1e3";
  }
  if (fg) span.style.color = fg;
  if (bg) span.style.backgroundColor = bg;
  return span;
}
