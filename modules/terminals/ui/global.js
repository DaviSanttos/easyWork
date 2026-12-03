// Terminais: modal global de logs.
//
// A pagina /terminals apenas dispara "easywork:terminal-log" com { id, name }.
// Este script (carregado como global do modulo) abre o modal no document.body,
// fora da area de conteudo, para ele sobreviver a troca de abas. O poll de logs
// so roda enquanto o modal esta aberto e para assim que ele fecha.

import { h } from "/web/ui.js";

const MODULE_ID = "terminals";
const UNIT = "terminals.terminals";
const CSS_HREF = "/modules/terminals/ui/global.css";
const POLL_MS = 1000;
const MAX_LINES = 5000;
const NEAR_BOTTOM = 48;
const DEFAULT_HINT = "Atualiza a cada 1s · Esc fecha";

// Heurísticas de exibição: nada aqui altera o texto recebido da API.
const TIMESTAMP_PATTERNS = [
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/,
  /^\[(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]\s*(.*)$/,
  /^(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\s+(.*)$/,
];
const ERROR_RE = /error|failed|exception|traceback/i;

let enabled = true;
let ui = null;
let lastFocus = null;

const STATUS = {
  running: { label: "Rodando", tone: "ok" },
  stopped: { label: "Parado", tone: "muted" },
  exited: { label: "Saiu", tone: "warn" },
};

function ensureCss() {
  if (document.querySelector('link[data-ew-css="terminals-global"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "terminals-global";
  document.head.append(link);
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules)
    ? view.modules.find((x) => x.id === MODULE_ID)
    : null;
  if (!m || !m.enabled || !Array.isArray(m.submodules)) return false;
  return m.submodules.some((s) => s.unit === UNIT && s.enabled);
}

function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
}

function statusInfo(status, running, exitCode) {
  if (running || status === "running") return STATUS.running;
  const base = STATUS[status] || { label: status || "Desconhecido", tone: "muted" };
  if (status === "exited" && Number.isFinite(exitCode)) {
    return { label: `${base.label} (código ${exitCode})`, tone: base.tone };
  }
  return base;
}

function setHint(state, text, tone = "") {
  if (!state || !state.hintEl) return;
  state.hintEl.textContent = text || DEFAULT_HINT;
  state.hintEl.className = `tl-hint${tone ? ` ${tone}` : ""}`;
}

function setMessage(state, text) {
  if (!state || !state.msgEl) return;
  state.msgEl.textContent = text || "";
  state.msgEl.hidden = !text;
}

function renderMeta(state, meta) {
  if (!state || !meta) return;
  if (typeof meta.name === "string" && meta.name.trim()) {
    state.name = meta.name.trim();
    state.nameEl.textContent = state.name;
    state.nameEl.title = state.name;
  }
  const running = meta.running === true || meta.status === "running";
  const status = typeof meta.status === "string" ? meta.status : (running ? "running" : "stopped");
  const rawExit = meta.exit_code;
  const hasExit = typeof rawExit === "number"
    || (typeof rawExit === "string" && rawExit.trim() !== "");
  const exitCode = hasExit ? Number(rawExit) : NaN;
  state.running = running;
  state.status = status;
  state.exitCode = Number.isFinite(exitCode) ? exitCode : null;

  const info = statusInfo(status, running, state.exitCode);
  state.statusEl.textContent = info.label;
  state.statusEl.className = `tl-status ${info.tone}`;
  updateButtons(state);
}

function updateButtons(state) {
  if (!state) return;
  state.startBtn.disabled = state.busy || state.running;
  state.stopBtn.disabled = state.busy || !state.running;
}

function splitLine(line) {
  const text = String(line);
  for (const re of TIMESTAMP_PATTERNS) {
    const match = text.match(re);
    if (match) return { time: match[1], text: match[2] };
  }
  return { time: "", text };
}

function lineEl(line) {
  const parts = splitLine(line);
  const kids = [];
  if (parts.time) kids.push(h("span", { class: "tl-time" }, parts.time));
  kids.push(h("span", { class: "tl-text" }, parts.text));
  const classes = ["tl-line"];
  if (parts.time) classes.push("has-time");
  if (ERROR_RE.test(parts.text)) classes.push("err");
  return h("span", { class: classes.join(" ") }, ...kids);
}

function updateCount(state) {
  if (!state) return;
  const count = state.logLines.length;
  state.emptyEl.hidden = count > 0;
  if (state.countEl) state.countEl.textContent = `${count} ${count === 1 ? "linha" : "linhas"}`;
}

function trimLogs(state) {
  if (!state || state.logLines.length <= MAX_LINES) return;
  const excess = state.logLines.length - MAX_LINES;
  state.logLines = state.logLines.slice(-MAX_LINES);
  for (let i = 0; i < excess; i += 1) {
    const first = state.pre.firstElementChild;
    if (!first) break;
    first.remove();
  }
}

function clearLogsView(state) {
  if (!state) return;
  state.pre.replaceChildren();
  state.logLines = [];
  updateCount(state);
}

function appendLines(state, lines) {
  if (!state || !lines.length) return;
  const stick = state.autoScroll;
  const frag = document.createDocumentFragment();
  for (const line of lines) frag.append(lineEl(line));
  state.pre.append(frag);
  state.logLines.push(...lines);
  trimLogs(state);
  updateCount(state);
  if (stick) state.pre.scrollTop = state.pre.scrollHeight;
}

function resetLogs(state) {
  if (!state) return;
  state.next = 0;
  state.autoScroll = true;
  clearLogsView(state);
}

function applyLogPayload(state, data) {
  if (!state || !data || typeof data !== "object") return;

  renderMeta(state, data);

  const requested = state.next;
  const rawNext = Number(data.next);
  const next = Number.isFinite(rawNext) && rawNext >= 0 ? rawNext : null;

  // Se o backend reiniciou o buffer, "next" volta para tras: recomeca o texto.
  if (next != null && next < requested) clearLogsView(state);

  const lines = Array.isArray(data.lines) ? data.lines.map((line) => String(line)) : [];
  appendLines(state, lines);

  if (next != null) state.next = next;
  else state.next = requested + lines.length;

  updateCount(state);
}

async function readJson(res) {
  let data = null;
  try { data = await res.json(); } catch { /* corpo vazio ou invalido */ }
  if (!res.ok) {
    const message = data && data.error && data.error.message
      ? data.error.message
      : `Erro ${res.status}`;
    throw new Error(message);
  }
  return data;
}

function scheduleNext(state) {
  if (!state || ui !== state) return;
  clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = 0;
    if (ui !== state) return;
    refreshLogs(state);
  }, POLL_MS);
}

async function refreshLogs(state) {
  if (!state || ui !== state) return;
  clearTimeout(state.timer);
  state.timer = 0;
  const seq = ++state.seq;
  const requested = state.next;

  try {
    const url = `/api/m/terminals/logs?id=${encodeURIComponent(state.id)}&after=${requested}`;
    const res = await fetch(url, { headers: { Accept: "application/json" }, cache: "no-store" });
    const data = await readJson(res);
    if (ui !== state || seq !== state.seq) return;
    applyLogPayload(state, data);
    setHint(state, DEFAULT_HINT);
  } catch {
    if (ui !== state || seq !== state.seq) return;
    setHint(state, "Sem conexão com o servidor. Tentando de novo…", "bad");
  } finally {
    if (ui === state && seq === state.seq) scheduleNext(state);
  }
}

async function runAction(state, kind) {
  if (!state || ui !== state || state.busy) return;
  state.busy = true;
  setMessage(state, "");
  updateButtons(state);
  try {
    const res = await fetch(`/api/m/terminals/${kind}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-EasyWork": "1" },
      body: JSON.stringify({ id: state.id }),
    });
    const data = await readJson(res);
    if (ui !== state) return;
    if (data && data.script) renderMeta(state, data.script);
    else renderMeta(state, { running: kind === "start", status: kind === "start" ? "running" : "stopped" });
    if (kind === "start") resetLogs(state);
    await refreshLogs(state);
  } catch (err) {
    if (ui !== state) return;
    const verb = kind === "start" ? "iniciar" : "parar";
    const reason = err && err.message ? err.message : "tente de novo";
    setMessage(state, `Não foi possível ${verb}: ${reason}`);
  } finally {
    state.busy = false;
    if (ui === state) updateButtons(state);
  }
}

function removeModal(restoreFocus = true) {
  if (!ui) return;
  const state = ui;
  ui = null;
  clearTimeout(state.timer);
  state.seq += 1;
  state.back.remove();
  const focus = lastFocus;
  lastFocus = null;
  if (restoreFocus && focus && typeof focus.focus === "function") {
    try { focus.focus(); } catch { /* elemento pode ter saido da tela */ }
  }
}

function closeModal() {
  removeModal();
}

function syncModalVisibility() {
  if (!ui) return;
  const visible = location.pathname === "/terminals";
  ui.back.hidden = !visible;
  ui.back.setAttribute("aria-hidden", visible ? "false" : "true");
}

function buildModal(id, name) {
  ensureCss();

  const nameEl = h("h2", { class: "tl-name", id: "tl-title" }, name || "Terminal");
  nameEl.title = name || "Terminal";
  const statusEl = h("span", { class: "tl-status muted", role: "status" }, "Conectando…");
  const msgEl = h("div", { class: "tl-msg", role: "status", hidden: true });
  const hintEl = h("span", { class: "tl-hint" }, DEFAULT_HINT);
  const countEl = h("span", { class: "tl-count" }, "0 linhas");

  const pre = h("pre", { class: "tl-logs", tabindex: "0", "aria-label": "Logs do terminal" });
  const emptyEl = h("div", { class: "tl-empty" }, "Nenhuma saída ainda.");
  const logsWrap = h("div", { class: "tl-logs-wrap" }, pre, emptyEl);

  const startBtn = h("button", {
    type: "button",
    class: "tl-btn primary",
    onclick: () => runAction(ui, "start"),
  }, "Iniciar");
  const stopBtn = h("button", {
    type: "button",
    class: "tl-btn danger",
    onclick: () => runAction(ui, "stop"),
  }, "Parar");
  const closeBtn = h("button", {
    type: "button",
    class: "tl-close",
    "aria-label": "Fechar logs",
    title: "Fechar",
    onclick: () => closeModal(),
  }, "×");

  const back = h("div", {
    class: "tl-backdrop",
    onclick: (e) => { if (e.target === back) closeModal(); },
  },
    h("div", {
      class: "tl-modal",
      role: "dialog",
      "aria-modal": "true",
      "aria-labelledby": "tl-title",
    },
      h("header", { class: "tl-head" },
        h("div", { class: "tl-titles" },
          h("div", { class: "tl-title-row" }, nameEl, statusEl),
          msgEl),
        h("div", { class: "tl-actions" }, startBtn, stopBtn, closeBtn)),
      logsWrap,
      h("footer", { class: "tl-foot" },
        hintEl, h("span", { class: "tl-spacer" }), countEl)));

  document.body.append(back);

  return {
    id,
    name: name || "Terminal",
    back,
    nameEl,
    statusEl,
    msgEl,
    hintEl,
    countEl,
    pre,
    emptyEl,
    startBtn,
    stopBtn,
    logLines: [],
    next: 0,
    timer: 0,
    seq: 0,
    busy: false,
    running: false,
    status: "stopped",
    exitCode: null,
    autoScroll: true,
  };
}

function openLogModal(id, name) {
  if (!id) return;
  if (ui && ui.id === id) {
    try { ui.pre.focus(); } catch { /* ignore */ }
    return;
  }
  const previousFocus = ui ? lastFocus : document.activeElement;
  removeModal(false);
  lastFocus = previousFocus || null;
  ensureCss();

  const state = buildModal(id, name);
  ui = state;
  syncModalVisibility();

  state.pre.addEventListener("scroll", () => {
    if (ui === state) state.autoScroll = nearBottom(state.pre);
  });

  updateButtons(state);
  refreshLogs(state);
  try { state.pre.focus(); } catch { /* ignore */ }
}

function onKeydown(e) {
  if (!ui || ui.back.hidden || e.key !== "Escape") return;
  e.preventDefault();
  closeModal();
}

function init() {
  if (typeof document === "undefined") return;
  ensureCss();

  window.addEventListener("easywork:terminal-log", (event) => {
    if (!enabled) return;
    const detail = event && event.detail;
    if (!detail) return;
    const id = typeof detail.id === "string" ? detail.id.trim() : "";
    if (!id) return;
    const name = typeof detail.name === "string" && detail.name.trim() ? detail.name.trim() : "Terminal";
    openLogModal(id, name);
  });

  window.addEventListener("easywork:route", () => syncModalVisibility());
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event && event.detail);
    if (!enabled) removeModal();
  });

  document.addEventListener("keydown", onKeydown);
}

init();
