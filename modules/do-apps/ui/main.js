import { ago, fill, h, pill } from "/web/ui.js";

const CSS = "/modules/do-apps/ui/main.css";
const PHASE = {
  ACTIVE: ["ok", "ativo"],
  BUILDING: ["accent", "build"],
  DEPLOYING: ["accent", "deploy"],
  PENDING_BUILD: ["warn", "fila build"],
  PENDING_DEPLOY: ["warn", "fila deploy"],
  INITIALIZING: ["warn", "iniciando"],
  ERROR: ["bad", "erro"],
  FAILED: ["bad", "falhou"],
  CANCELED: ["", "cancelado"],
  SUPERSEDED: ["", "substituido"],
};


// --- ANSI ----------------------------------------------------------------
// Mantem as cores originais dos logs (SGR 16/256/truecolor) convertendo para
// spans; o texto nunca passa por innerHTML.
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

function parseAnsiLines(text) {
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

function stripAnsi(text) {
  return String(text || "")
    .replace(ANSI_ESCAPE_RE, "")
    .replace(/\r\n?/g, "\n");
}

function ansiRunNode(run) {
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

function ensureCss() {
  if (document.querySelector('link[data-ew-css="do-apps"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS;
  link.dataset.ewCss = "do-apps";
  document.head.append(link);
}

function phasePill(phase) {
  const p = PHASE[phase] || ["", phase || "?"];
  return pill(p[1], p[0]);
}

function progressLine(dep) {
  if (!dep) return "—";
  const parts = [];
  if (dep.progress_done != null && dep.progress_total != null) {
    parts.push(`${dep.progress_done}/${dep.progress_total} passos`);
  }
  if (dep.step) parts.push(dep.step);
  return parts.join(" · ") || dep.cause || "—";
}

function matchesFilter(app, q) {
  if (!q) return true;
  const hay = `${app.name} ${app.region} ${app.phase} ${app.live_url || ""}`.toLowerCase();
  return hay.includes(q);
}

function wireFavDrag(grid, saveFavorites) {
  let dragEl = null;

  grid.addEventListener("dragstart", (e) => {
    const card = e.target.closest?.(".do-fav-card");
    if (!card || e.target.closest?.(".star, .do-logs-link, .do-app-name")) {
      e.preventDefault();
      return;
    }
    dragEl = card;
    card.classList.add("dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.id || "");
    }
  });

  grid.addEventListener("dragover", (e) => {
    if (!dragEl) return;
    e.preventDefault();
    const target = e.target.closest?.(".do-fav-card");
    if (!target || target === dragEl) return;
    const rect = target.getBoundingClientRect();
    const before = e.clientX < rect.left + rect.width / 2;
    grid.insertBefore(dragEl, before ? target : target.nextSibling);
  });

  const cleanup = () => {
    if (dragEl) dragEl.classList.remove("dragging");
    dragEl = null;
  };

  grid.addEventListener("drop", async (e) => {
    e.preventDefault();
    if (!dragEl) return;
    dragEl.classList.remove("dragging");
    dragEl = null;
    const ids = [...grid.querySelectorAll(".do-fav-card")].map((c) => c.dataset.id);
    try { await saveFavorites(ids); }
    catch (err) { alert(err.message); }
  });

  grid.addEventListener("dragend", cleanup);
}

// --- drawer de logs (Build / Deploy / Run) ---------------------------------

const LOG_WIDTH_KEY = "easywork.doLogs.width";
const LOG_MIN_WIDTH = 380;
const LOG_MAX_VW = 0.92;
const LOG_DEFAULT_MAX = 760;
const LOG_DEFAULT_VW = 0.54;
const LOG_WIDTH_STEP = 24;
const LOG_NARROW_QUERY = "(max-width: 700px)";
const LOG_POLL_MS = 2500;
const LOG_HIGHLIGHT_MAX = 5000;
const LOG_TYPES = [["BUILD", "Build"], ["DEPLOY", "Deploy"], ["RUN", "Run"]];
const LOG_RUNNING = new Set(["BUILDING", "DEPLOYING", "INITIALIZING"]);
const LOG_ERROR_RE = /(error|failed|exception|traceback)/i;

let logsApi = null;
let logsState = null;

function logViewportWidth() {
  return window.innerWidth || document.documentElement.clientWidth || 0;
}

function logNarrow() {
  try {
    if (typeof window.matchMedia === "function") return window.matchMedia(LOG_NARROW_QUERY).matches;
  } catch { /* matchMedia indisponivel */ }
  return logViewportWidth() <= 700;
}

function logWidthCeiling() {
  return Math.max(LOG_MIN_WIDTH, Math.floor(logViewportWidth() * LOG_MAX_VW));
}

function logDefaultWidth() {
  return Math.min(LOG_DEFAULT_MAX, Math.round(logViewportWidth() * LOG_DEFAULT_VW));
}

function logClampWidth(px) {
  const n = Number(px);
  const base = Number.isFinite(n) && n > 0 ? n : logDefaultWidth();
  return Math.round(Math.min(Math.max(base, LOG_MIN_WIDTH), logWidthCeiling()));
}

function readLogWidth() {
  try {
    const raw = window.localStorage.getItem(LOG_WIDTH_KEY);
    if (raw == null) return null;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function writeLogWidth(px) {
  try { window.localStorage.setItem(LOG_WIDTH_KEY, String(Math.round(px))); } catch { /* sem storage */ }
}

function applyLogWidth(state) {
  const drawer = state?.drawer;
  if (!drawer) return;
  const width = logClampWidth(state.preferred);
  state.width = width;
  if (state.handle) {
    state.handle.setAttribute("aria-valuenow", String(width));
    state.handle.setAttribute("aria-valuemax", String(logWidthCeiling()));
  }
  if (logNarrow()) {
    drawer.style.removeProperty("width");
    return;
  }
  drawer.style.width = `${width}px`;
}

function bindLogResize(state) {
  const drawer = state.drawer;
  const handle = state.handle;
  let drag = null;

  const finish = (pointerId) => {
    if (!drag || (pointerId != null && drag.pointerId !== pointerId)) return;
    drag = null;
    document.body.classList.remove("do-log-resizing");
    drawer.classList.remove("do-log-resizing");
    state.preferred = state.width;
    writeLogWidth(state.width);
  };

  const onPointerDown = (event) => {
    if (drag || logNarrow()) return;
    if (event.button != null && event.button !== 0) return;
    event.preventDefault();
    try { handle.focus(); } catch { /* foco indisponivel */ }
    drag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: drawer.getBoundingClientRect().width,
    };
    try { handle.setPointerCapture(event.pointerId); } catch { /* sem captura */ }
    document.body.classList.add("do-log-resizing");
    drawer.classList.add("do-log-resizing");
  };

  const onPointerMove = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    event.preventDefault();
    // Arrastar para a esquerda aumenta a largura do drawer.
    state.preferred = drag.startWidth + (drag.startX - event.clientX);
    applyLogWidth(state);
  };

  const onPointerUp = (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    try { handle.releasePointerCapture(event.pointerId); } catch { /* ja liberado */ }
    finish(event.pointerId);
  };

  const onPointerCancel = (event) => finish(event.pointerId);

  const onKeyDown = (event) => {
    if (logNarrow()) return;
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    event.stopPropagation();
    const delta = event.key === "ArrowLeft" ? LOG_WIDTH_STEP : -LOG_WIDTH_STEP;
    state.preferred = logClampWidth(state.width + delta);
    applyLogWidth(state);
    writeLogWidth(state.width);
  };

  const onWindowResize = () => applyLogWidth(state);

  handle.addEventListener("pointerdown", onPointerDown);
  handle.addEventListener("pointermove", onPointerMove);
  handle.addEventListener("pointerup", onPointerUp);
  handle.addEventListener("pointercancel", onPointerCancel);
  handle.addEventListener("keydown", onKeyDown);
  window.addEventListener("resize", onWindowResize);

  return () => {
    finish(null);
    document.body.classList.remove("do-log-resizing");
    drawer.classList.remove("do-log-resizing");
    handle.removeEventListener("pointerdown", onPointerDown);
    handle.removeEventListener("pointermove", onPointerMove);
    handle.removeEventListener("pointerup", onPointerUp);
    handle.removeEventListener("pointercancel", onPointerCancel);
    handle.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("resize", onWindowResize);
  };
}

function logClock(date) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function logShortDate(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getDate())}/${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function logPhaseText(phase) {
  const p = PHASE[phase];
  return p ? p[1] : (phase || "?");
}

function logDepLabel(dep) {
  const commit = dep?.commit_sha ? String(dep.commit_sha).slice(0, 7) : "";
  const when = dep?.created_at ? logShortDate(dep.created_at) : "";
  const parts = [logPhaseText(dep?.phase), commit, when].filter(Boolean);
  return parts.length ? parts.join(" · ") : String(dep?.id || "deployment");
}

function logNormalizeDeps(app, items) {
  const out = [];
  const seen = new Set();
  for (const dep of Array.isArray(items) ? items : []) {
    if (!dep || !dep.id || seen.has(dep.id)) continue;
    out.push(dep);
    seen.add(dep.id);
  }
  const current = app.current || app.active;
  if (current?.id && !seen.has(current.id)) out.unshift(current);
  return out;
}

function fallbackCopy(text) {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-1000px";
    ta.style.opacity = "0";
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function logSkeleton() {
  return h("div", { class: "do-log-skel", "aria-hidden": "true" },
    h("span", { class: "w80" }), h("span", { class: "w60" }), h("span", { class: "w70" }),
    h("span", { class: "w40" }), h("span", { class: "w90" }), h("span", { class: "w50" }));
}

function closeLogs(restoreFocus = true) {
  const state = logsState;
  if (!state) return;
  logsState = null;
  if (state.pollTimer) clearTimeout(state.pollTimer);
  if (state.copyTimer) clearTimeout(state.copyTimer);
  if (state.cleanup) {
    try { state.cleanup(); } catch { /* ja removido */ }
  }
  state.back.remove();
  state.drawer.remove();
  document.body.classList.remove("do-log-resizing");
  if (restoreFocus && state.lastFocus && state.lastFocus.isConnected) {
    try { state.lastFocus.focus(); } catch { /* elemento sumiu */ }
  }
}

function openLogs(app) {
  const api = logsApi;
  if (!api || !app || !app.id) return;
  closeLogs(false);

  const current = app.current || app.active || null;
  const savedWidth = readLogWidth();
  const phaseWrap = h("span", { class: "do-log-phase" }, phasePill(app.phase));
  const closeBtn = h("button", {
    type: "button",
    class: "do-log-close",
    "aria-label": "Fechar logs",
    title: "Fechar (Esc)",
    onclick: () => closeLogs(true),
  }, "×");

  const depSelect = h("select", { class: "do-log-dep", "aria-label": "Deployment" });
  const tabButtons = new Map();
  const tabsEl = h("div", { class: "do-log-tabs", role: "tablist", "aria-label": "Tipo de log" });
  for (const [type, label] of LOG_TYPES) {
    const btn = h("button", {
      type: "button",
      class: "do-log-tab",
      role: "tab",
      "data-type": type,
    }, label);
    tabButtons.set(type, btn);
    tabsEl.append(btn);
  }

  const refreshBtn = h("button", { type: "button", class: "do-log-btn" }, "Atualizar");
  const copyBtn = h("button", { type: "button", class: "do-log-btn", disabled: true }, "Copiar");
  const liveEl = h("span", { class: "do-log-live" });
  const updatedEl = h("span", { class: "do-log-updated" });
  const countEl = h("span", { class: "do-log-count" });
  const truncEl = h("span", { class: "do-log-trunc", hidden: true }, "início omitido");
  const statusEl = h("div", { class: "do-log-status", role: "status", "aria-live": "polite" },
    liveEl, updatedEl, countEl, truncEl);
  const pre = h("pre", { class: "do-log-pre", tabindex: "0", "aria-label": "Conteúdo do log" });
  const body = h("div", { class: "do-log-body" }, logSkeleton());
  const handle = h("div", {
    class: "do-log-resize",
    role: "separator",
    "aria-orientation": "vertical",
    "aria-label": "Redimensionar painel de logs (arraste ou use as setas esquerda e direita)",
    "aria-valuemin": String(LOG_MIN_WIDTH),
    "aria-controls": "do-log-drawer",
    tabindex: "0",
    title: "Arraste para redimensionar",
  });

  const back = h("div", { class: "do-logs-backdrop", "aria-hidden": "true" });
  const drawer = h("aside", {
    class: "do-log-drawer",
    id: "do-log-drawer",
    role: "dialog",
    "aria-labelledby": "do-log-title",
    tabindex: "-1",
  },
    h("header", { class: "do-log-head" },
      h("div", { class: "do-log-head-text" },
        h("div", { class: "do-log-kicker" }, `Logs · ${app.region || "DigitalOcean"}`),
        h("h2", { class: "do-log-title", id: "do-log-title", title: app.name }, app.name)),
      h("span", { class: "spacer" }),
      phaseWrap,
      closeBtn),
    h("div", { class: "do-log-controls" },
      depSelect,
      tabsEl,
      h("span", { class: "spacer" }),
      refreshBtn,
      copyBtn),
    statusEl,
    body,
    handle);

  const state = {
    back,
    drawer,
    body,
    pre,
    handle,
    deps: [],
    depsState: "loading",
    selectedId: current?.id || "",
    type: "BUILD",
    data: null,
    loading: false,
    loadToken: 0,
    pollTimer: null,
    copyTimer: null,
    scrollToBottom: true,
    width: 0,
    preferred: savedWidth == null ? logDefaultWidth() : savedWidth,
    cleanup: null,
    lastFocus: document.activeElement,
  };
  logsState = state;
  document.body.append(back, drawer);
  applyLogWidth(state);
  state.cleanup = bindLogResize(state);

  const selectedDep = () => state.deps.find((dep) => dep.id === state.selectedId) || null;

  const clearPoll = () => {
    if (state.pollTimer) {
      clearTimeout(state.pollTimer);
      state.pollTimer = null;
    }
  };

  const shouldPoll = () => {
    if (logsState !== state) return false;
    if (state.type === "RUN") return true;
    const dep = selectedDep();
    const phase = String(dep?.phase || app.phase || "").toUpperCase();
    return LOG_RUNNING.has(phase) || phase.startsWith("PENDING_");
  };

  const schedulePoll = () => {
    clearPoll();
    if (!shouldPoll() || !state.drawer.isConnected) return;
    state.pollTimer = setTimeout(() => {
      state.pollTimer = null;
      if (logsState !== state || !shouldPoll()) return;
      if (document.visibilityState === "visible") loadLogs({ background: true });
      else schedulePoll();
    }, LOG_POLL_MS);
  };

  const paintTabs = () => {
    for (const [type, btn] of tabButtons) {
      const on = type === state.type;
      btn.classList.toggle("on", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
      btn.tabIndex = on ? 0 : -1;
    }
  };

  const syncPhase = () => {
    const dep = selectedDep();
    fill(phaseWrap, phasePill(dep?.phase || app.phase));
  };

  const paintStatusPending = () => {
    liveEl.classList.remove("is-live");
    liveEl.replaceChildren();
    updatedEl.textContent = "carregando…";
    updatedEl.removeAttribute("title");
    countEl.textContent = "—";
    truncEl.hidden = true;
    truncEl.removeAttribute("title");
  };

  const paintStatus = (data, count) => {
    const live = !!data?.live;
    liveEl.classList.toggle("is-live", live);
    liveEl.replaceChildren();
    if (live) {
      liveEl.append(h("span", { class: "do-log-live-dot", "aria-hidden": "true" }), "ao vivo");
    }

    const fetched = data?.fetched_at ? new Date(data.fetched_at) : null;
    if (fetched && !Number.isNaN(fetched.getTime())) {
      const fresh = Date.now() - fetched.getTime() < 15000;
      updatedEl.textContent = fresh ? "atualizado agora" : `atualizado ${logClock(fetched)}`;
      updatedEl.title = fetched.toLocaleString();
    } else {
      updatedEl.textContent = "—";
      updatedEl.removeAttribute("title");
    }

    countEl.textContent = count > 0 ? `${count} linha${count === 1 ? "" : "s"}` : "sem linhas";
    if (data?.truncated) {
      truncEl.hidden = false;
      truncEl.title = "O backend omitiu o início do histórico.";
    } else {
      truncEl.hidden = true;
      truncEl.removeAttribute("title");
    }
  };

  const showEmpty = () => {
    body.replaceChildren(h("div", { class: "do-log-empty" }, "Sem logs para este tipo/deployment."));
  };

  const showError = (err) => {
    clearPoll();
    const message = err && err.message ? err.message : "Falha ao carregar os logs.";
    body.replaceChildren(
      h("div", { class: "do-log-error" },
        h("div", { class: "do-log-error-msg", role: "alert" }, message),
        h("button", { type: "button", class: "primary", onclick: reload }, "Tentar de novo")));
    copyBtn.disabled = true;
  };

  const updateControls = () => {
    refreshBtn.disabled = state.loading;
    copyBtn.disabled = state.loading || !state.data || !state.data.content;
  };

  const renderLog = (data) => {
    const content = typeof data?.content === "string" ? data.content : "";
    const text = content.endsWith("\n") ? content.slice(0, -1) : content;
    const lines = text ? text.split("\n") : [];

    if (!text.trim()) {
      showEmpty();
      paintStatus(data, 0);
      copyBtn.disabled = true;
      return;
    }

    const nearBottom = state.scrollToBottom
      || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 48;

    if (body.firstChild !== pre) body.replaceChildren(pre);

    if (lines.length <= LOG_HIGHLIGHT_MAX) {
      const frag = document.createDocumentFragment();
      const parsed = parseAnsiLines(text);
      for (const runs of parsed) {
        const row = document.createElement("span");
        row.className = "do-log-line";
        const plain = runs.map((run) => run.text).join("");
        const colored = runs.some((run) => {
          const st = run.style || {};
          return st.fg || st.bg || st.inverse || st.bold;
        });
        if (!colored && LOG_ERROR_RE.test(plain)) row.classList.add("do-log-err");
        if (!runs.length) {
          row.textContent = " ";
        } else {
          for (const run of runs) row.append(ansiRunNode(run));
        }
        frag.append(row);
      }
      pre.replaceChildren(frag);
    } else {
      pre.textContent = stripAnsi(text);
    }

    if (nearBottom) pre.scrollTop = pre.scrollHeight;
    state.scrollToBottom = false;
    paintStatus(data, lines.length);
    copyBtn.disabled = false;
  };

  async function loadLogs({ background = false, keepScroll = false } = {}) {
    const dep = selectedDep();
    if (!dep || !dep.id) {
      if (state.depsState === "ready") {
        showEmpty();
        paintStatus(state.data, 0);
      }
      return;
    }
    const token = ++state.loadToken;
    state.loading = true;
    refreshBtn.disabled = true;
    if (!background) {
      if (!keepScroll || !state.data || body.firstChild !== pre) {
        state.scrollToBottom = true;
        paintStatusPending();
        body.replaceChildren(logSkeleton());
      }
    }
    try {
      const q = new URLSearchParams({
        app: app.id,
        deployment: dep.id,
        type: state.type,
      });
      const data = await api(`/logs?${q.toString()}`);
      if (logsState !== state || token !== state.loadToken) return;
      state.data = data || {};
      renderLog(state.data);
    } catch (err) {
      if (logsState !== state || token !== state.loadToken) return;
      if (background && state.data) {
        updatedEl.textContent = "falha ao atualizar";
      } else {
        showError(err);
      }
    } finally {
      if (logsState === state && token === state.loadToken) {
        state.loading = false;
        updateControls();
        schedulePoll();
      }
    }
  }

  function reload() {
    if (state.depsState === "error" || !state.deps.length) loadDeployments();
    else loadLogs({ keepScroll: true });
  }

  const renderDepOptions = () => {
    const options = state.deps.map((dep) => h("option", { value: dep.id }, logDepLabel(dep)));
    if (!options.length) options.push(h("option", { value: "" }, "sem deployments"));
    depSelect.replaceChildren(...options);
    depSelect.value = state.selectedId;
    depSelect.disabled = !state.deps.length;
  };

  async function loadDeployments() {
    state.depsState = "loading";
    depSelect.disabled = true;
    depSelect.replaceChildren(h("option", { value: "" }, "Carregando deployments..."));
    try {
      const data = await api(`/deployments?id=${encodeURIComponent(app.id)}`);
      if (logsState !== state) return;
      state.depsState = "ready";
      state.deps = logNormalizeDeps(app, data?.deployments);
      if (!state.deps.some((dep) => dep.id === state.selectedId)) {
        state.selectedId = state.deps[0]?.id || "";
      }
      renderDepOptions();
      syncPhase();
      if (state.selectedId) loadLogs();
      else {
        showEmpty();
        paintStatus(state.data, 0);
      }
    } catch (err) {
      if (logsState !== state) return;
      state.depsState = "error";
      depSelect.disabled = true;
      depSelect.replaceChildren(h("option", { value: "" }, "falha ao carregar"));
      showError(err);
    }
  }

  const setType = (type) => {
    if (type === state.type) return;
    state.type = type;
    paintTabs();
    clearPoll();
    state.data = null;
    loadLogs();
  };

  const changeDeployment = (next) => {
    if (!next || next === state.selectedId) return;
    state.selectedId = next;
    state.data = null;
    clearPoll();
    syncPhase();
    loadLogs();
  };

  const copyLogs = async () => {
    const content = stripAnsi(state.data?.content);
    if (!content) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(content);
      ok = true;
    } catch {
      ok = fallbackCopy(content);
    }
    copyBtn.textContent = ok ? "Copiado" : "Falhou";
    if (state.copyTimer) clearTimeout(state.copyTimer);
    state.copyTimer = setTimeout(() => {
      if (logsState === state) copyBtn.textContent = "Copiar";
    }, 1400);
  };

  for (const [type, btn] of tabButtons) {
    btn.addEventListener("click", () => setType(type));
  }
  depSelect.addEventListener("change", () => changeDeployment(depSelect.value));
  refreshBtn.addEventListener("click", reload);
  copyBtn.addEventListener("click", copyLogs);

  paintTabs();
  paintStatusPending();
  try { closeBtn.focus(); } catch { /* foco indisponivel */ }
  loadDeployments();
}

function trapLogsTab(event) {
  const state = logsState;
  if (!state) return;
  const focusable = [...state.drawer.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )].filter((el) => el.getClientRects().length > 0);
  if (!focusable.length) {
    event.preventDefault();
    state.drawer.focus();
    return;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

window.addEventListener("easywork:route", (event) => {
  if (!logsState) return;
  const path = String(event?.detail?.path || "").replace(/\/+$/, "") || "/";
  if (path !== "/do-apps") closeLogs(false);
});

document.addEventListener("keydown", (event) => {
  if (!logsState) return;
  if (event.key === "Escape") {
    event.preventDefault();
    closeLogs(true);
    return;
  }
  if (event.key === "Tab") trapLogsTab(event);
});

export async function mount(el, ctx) {
  ensureCss();
  logsApi = ctx.api;
  let tab = localStorage.getItem("ew-do-tab") || "favorites";
  let snapshot = null;
  let fetching = false;
  let poll = null;
  const cache = { all: null, favorites: null };

  const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };

  /** refs fixos — filtro e abas so mexem no conteudo, sem bater na API */
  let $body = null;
  let $search = null;
  let $hint = null;
  let $stats = null;
  let $favBadge = null;
  let $allBadge = null;
  let $tabFav = null;
  let $tabAll = null;
  let $refreshBtn = null;
  let $fetchedAt = null;
  let $clearSearch = null;

  const load = async (refresh, scope) => {
    const q = new URLSearchParams();
    if (refresh) q.set("refresh", "1");
    if (scope === "favorites") q.set("scope", "favorites");
    const qs = q.toString();
    const data = await ctx.api(`/apps${qs ? `?${qs}` : ""}`);
    const st = await ctx.api("/status");
    return {
      ...data,
      scope: data.scope || scope,
      refresh_sec: st.refresh_sec,
      favorites: st.favorites || data.favorites,
      total: data.total ?? st.total,
      loaded_at: Date.now(),
    };
  };

  const saveFavorites = async (ids) => {
    const out = await ctx.api("/favorites", { method: "PUT", body: { ids } });
    return out.favorites || ids;
  };

  const syncFavFlags = () => {
    if (!snapshot) return;
    const fav = new Set(snapshot.favorites);
    for (const app of snapshot.apps || []) app.favorite = fav.has(app.id);
  };

  const filterText = () => ($search?.value || "").trim().toLowerCase();

  const visibleApps = () => {
    const favorites = snapshot.favorites || [];
    const q = filterText();
    const rows = (snapshot.apps || []).filter((a) => matchesFilter(a, q));
    const byId = new Map(rows.map((a) => [a.id, a]));
    return tab === "favorites"
      ? favorites.map((id) => byId.get(id)).filter(Boolean)
      : rows;
  };

  const setFavCount = (n) => { if ($favBadge) $favBadge.textContent = String(n); };

  const toggleFavorite = async (appId, btn) => {
    if (!snapshot) return;
    const prev = [...snapshot.favorites];
    const ids = [...prev];
    const i = ids.indexOf(appId);
    const adding = i < 0;
    if (adding) ids.push(appId);
    else ids.splice(i, 1);
    snapshot.favorites = ids;
    syncFavFlags();
    setFavCount(ids.length);

    if (tab === "favorites") paintBody();
    else if (btn) {
      btn.classList.toggle("on", adding);
      btn.title = adding ? "Remover favorito" : "Favoritar";
    }

    try {
      snapshot.favorites = await saveFavorites(ids);
      syncFavFlags();
      setFavCount(snapshot.favorites.length);
      cache.favorites = null;
      if (cache.all) cache.all = { ...cache.all, favorites: snapshot.favorites };
    } catch (e) {
      snapshot.favorites = prev;
      syncFavFlags();
      setFavCount(prev.length);
      if (tab === "favorites") paintBody();
      else if (btn) {
        btn.classList.toggle("on", prev.includes(appId));
        btn.title = prev.includes(appId) ? "Remover favorito" : "Favoritar";
      }
      alert(e.message);
    }
  };

  const favCard = (app) => {
    const cur = app.current || app.active;
    const commit = cur?.commit_sha;
    const msg = cur?.commit_message;
    return h("article", {
      class: `do-fav-card${app.building ? " building" : ""}${app.failed ? " failed" : ""}`,
      draggable: "true",
      "data-id": app.id,
    },
      h("div", { class: "do-fav-head" },
        h("button", {
          type: "button",
          class: "star on",
          title: "Remover favorito",
          onclick: (e) => toggleFavorite(app.id, e.currentTarget),
        }, "★"),
        h("div", { class: "do-fav-title" },
          h("button", {
            type: "button",
            class: "name do-app-name",
            title: "Ver logs do app",
            onclick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              openLogs(app);
            },
          }, app.name),
          h("div", { class: "sub" }, `${app.region || "?"} · ${app.tier || "?"}`)),
        phasePill(app.phase)),
      h("div", { class: "do-fav-body mono" }, progressLine(cur)),
      commit ? h("div", { class: "do-detail", title: msg || "" },
        `commit ${commit}`, msg ? ` · ${msg.slice(0, 72)}` : "") : null,
      h("div", { class: "links" },
        h("button", {
          type: "button",
          class: "do-logs-link",
          title: "Ver logs do deployment",
          onclick: (e) => { e.preventDefault(); openLogs(app); },
        }, "Logs"),
        h("a", { href: app.console_url, target: "_blank", rel: "noopener" }, "Console DO"),
        app.live_url ? h("a", { href: app.live_url, target: "_blank", rel: "noopener" }, "App") : null),
      h("div", { class: "muted do-fav-when" },
        cur?.updated_at ? `${ago(cur.updated_at)} atras` : (app.updated_at ? `${ago(app.updated_at)} atras` : "—")));
  };

  const tableRow = (app, favSet) => {
    const cur = app.current || app.active;
    const commit = cur?.commit_sha;
    const msg = cur?.commit_message;
    const on = favSet.has(app.id);
    return h("tr", null,
      h("td", null, h("button", {
        type: "button",
        class: `star${on ? " on" : ""}`,
        title: on ? "Remover favorito" : "Favoritar",
        onclick: (e) => toggleFavorite(app.id, e.currentTarget),
      }, "★")),
      h("td", { class: "pr-col" },
        h("button", {
            type: "button",
            class: "name do-app-name",
            title: "Ver logs do app",
            onclick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              openLogs(app);
            },
          }, app.name),
        h("div", { class: "sub" }, `${app.region || "?"} · ${app.tier || "?"}`),
        h("div", { class: "links" },
          h("button", {
            type: "button",
            class: "do-logs-link",
            title: "Ver logs do deployment",
            onclick: (e) => { e.preventDefault(); openLogs(app); },
          }, "Logs"),
          h("a", { href: app.console_url, target: "_blank", rel: "noopener" }, "Console DO"),
          app.live_url ? h("a", { href: app.live_url, target: "_blank", rel: "noopener" }, "App") : null),
        commit ? h("div", { class: "do-detail", title: msg || "" },
          `commit ${commit}`, msg ? ` · ${msg}` : "") : null,
      ),
      h("td", null, phasePill(app.phase)),
      h("td", { class: "mono changes-col" }, progressLine(cur)),
      h("td", { class: "muted when-col" },
        cur?.updated_at ? `${ago(cur.updated_at)} atras` : (app.updated_at ? `${ago(app.updated_at)} atras` : "—")),
      h("td", { class: "muted when-col" }, cur?.cause ? h("span", { title: cur.cause }, cur.cause.slice(0, 48)) : "—"),
    );
  };

  const buildBody = (visible, favSet) => {
    if (tab === "favorites") {
      if (!visible.length) {
        return h("div", { class: "muted" },
          filterText()
            ? "Nenhum favorito bate com o filtro."
            : "Nenhum favorito. Clique na estrela em Todos para acompanhar apps.");
      }
      const grid = h("div", { class: "do-fav-grid" }, ...visible.map(favCard));
      wireFavDrag(grid, async (ids) => {
        const prev = [...snapshot.favorites];
        snapshot.favorites = ids;
        try { snapshot.favorites = await saveFavorites(ids); }
        catch (err) {
          snapshot.favorites = prev;
          alert(err.message);
          paintBody();
        }
      });
      return h("div", null,
        h("p", { class: "muted do-fav-hint" }, "Arraste os cards para definir a ordem."),
        grid);
    }
    if (!visible.length) {
      return h("div", { class: "muted" }, filterText() ? "Nenhum app bate com o filtro." : "Nenhum app encontrado.");
    }
    return h("div", { class: "table-scroll" }, h("table", { class: "table table-reviews do-table" },
      h("thead", null, h("tr", null,
        h("th", null, ""),
        h("th", { class: "pr-col" }, "App"),
        h("th", null, "Estado"),
        h("th", null, "Build / deploy"),
        h("th", { class: "when-col" }, "Atualizado"),
        h("th", null, "Causa"))),
      h("tbody", null, visible.map((app) => tableRow(app, favSet)))));
  };

  const paintStats = (visible) => {
    if (!$stats) return;
    const building = visible.filter((a) => a.building).length;
    const q = filterText();
    const favTotal = snapshot?.favorites?.length || 0;
    let countLabel;
    if (tab === "favorites" && q && favTotal) {
      countLabel = `${visible.length} de ${favTotal} favoritos`;
    } else if (tab === "favorites") {
      countLabel = `${visible.length} favorito(s)`;
    } else if (q) {
      countLabel = `${visible.length} de ${snapshot?.apps?.length || 0} apps`;
    } else {
      countLabel = `${visible.length} app(s)`;
    }
    const items = [];
    if (building > 0) items.push(pill(`${building} build/deploy`, "accent"));
    const failed = Number(snapshot?.failed) || 0;
    if (failed > 0) items.push(pill(`${failed} com erro`, "bad"));
    items.push(h("span", { class: "do-stats-count" }, countLabel));
    fill($stats, ...items);
  };

  const setHint = () => {
    if (!$hint) return;
    const sec = Number(snapshot?.refresh_sec) || 0;
    const auto = sec > 0 ? ` Atualiza sozinha a cada ${sec}s (Configurar).` : " Auto desligado (0s em Configurar).";
    $hint.textContent = tab === "favorites"
      ? `Favoritos na DO; Todos carrega a lista completa.${auto} Atualizar e manual.`
      : `Lista completa.${auto} Filtro e local; Atualizar e manual.`;
  };

  const startPoll = () => {
    stopPoll();
    const sec = Number(snapshot?.refresh_sec) || 0;
    if (sec <= 0 || !el.isConnected) return;
    poll = setInterval(() => {
      if (fetching) return;
      if (document.querySelector(".do-fav-card.dragging")) return;
      if (!el.isConnected || document.visibilityState !== "visible") return;
      fetchFromDo(true, tab, { silent: true });
    }, Math.max(8, sec) * 1000);
  };

  const applyCache = (scope) => {
    const data = cache[scope];
    if (!data) return false;
    snapshot = { ...data, favorites: data.favorites || snapshot?.favorites || [] };
    syncFavFlags();
    paintBody();
    setFetchedLabel();
    startPoll();
    return true;
  };

  const setTab = async (next) => {
    if (next === tab) return;
    tab = next;
    localStorage.setItem("ew-do-tab", tab);
    if ($tabFav) $tabFav.classList.toggle("on", tab === "favorites");
    if ($tabAll) $tabAll.classList.toggle("on", tab === "all");
    setHint();
    if (applyCache(next)) return;
    $body.replaceChildren(h("div", { class: "skeleton" },
      next === "all" ? "Carregando todos os apps..." : "Carregando favoritos..."));
    await fetchFromDo(false, next);
  };

  const paintBody = () => {
    if (!snapshot || !$body) return;
    if ($clearSearch && $search) $clearSearch.hidden = !$search.value;
    const favorites = snapshot.favorites || [];
    const favSet = new Set(favorites);
    const visible = visibleApps();
    $body.replaceChildren(buildBody(visible, favSet));
    paintStats(visible);
    if ($allBadge) {
      const total = cache.all?.total ?? cache.all?.apps?.length;
      $allBadge.textContent = total != null ? String(total) : "…";
    }
    setFavCount(favorites.length);
  };

  const setFetchedLabel = () => {
    if (!$fetchedAt || !snapshot?.loaded_at) return;
    const kind = snapshot.scope === "favorites" ? "favoritos" : "todos";
    const sec = Number(snapshot.refresh_sec) || 0;
    const auto = sec > 0 ? ` · auto ${sec}s` : "";
    $fetchedAt.textContent = `${kind} ${ago(new Date(snapshot.loaded_at).toISOString())} atras${auto}`;
  };

  const fetchFromDo = async (refresh, scope = tab, { silent = false } = {}) => {
    if (fetching) return;
    fetching = true;
    if (!silent && $refreshBtn) {
      $refreshBtn.disabled = true;
      $refreshBtn.textContent = "Atualizando...";
    }
    try {
      const data = await load(refresh, scope);
      cache[scope] = data;
      snapshot = data;
      syncFavFlags();
      paintBody();
      setFetchedLabel();
      setHint();
      startPoll();
    } catch (err) {
      if (!snapshot && !silent) el.replaceChildren(ctx.errorView(err));
      else if (!silent) alert(err.message);
    } finally {
      fetching = false;
      if (!silent && $refreshBtn) {
        $refreshBtn.disabled = false;
        $refreshBtn.textContent = "Atualizar";
      }
    }
  };

  const buildShell = () => {
    $clearSearch = h("button", {
      type: "button",
      class: "do-search-clear",
      title: "Limpar filtro",
      hidden: true,
      onclick: () => {
        if ($search) $search.value = "";
        $clearSearch.hidden = true;
        paintBody();
        $search?.focus();
      },
    }, "×");

    $search = h("input", {
      type: "search",
      class: "do-search-input",
      placeholder: "Nome, regiao, URL, commit...",
      autocomplete: "off",
      spellcheck: false,
      oninput: () => {
        if ($clearSearch) $clearSearch.hidden = !$search.value;
        paintBody();
      },
    });

    $tabFav = h("button", {
      type: "button", class: `tab${tab === "favorites" ? " on" : ""}`,
      onclick: () => setTab("favorites"),
    }, "Favoritos", $favBadge = h("span", { class: "n" }, "0"));

    $tabAll = h("button", {
      type: "button", class: `tab${tab === "all" ? " on" : ""}`,
      onclick: () => setTab("all"),
    }, "Todos", $allBadge = h("span", { class: "n" }, "0"));

    $stats = h("span", { class: "do-stats" });
    $body = h("div", { class: "do-body" });

    $refreshBtn = h("button", { onclick: () => fetchFromDo(true, tab) }, "Atualizar");
    $fetchedAt = h("span", { class: "muted small" });

    $hint = h("div", { class: "muted" });
    setHint();

    el.replaceChildren(
      h("header", { class: "page-head" },
        h("div", { class: "crumb" }, "EasyWork / Deploy"),
        h("div", { class: "row" }, h("h1", null, "DigitalOcean Apps"),
          h("span", { class: "spacer" }),
          h("a", { href: "/modules/do-apps" }, "Configurar"),
          $refreshBtn),
        h("div", { class: "row" }, $hint, h("span", { class: "spacer" }), $fetchedAt)),
      h("section", { class: "card do-panel" },
        h("div", { class: "do-toolbar" },
          h("div", { class: "do-toolbar-top" },
            h("div", { class: "do-tabs" }, $tabFav, $tabAll),
            $stats),
          h("label", { class: "do-search" },
            h("span", { class: "do-search-ico", "aria-hidden": "true" }, "⌕"),
            $search,
            $clearSearch)),
        $body),
    );
  };

  el.addEventListener("ew-unmount", () => closeLogs(false), { once: true });
  el.addEventListener("ew-unmount", stopPoll, { once: true });

  buildShell();
  $body.replaceChildren(h("div", { class: "skeleton" },
    tab === "all" ? "Carregando todos os apps..." : "Carregando favoritos..."));
  await fetchFromDo(false, tab);
}