// Terminais: fluxos de script (estilo n8n) com execucao/parada e logs ao vivo.
//
// O estado dos paineis de log (abertos + cursores) vive no modulo, fora do
// mount(), para sobreviver a navegacao SPA: ao sair de /terminals os polls
// param; ao voltar os paineis sao remontados e retomam do cursor salvo.

import { errorView, fill, h, pill } from "/web/ui.js";

const CSS = "/modules/terminals/ui/main.css";
const FLOW_POLL_MS = 2500;
const PANE_POLL_MS = 1000;
const MAX_PANES = 6;
const MAX_LOG_LINES = 5000;
const NEAR_BOTTOM = 48;
// Modais da pagina ficam abaixo do Issue Viewer/4Speed e de qualquer modal global.
const Z_BASE = 120;
const MAX_NAME = 80;
const MAX_STEP_NAME = 120;
const MAX_COMMAND = 20000;

// --- estado de modulo -------------------------------------------------------

const panes = new Map(); // id -> { cursor, generation, lines, status, dom, timer, ... }
let activeStop = null;
let pageActive = false;
let activeApi = null;
let activeUi = null;

let dialogStack = [];
let dialogSeq = 0;
let formSeq = 0;
let stepSeq = 0;

// Heuristicas de exibicao dos logs (o texto recebido nao e alterado).
const TIMESTAMP_PATTERNS = [
  /^(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\s+(.*)$/,
  /^\[(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\]\s*(.*)$/,
  /^(\d{2}:\d{2}:\d{2}(?:[.,]\d+)?)\s+(.*)$/,
];
const ERROR_RE = /error|failed|exception|traceback/i;
const MARKER_RE = /^[✖■▶]/;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="terminals"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS;
  link.dataset.ewCss = "terminals";
  document.head.append(link);
}

// Aspa um caminho para colar com seguranca em /bin/sh.
function shellQuote(value) {
  const path = String(value == null ? "" : value);
  if (!path) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

function relTime(value) {
  if (value == null || value === "") return "";
  let ms = NaN;
  if (typeof value === "number" && Number.isFinite(value)) {
    ms = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string") {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms)) return "";
  const secs = Math.max(0, (Date.now() - ms) / 1000);
  if (secs < 60) return "agora";
  if (secs < 3600) return `há ${Math.floor(secs / 60)} min`;
  if (secs < 86400) return `há ${Math.floor(secs / 3600)} h`;
  return `há ${Math.floor(secs / 86400)} d`;
}

function clock(date) {
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function toIndex(value) {
  if (value == null || value === "") return -1;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : -1;
}

function flowStatus(run) {
  const raw = run && typeof run.status === "string" ? run.status : "";
  const status = raw || (run && run.running ? "running" : "idle");
  if (status === "running") return { status, tone: "ok", label: "rodando", running: true };
  if (status === "success") return { status, tone: "ok", label: "sucesso", running: false };
  if (status === "failed") return { status, tone: "bad", label: "falhou", running: false };
  if (status === "stopped") return { status, tone: "", label: "parado", running: false };
  if (status === "idle") return { status, tone: "", label: "ocioso", running: false };
  return { status, tone: "", label: status || "desconhecido", running: false };
}

function statusTitle(run, info) {
  const parts = [`Status: ${info.label}`];
  if (run && run.exit_code != null && run.exit_code !== "") parts.push(`código ${run.exit_code}`);
  return parts.join(" · ");
}

function statusBadge(run) {
  const info = flowStatus(run);
  return h("span", {
    class: `ewt-status ${info.tone}${info.running ? " is-running" : ""}`,
    title: statusTitle(run, info),
    "data-status": info.status,
  },
  h("span", { class: "ewt-status-dot", "aria-hidden": "true" }),
  info.label);
}

function stepsCount(flow) {
  const n = flow && Array.isArray(flow.steps) ? flow.steps.length : 0;
  return `${n} ${n === 1 ? "passo" : "passos"}`;
}

function flowRunMeta(flow) {
  const run = (flow && flow.run) || {};
  const info = flowStatus(run);
  const bits = [];
  if (info.running && run.pid) bits.push(`pid ${run.pid}`);
  if (info.running && run.started_at) bits.push(`iniciado ${relTime(run.started_at)}`);
  if (!info.running && run.finished_at) bits.push(`terminou ${relTime(run.finished_at)}`);
  if (run.exit_code != null && run.exit_code !== "" && !info.running) bits.push(`código ${run.exit_code}`);
  return bits.join(" · ");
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
  if (parts.time) kids.push(h("span", { class: "ewt-log-time" }, parts.time));
  kids.push(h("span", { class: "ewt-log-text" }, parts.text));
  const classes = ["ewt-log-line"];
  if (parts.time) classes.push("has-time");
  if (ERROR_RE.test(parts.text)) classes.push("err");
  else if (MARKER_RE.test(parts.text)) classes.push("mark");
  return h("span", { class: classes.join(" ") }, ...kids);
}

function nearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= NEAR_BOTTOM;
}

// --- modais da propria pagina ----------------------------------------------

function closeAllDialogs() {
  while (dialogStack.length) dialogStack[dialogStack.length - 1].close();
}

/**
 * Modal da propria pagina (nao usa o modal do tema).
 * actions: [{ label, primary?, danger?, disabled?, busyLabel?, ref?(btn), onClick? }]
 * onClick pode devolver false para manter o modal aberto.
 */
function openDialog({ title, body, actions = [], className = "", focus = null, hint = "", onClose = null }) {
  const prevFocus = document.activeElement;
  const titleId = `ewt-dialog-title-${++dialogSeq}`;
  const controls = [];
  let closed = false;

  const modal = h("div", {
    class: `ewt-modal${className ? ` ${className}` : ""}`,
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": titleId,
  });
  const back = h("div", { class: "ewt-back" });

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    back.remove();
    dialogStack = dialogStack.filter((entry) => entry.close !== close);
    if (typeof onClose === "function") {
      try { onClose(); } catch { /* o modal fecha de qualquer forma */ }
    }
    if (prevFocus && document.contains(prevFocus) && typeof prevFocus.focus === "function") {
      prevFocus.focus();
    }
  }

  function onKey(event) {
    if (event.key !== "Escape") return;
    const top = dialogStack[dialogStack.length - 1];
    if (!top || top.close !== close) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  for (const action of actions) {
    const btn = h("button", {
      type: "button",
      class: action.primary ? "primary" : action.danger ? "danger" : "",
      disabled: action.disabled,
      onclick: async () => {
        controls.forEach((ctl) => { ctl.btn.disabled = true; });
        const label = btn.textContent;
        if (action.busyLabel) btn.textContent = action.busyLabel;
        try {
          const keep = action.onClick ? await action.onClick() : undefined;
          if (keep === false) {
            controls.forEach((ctl) => { ctl.btn.disabled = !!ctl.action.disabled; });
            if (action.busyLabel) btn.textContent = label;
            return;
          }
          close();
        } catch (err) {
          console.error(err);
          controls.forEach((ctl) => { ctl.btn.disabled = !!ctl.action.disabled; });
          if (action.busyLabel) btn.textContent = label;
        }
      },
    }, action.label);
    controls.push({ action, btn });
    if (typeof action.ref === "function") action.ref(btn);
  }

  fill(modal,
    h("header", { class: "ewt-modal-head" },
      h("h2", { id: titleId }, title),
      h("button", { type: "button", class: "ewt-x", "aria-label": "Fechar", title: "Fechar", onclick: close }, "×")),
    h("div", { class: "ewt-modal-body" }, body),
    actions.length || hint
      ? h("div", { class: "ewt-modal-foot" },
          hint ? h("span", { class: "ewt-foot-hint muted small" }, hint) : null,
          h("span", { class: "ewt-foot-spacer" }),
          ...controls.map((ctl) => ctl.btn))
      : null);

  back.append(modal);
  back.addEventListener("mousedown", (event) => {
    back.dataset.down = event.target === back ? "1" : "";
  });
  back.addEventListener("click", (event) => {
    if (back.dataset.down === "1" && event.target === back) close();
    back.dataset.down = "";
  });
  back.style.zIndex = String(Z_BASE + dialogStack.length * 2);

  document.body.append(back);
  dialogStack.push({ close });
  document.addEventListener("keydown", onKey, true);

  const target = focus || modal.querySelector("input, textarea, select, button.primary, button");
  if (target && typeof target.focus === "function") target.focus();
  return close;
}

// --- estado/render dos paineis de log (fora do mount) -----------------------

function paneStepLabel(state) {
  const steps = Array.isArray(state.steps) ? state.steps : [];
  let step = null;
  if (state.stepId != null) {
    step = steps.find((item) => item && String(item.id) === String(state.stepId)) || null;
  }
  let index = toIndex(state.stepIndex);
  if (!step && index >= 0 && index < steps.length) step = steps[index];
  if (step && index < 0) index = steps.indexOf(step);
  if (state.running) {
    if (step) {
      const n = index >= 0 ? index + 1 : "?";
      const total = steps.length || "?";
      return `Passo ${n}/${total}: ${step.name || `Passo ${index + 1}`}`;
    }
    return "Executando…";
  }
  if (state.status === "success") return "Execução concluída";
  if (state.status === "failed") {
    return state.exitCode != null && state.exitCode !== ""
      ? `Falhou (código ${state.exitCode})`
      : "Falhou";
  }
  if (state.status === "stopped") return "Execução parada";
  return "Aguardando execução";
}

function updatePaneCount(state) {
  const dom = state.dom;
  if (!dom) return;
  const count = state.lines.length;
  dom.countEl.textContent = `${count} ${count === 1 ? "linha" : "linhas"}`;
  dom.emptyEl.hidden = count > 0;
}

function renderPaneMeta(state) {
  const dom = state.dom;
  if (!dom) return;
  const name = state.name || "Fluxo";
  dom.nameEl.textContent = name;
  dom.nameEl.title = name;

  const run = { status: state.status, running: state.running, exit_code: state.exitCode };
  const info = flowStatus(run);
  dom.statusEl.className = `ewt-status ${info.tone}${info.running ? " is-running" : ""}`;
  dom.statusEl.title = statusTitle(run, info);
  dom.statusText.textContent = info.label;
  dom.stepEl.textContent = paneStepLabel(state);
  dom.stepEl.title = dom.stepEl.textContent;

  dom.root.classList.toggle("is-running", info.running);
  dom.root.classList.toggle("is-failed", info.status === "failed");
  dom.root.setAttribute("data-status", info.status);

  dom.startBtn.disabled = state.busy || info.running;
  dom.stopBtn.disabled = state.busy || !info.running;
  dom.startBtn.textContent = state.busy && state.busyAction === "start" ? "Executando…" : "Executar";
  dom.stopBtn.textContent = state.busy && state.busyAction === "stop" ? "Parando…" : "Parar";

  dom.warnEl.hidden = !(state.truncatedUntil && Date.now() < state.truncatedUntil);
  dom.noticeEl.textContent = state.notice || "";
  dom.noticeEl.hidden = !state.notice;
  updatePaneCount(state);
}

function renderPaneLogs(state) {
  const dom = state.dom;
  if (!dom) return;
  dom.pre.replaceChildren();
  const frag = document.createDocumentFragment();
  for (const line of state.lines) frag.append(lineEl(line));
  dom.pre.append(frag);
  updatePaneCount(state);
  if (state.autoScroll) dom.pre.scrollTop = dom.pre.scrollHeight;
}

function trimPaneLines(state) {
  if (state.lines.length <= MAX_LOG_LINES) return;
  const excess = state.lines.length - MAX_LOG_LINES;
  state.lines = state.lines.slice(-MAX_LOG_LINES);
  if (!state.dom) return;
  for (let i = 0; i < excess; i += 1) {
    const first = state.dom.pre.firstElementChild;
    if (!first) break;
    first.remove();
  }
}

function appendPaneLines(state, lines) {
  if (!lines.length) return;
  const stick = state.autoScroll;
  if (state.dom) {
    const frag = document.createDocumentFragment();
    for (const line of lines) frag.append(lineEl(line));
    state.dom.pre.append(frag);
  }
  state.lines.push(...lines);
  trimPaneLines(state);
  if (state.dom) {
    updatePaneCount(state);
    if (stick) state.dom.pre.scrollTop = state.dom.pre.scrollHeight;
  }
}

function clearPaneLines(state) {
  state.lines = [];
  if (state.dom) {
    state.dom.pre.replaceChildren();
    updatePaneCount(state);
  }
}

function applyLogPayload(state, data) {
  if (!data || typeof data !== "object") return;

  if (typeof data.name === "string" && data.name.trim()) state.name = data.name.trim();
  if (typeof data.status === "string" && data.status) state.status = data.status;
  state.running = data.running === true || state.status === "running";
  if (Object.prototype.hasOwnProperty.call(data, "step_id")) state.stepId = data.step_id;
  if (Object.prototype.hasOwnProperty.call(data, "step_index")) state.stepIndex = data.step_index;
  if (Object.prototype.hasOwnProperty.call(data, "exit_code")) state.exitCode = data.exit_code;

  const generation = data.generation;
  const newRun = state.generation !== null && generation != null && generation !== state.generation;
  if (newRun) {
    // Novo run no backend: o painel antigo nao vale mais. O cursor antigo
    // pode ser maior que o buffer novo, entao recomecamos em 0 num fetch
    // imediato em vez de confiar nas linhas deste payload.
    clearPaneLines(state);
    state.cursor = 0;
    state.autoScroll = true;
    state.truncatedUntil = 0;
  }
  if (generation != null) state.generation = generation;

  if (newRun) {
    renderPaneMeta(state);
    if (pageActive) startPanePoll(state);
    return;
  }

  const rawNext = Number(data.next);
  const next = Number.isFinite(rawNext) && rawNext >= 0 ? rawNext : null;
  const lines = Array.isArray(data.lines) ? data.lines.map((line) => String(line)) : [];

  if (data.truncated === true) {
    state.truncatedUntil = Date.now() + 8000;
    // O buffer perdeu linhas antigas: o backend manda o novo cursor em next.
    if (next != null) state.cursor = next;
  }

  appendPaneLines(state, lines);
  if (next != null) state.cursor = next;
  else state.cursor += lines.length;

  renderPaneMeta(state);
}

function stopPanePoll(state) {
  if (!state) return;
  state.seq += 1;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = 0;
  }
}

function startPanePoll(state) {
  if (!state || !pageActive || panes.get(state.id) !== state) return;
  stopPanePoll(state);
  state.dead = false;
  const api = activeApi;
  if (!api) return;

  const tick = async () => {
    state.timer = 0;
    if (!pageActive || panes.get(state.id) !== state || state.dead) return;
    const seq = ++state.seq;
    const after = state.cursor;
    try {
      const data = await api(`/flows/logs?id=${encodeURIComponent(state.id)}&after=${encodeURIComponent(after)}`);
      if (!pageActive || panes.get(state.id) !== state || seq !== state.seq) return;
      state.notice = "";
      applyLogPayload(state, data);
    } catch (err) {
      if (!pageActive || panes.get(state.id) !== state || seq !== state.seq) return;
      if (err && err.status === 404) {
        state.dead = true;
        state.notice = "Fluxo não encontrado.";
        renderPaneMeta(state);
        return;
      }
      state.notice = "Sem conexão com o servidor. Tentando de novo…";
      renderPaneMeta(state);
    } finally {
      if (pageActive && panes.get(state.id) === state && seq === state.seq && !state.dead) {
        state.timer = setTimeout(tick, PANE_POLL_MS);
      }
    }
  };
  tick();
}

function resetPaneRun(state) {
  if (!state) return;
  stopPanePoll(state);
  state.cursor = 0;
  state.generation = null;
  state.autoScroll = true;
  state.truncatedUntil = 0;
  state.notice = "";
  state.dead = false;
  clearPaneLines(state);
  renderPaneMeta(state);
  if (pageActive) startPanePoll(state);
}

function clearPaneView(state) {
  if (!state) return;
  state.autoScroll = true;
  state.truncatedUntil = 0;
  clearPaneLines(state);
  renderPaneMeta(state);
}

function applyFlowToPane(state, flow) {
  if (!state || !flow) return;
  if (typeof flow.name === "string" && flow.name.trim()) state.name = flow.name.trim();
  if (Array.isArray(flow.steps)) state.steps = flow.steps;
  const run = flow.run || {};
  if (typeof run.status === "string" && run.status) state.status = run.status;
  if (Object.prototype.hasOwnProperty.call(run, "step_id")) state.stepId = run.step_id;
  if (Object.prototype.hasOwnProperty.call(run, "step_index")) state.stepIndex = run.step_index;
  if (Object.prototype.hasOwnProperty.call(run, "exit_code")) state.exitCode = run.exit_code;
  state.running = state.status === "running";
  state.dead = false;
  renderPaneMeta(state);
}

function buildPane(state) {
  const nameEl = h("h3", { class: "ewt-pane-name" }, state.name || "Fluxo");
  nameEl.title = state.name || "Fluxo";
  const statusText = h("span", null, "…");
  const statusEl = h("span", { class: "ewt-status" },
    h("span", { class: "ewt-status-dot", "aria-hidden": "true" }),
    statusText);
  const stepEl = h("div", { class: "ewt-pane-step muted small" }, "Aguardando execução");

  const startBtn = h("button", {
    type: "button",
    class: "ewt-pane-btn primary",
    onclick: () => paneAction(state, "start"),
  }, "Executar");
  const stopBtn = h("button", {
    type: "button",
    class: "ewt-pane-btn danger",
    onclick: () => paneAction(state, "stop"),
  }, "Parar");
  const clearBtn = h("button", {
    type: "button",
    class: "ewt-pane-btn ghost",
    title: "Limpar visualização",
    onclick: () => clearPaneView(state),
  }, "Limpar visualização");
  const closeBtn = h("button", {
    type: "button",
    class: "ewt-pane-close",
    title: "Fechar painel",
    "aria-label": "Fechar painel",
    onclick: () => closePane(state.id),
  }, "×");

  const warnEl = h("div", { class: "ewt-pane-warn", role: "status", hidden: true }, "linhas antigas descartadas");
  const noticeEl = h("div", { class: "ewt-pane-notice", role: "status", hidden: true });

  const pre = h("pre", {
    class: "ewt-pane-logs",
    tabindex: "0",
    role: "log",
    "aria-label": `Saída do fluxo ${state.name || ""}`,
  });
  const emptyEl = h("div", { class: "ewt-pane-empty" }, "Nenhuma saída ainda.");
  const logsWrap = h("div", { class: "ewt-pane-logs-wrap" }, pre, emptyEl);
  const countEl = h("span", { class: "ewt-pane-count" }, "0 linhas");
  const root = h("article", { class: "ewt-pane", "data-flow-id": state.id, "aria-label": `Logs de ${state.name || "fluxo"}` },
    h("header", { class: "ewt-pane-head" },
      h("div", { class: "ewt-pane-title" },
        h("div", { class: "ewt-pane-name-row" }, nameEl, statusEl),
        stepEl),
      h("div", { class: "ewt-pane-actions" }, startBtn, stopBtn, clearBtn, closeBtn)),
    warnEl,
    noticeEl,
    logsWrap,
    h("footer", { class: "ewt-pane-foot" },
      h("span", { class: "ewt-pane-hint" }, "Atualiza a cada 1s"),
      h("span", { class: "ewt-pane-spacer" }),
      countEl));

  pre.addEventListener("scroll", () => {
    state.autoScroll = nearBottom(pre);
  }, { passive: true });

  return {
    root,
    nameEl,
    statusEl,
    statusText,
    stepEl,
    startBtn,
    stopBtn,
    clearBtn,
    closeBtn,
    warnEl,
    noticeEl,
    pre,
    emptyEl,
    countEl,
  };
}

function renderDock() {
  if (!activeUi) return;
  const n = panes.size;
  activeUi.count.textContent = `${n} ${n === 1 ? "painel aberto" : "painéis abertos"}`;
  activeUi.dock.classList.toggle("is-empty", n === 0);
  activeUi.hint.textContent = n === 0
    ? "Abra “Logs” em um fluxo para acompanhar as execuções aqui."
    : n >= MAX_PANES
      ? "Limite de 6 painéis atingido."
      : "Cada painel atualiza sozinho, a cada 1s.";
}

function createPaneState(flow) {
  const run = (flow && flow.run) || {};
  return {
    id: flow.id,
    name: flow.name || "Fluxo",
    steps: Array.isArray(flow.steps) ? flow.steps : [],
    cursor: 0,
    generation: null,
    lines: [],
    status: typeof run.status === "string" && run.status ? run.status : "idle",
    running: run.status === "running",
    stepId: run.step_id,
    stepIndex: run.step_index,
    exitCode: run.exit_code,
    autoScroll: true,
    truncatedUntil: 0,
    notice: "",
    busy: false,
    busyAction: null,
    dead: false,
    timer: 0,
    seq: 0,
    dom: null,
  };
}

function openPane(flow) {
  if (!flow || !flow.id || panes.has(flow.id)) return;
  if (panes.size >= MAX_PANES) {
    activeUi?.flash(`Você pode acompanhar no máximo ${MAX_PANES} fluxos ao mesmo tempo.`, "warn");
    return;
  }
  const state = createPaneState(flow);
  panes.set(flow.id, state);

  if (pageActive && activeUi) {
    const dom = buildPane(state);
    state.dom = dom;
    activeUi.grid.append(dom.root);
    renderPaneLogs(state);
    renderPaneMeta(state);
    startPanePoll(state);
  }
  renderDock();
  activeUi?.paint();
}

function closePane(id, opts = {}) {
  const state = panes.get(id);
  if (!state) return;
  const root = state.dom ? state.dom.root : null;
  stopPanePoll(state);
  if (root) root.remove();
  state.dom = null;
  panes.delete(id);
  renderDock();
  if (opts.repaint !== false) activeUi?.paint();
}

function togglePane(flow) {
  if (panes.has(flow.id)) closePane(flow.id);
  else openPane(flow);
}

async function paneAction(state, kind) {
  if (!state || !pageActive || state.busy || panes.get(state.id) !== state) return;
  const api = activeApi;
  if (!api) return;
  state.busy = true;
  state.busyAction = kind;
  state.notice = "";
  renderPaneMeta(state);
  try {
    const out = await api(kind === "start" ? "/flows/start" : "/flows/stop", {
      method: "POST",
      body: { id: state.id },
    });
    if (!pageActive || panes.get(state.id) !== state) return;
    const flow = out && out.flow;
    if (flow) {
      applyFlowToPane(state, flow);
      if (activeUi && typeof activeUi.updateFlow === "function") activeUi.updateFlow(flow);
    } else {
      state.status = kind === "start" ? "running" : "stopped";
      state.running = kind === "start";
    }
    if (kind === "start") resetPaneRun(state);
    else startPanePoll(state);
  } catch (err) {
    if (!pageActive || panes.get(state.id) !== state) return;
    if (err && err.status === 409) {
      state.notice = "Esse fluxo já está rodando.";
      startPanePoll(state);
    } else if (err && err.status === 404) {
      state.dead = true;
      state.notice = "Fluxo não encontrado.";
    } else {
      state.notice = (err && err.message) || `Não foi possível ${kind === "start" ? "executar" : "parar"}.`;
      startPanePoll(state);
    }
  } finally {
    if (panes.get(state.id) === state) {
      state.busy = false;
      state.busyAction = null;
      renderPaneMeta(state);
    }
  }
}

function mountPanes() {
  if (!activeUi) return;
  activeUi.grid.replaceChildren();
  for (const state of panes.values()) {
    state.dead = false;
    const dom = buildPane(state);
    state.dom = dom;
    activeUi.grid.append(dom.root);
    renderPaneLogs(state);
    renderPaneMeta(state);
    startPanePoll(state);
  }
  renderDock();
}

function teardownPanes() {
  for (const state of panes.values()) {
    stopPanePoll(state);
    state.busy = false;
    state.busyAction = null;
    state.dom = null;
  }
}

// --- pagina ----------------------------------------------------------------

export async function mount(el, ctx) {
  if (activeStop) {
    const previous = activeStop;
    activeStop = null;
    try { previous(); } catch { /* limpeza da montagem anterior */ }
  }
  ensureCss();
  pageActive = true;
  activeApi = ctx.api;

  let flows = [];
  let loaded = false;
  let loadError = null;
  let lastUpdated = null;
  let signature = "";
  let inFlight = false;
  let timer = null;
  let flashTimer = null;
  const busy = new Map(); // id -> "start" | "stop"

  const summaryEl = h("div", { class: "ewt-summary" });
  const flashEl = h("span", { class: "ewt-flash", hidden: true, role: "status", "aria-live": "polite" });
  const updatedEl = h("span", { class: "ewt-updated muted small" });
  const connEl = h("div", { class: "ewt-conn", hidden: true, role: "status" });
  const listEl = h("div", { class: "ewt-flows" });

  const dockCount = h("span", { class: "ewt-dock-count" });
  const dockHint = h("span", { class: "ewt-dock-hint muted small" });
  const dockGrid = h("div", { class: "ewt-pane-grid" });
  const dockEl = h("section", { class: "ewt-dock is-empty", "aria-label": "Execuções ao vivo" },
    h("header", { class: "ewt-dock-head" },
      h("div", { class: "ewt-dock-title" },
        h("h2", null, "Execuções ao vivo"),
        dockCount),
      dockHint),
    dockGrid);

  function flash(message, tone = "") {
    clearTimeout(flashTimer);
    flashEl.textContent = message;
    flashEl.className = `ewt-flash${tone ? ` ${tone}` : ""}`;
    flashEl.hidden = false;
    flashTimer = setTimeout(() => { flashEl.hidden = true; }, 5000);
  }

  function setConnError(err) {
    connEl.hidden = !err;
    if (err) connEl.textContent = `Não foi possível atualizar agora (${err.message}). Tentando de novo…`;
  }

  function updateSummary() {
    if (!loaded) {
      fill(summaryEl, h("span", { class: "muted small" }, loadError ? "Sem conexão com o servidor." : "Carregando…"));
      return;
    }
    const running = flows.filter((flow) => flowStatus(flow.run).running).length;
    fill(summaryEl,
      pill(`${flows.length} ${flows.length === 1 ? "fluxo" : "fluxos"}`),
      running ? pill(`${running} rodando`, "ok") : null);
  }

  function updateUpdated() {
    updatedEl.textContent = lastUpdated ? `Atualizado às ${clock(lastUpdated)}` : "";
  }

  function signatureOf() {
    return JSON.stringify({
      loaded,
      error: loaded ? null : (loadError ? `${loadError.status || 0}:${loadError.message || ""}` : null),
      flows: flows.map((flow) => {
        const run = flow.run || {};
        return [
          flow.id, flow.name,
          (flow.steps || []).map((step) => [step.id, step.name, step.cwd, step.command, step.continue_on_error]),
          run.status, run.step_id, run.step_index, run.pid, run.started_at, run.finished_at, run.exit_code,
        ];
      }),
      busy: [...busy.entries()],
      panes: [...panes.keys()],
    });
  }

  function flowCard(flow) {
    const run = flow.run || {};
    const info = flowStatus(run);
    const isBusy = busy.has(flow.id);
    const busyAction = busy.get(flow.id);
    const isPaneOpen = panes.has(flow.id);
    const meta = flowRunMeta(flow);
    const steps = Array.isArray(flow.steps) ? flow.steps : [];

    return h("article", {
      class: `ewt-flow${info.running ? " is-running" : ""}`,
      "data-flow-id": flow.id,
      "data-status": info.status,
    },
    h("header", { class: "ewt-flow-head" },
      h("div", { class: "ewt-flow-title" },
        h("div", { class: "ewt-flow-name-row" },
          h("span", { class: "ewt-flow-name", title: flow.name || "" }, flow.name || "(sem nome)"),
          statusBadge(run)),
        h("div", { class: "ewt-flow-sub muted small" },
          stepsCount(flow),
          meta ? ` · ${meta}` : "")),
      h("span", { class: "ewt-flow-head-spacer" })),
    h("div", { class: "ewt-flow-track", role: "list" },
      ...steps.map((step, index) => {
        const current = info.running && (
          (run.step_id != null && String(step.id) === String(run.step_id))
          || (run.step_id == null && toIndex(run.step_index) === index)
        );
        const name = (step && step.name) || `Passo ${index + 1}`;
        const detail = [step && step.command, step && step.cwd].filter(Boolean).join("  ·  ") || "(sem comando)";
        return h("div", {
          class: `ewt-step${current ? " is-current" : ""}`,
          role: "listitem",
          "data-step-id": step && step.id ? String(step.id) : "",
        },
        h("span", { class: "ewt-step-rail", "aria-hidden": "true" },
          h("span", { class: "ewt-step-dot" }, String(index + 1))),
        h("div", { class: "ewt-step-main" },
          h("span", { class: "ewt-step-name", title: name }, name),
          h("span", { class: "ewt-step-detail", title: detail }, detail)));
      })),
    h("div", { class: "ewt-flow-actions" },
      h("button", {
        type: "button",
        class: info.running ? "" : "primary",
        disabled: isBusy || info.running,
        onclick: () => runFlow(flow, "start"),
      }, busyAction === "start" ? "Executando…" : "Executar"),
      h("button", {
        type: "button",
        class: "danger",
        disabled: isBusy || !info.running,
        onclick: () => runFlow(flow, "stop"),
      }, busyAction === "stop" ? "Parando…" : "Parar"),
      h("button", {
        type: "button",
        disabled: isBusy,
        onclick: () => openForm(flow),
      }, "Editar"),
      h("button", {
        type: "button",
        class: "danger",
        disabled: isBusy,
        onclick: () => confirmDelete(flow),
      }, "Excluir"),
      h("button", {
        type: "button",
        class: `ewt-logs-btn${isPaneOpen ? " on" : ""}`,
        "aria-pressed": isPaneOpen ? "true" : "false",
        onclick: () => togglePane(flow),
      }, "Logs")));
  }

  function addFlowCard() {
    return h("button", { type: "button", class: "ewt-add-flow", onclick: () => openForm() },
      h("span", { class: "ewt-add-plus", "aria-hidden": "true" }, "+"),
      h("span", { class: "ewt-add-text" },
        h("strong", null, "Adicionar fluxo"),
        h("span", { class: "muted small" }, "Monte uma sequência de passos para rodar")));
  }

  function emptyState() {
    return h("div", { class: "ewt-empty" },
      h("div", { class: "ewt-empty-card" },
        h("h2", null, "Nenhum fluxo ainda"),
        h("p", { class: "muted" }, "Crie um fluxo com um ou mais passos para executar comandos em sequência e acompanhar a saída de vários fluxos ao mesmo tempo.")));
  }

  function skeleton() {
    return h("div", { class: "ewt-skel", "aria-label": "Carregando fluxos" },
      ...Array.from({ length: 3 }, () => h("div", { class: "ewt-skel-node" },
        h("div", { class: "ewt-skel-rail", "aria-hidden": "true" },
          h("div", { class: "ewt-skel-dot" })),
        h("div", { class: "ewt-skel-card" },
          h("div", { class: "ewt-skel-line w40" }),
          h("div", { class: "ewt-skel-line w80" }),
          h("div", { class: "ewt-skel-line w60" })))),
      h("div", { class: "ewt-loading muted small" }, "Carregando fluxos…"));
  }

  function errorState() {
    return h("div", { class: "ewt-state-error" },
      errorView(loadError, ctx.navigate),
      h("div", { class: "ewt-state-actions" },
        h("button", {
          type: "button",
          onclick: () => { loadError = null; paint(); loadFlows(); },
        }, "Tentar de novo")));
  }

  function paint() {
    updateSummary();
    updateUpdated();
    const sig = signatureOf();
    if (sig === signature) return;
    signature = sig;
    if (!loaded) {
      fill(listEl, loadError ? errorState() : skeleton());
      return;
    }
    if (!flows.length) {
      fill(listEl, emptyState(), addFlowCard());
      return;
    }
    fill(listEl, ...flows.map(flowCard), addFlowCard());
  }

  async function loadFlows() {
    if (inFlight || !pageActive) return;
    inFlight = true;
    try {
      const data = await ctx.api("/flows");
      if (!pageActive) return;
      flows = Array.isArray(data && data.flows) ? data.flows : [];
      loaded = true;
      loadError = null;
      lastUpdated = new Date();
      setConnError(null);
      syncPanesFromFlows();
      prunePanes();
    } catch (err) {
      if (!pageActive) return;
      loadError = err;
      setConnError(loaded ? err : null);
    } finally {
      inFlight = false;
      if (pageActive) paint();
    }
  }

  function syncPanesFromFlows() {
    for (const flow of flows) {
      const state = panes.get(flow.id);
      if (state) applyFlowToPane(state, flow);
    }
  }

  function prunePanes() {
    if (!loaded) return;
    const ids = new Set(flows.map((flow) => flow.id));
    for (const id of [...panes.keys()]) {
      if (!ids.has(id)) closePane(id, { repaint: false });
    }
  }

  function replaceFlow(flow) {
    if (!flow || !flow.id) return;
    const index = flows.findIndex((item) => item.id === flow.id);
    if (index >= 0) flows[index] = flow;
    else flows.push(flow);
    loaded = true;
    const state = panes.get(flow.id);
    if (state) applyFlowToPane(state, flow);
    paint();
  }

  async function runFlow(flow, action) {
    if (busy.has(flow.id)) return;
    busy.set(flow.id, action);
    paint();
    try {
      const out = await ctx.api(action === "start" ? "/flows/start" : "/flows/stop", {
        method: "POST",
        body: { id: flow.id },
      });
      if (!pageActive) return;
      const updated = out && out.flow;
      if (updated) replaceFlow(updated);
      if (action === "start") {
        const state = panes.get(flow.id);
        if (state) resetPaneRun(state);
        flash(`"${flow.name}" iniciado.`, "ok");
      } else {
        for (const state of panes.values()) {
          if (state.id === flow.id) startPanePoll(state);
        }
        flash(`"${flow.name}" parado.`, "ok");
      }
      if (!updated) loadFlows();
    } catch (err) {
      if (!pageActive) return;
      if (err.status === 409) flash("Esse fluxo já está rodando.", "warn");
      else if (err.status === 404) flash("Fluxo não encontrado. Atualizando a lista…", "warn");
      else flash((err && err.message) || "Não foi possível executar a ação.", "bad");
      loadFlows();
    } finally {
      busy.delete(flow.id);
      if (pageActive) paint();
    }
  }

  function confirmDelete(flow) {
    openDialog({
      title: "Excluir fluxo?",
      body: [
        h("p", null, "Excluir ", h("strong", null, flow.name), "?"),
        h("p", { class: "muted" }, "Se estiver rodando, o processo será encerrado. Essa ação não pode ser desfeita."),
      ],
      hint: stepsCount(flow),
      actions: [
        { label: "Cancelar" },
        {
          label: "Excluir",
          danger: true,
          busyLabel: "Excluindo…",
          onClick: async () => {
            try {
              const out = await ctx.api(`/flows?id=${encodeURIComponent(flow.id)}`, { method: "DELETE" });
              if (out && Array.isArray(out.flows)) flows = out.flows;
              else flows = flows.filter((item) => item.id !== flow.id);
              closePane(flow.id, { repaint: false });
              flash(`"${flow.name}" excluído.`, "ok");
              paint();
              return true;
            } catch (err) {
              flash((err && err.message) || "Não foi possível excluir o fluxo.", "bad");
              return false;
            }
          },
        },
      ],
    });
  }

  function newDraftStep() {
    return { key: ++stepSeq, id: null, name: "", cwd: "", command: "", continue_on_error: false };
  }

  function openForm(flow) {
    const editing = !!flow;
    const uid = `ewt-flow-${++formSeq}`;

    const nameInput = h("input", {
      id: `${uid}-name`,
      type: "text",
      maxlength: String(MAX_NAME),
      value: flow ? flow.name : "",
      placeholder: "Ex.: Deploy do site",
      autocomplete: "off",
    });

    const draft = (flow && Array.isArray(flow.steps) ? flow.steps : []).map((step) => ({
      key: ++stepSeq,
      id: step && step.id ? step.id : null,
      name: step && step.name ? String(step.name) : "",
      cwd: step && step.cwd ? String(step.cwd) : "",
      command: step && step.command ? String(step.command) : "",
      continue_on_error: !!(step && step.continue_on_error),
    }));
    if (!draft.length) draft.push(newDraftStep());

    const stepsEl = h("div", { class: "ewt-steps" });
    const stepsCountEl = h("span", { class: "muted small" });
    const errEl = h("div", { class: "ewt-form-err", role: "alert", hidden: true });

    const showErr = (message) => {
      errEl.textContent = message;
      errEl.hidden = false;
    };
    const clearErr = () => {
      errEl.hidden = true;
      errEl.textContent = "";
    };
    nameInput.addEventListener("input", clearErr);

    function renderSteps() {
      fill(stepsEl, ...draft.map((step, index) => stepRow(step, index)));
      stepsCountEl.textContent = `${draft.length} ${draft.length === 1 ? "passo" : "passos"}`;
    }

    function addStep() {
      draft.push(newDraftStep());
      renderSteps();
      const last = stepsEl.lastElementChild;
      const input = last && last.querySelector(".ewt-step-name-input");
      if (input && typeof input.focus === "function") input.focus();
    }

    function moveStep(index, delta) {
      const target = index + delta;
      if (target < 0 || target >= draft.length) return;
      const [step] = draft.splice(index, 1);
      draft.splice(target, 0, step);
      renderSteps();
    }

    function removeStep(index) {
      draft.splice(index, 1);
      renderSteps();
      clearErr();
    }

    function stepRow(step, index) {
      const rowId = `ewt-step-${step.key}`;
      const nameField = h("input", {
        id: `${rowId}-name`,
        type: "text",
        class: "ewt-step-name-input",
        maxlength: String(MAX_STEP_NAME),
        value: step.name,
        placeholder: "Ex.: Instalar dependências",
        autocomplete: "off",
        oninput: (event) => { step.name = event.target.value; clearErr(); },
      });
      const cwdInput = h("input", {
        id: `${rowId}-cwd`,
        type: "text",
        class: "mono",
        value: step.cwd,
        placeholder: "/home/usuario/projeto",
        autocomplete: "off",
        spellcheck: "false",
        oninput: (event) => { step.cwd = event.target.value; clearErr(); },
      });
      const cmdInput = h("textarea", {
        id: `${rowId}-cmd`,
        class: "ewt-code mono",
        rows: "4",
        maxlength: String(MAX_COMMAND),
        placeholder: "npm install",
        spellcheck: "false",
        value: step.command,
        oninput: (event) => { step.command = event.target.value; clearErr(); },
      });

      let selection = { start: cmdInput.value.length, end: cmdInput.value.length };
      let selectionReady = false;
      const rememberSelection = () => {
        if (!selectionReady) return;
        const len = cmdInput.value.length;
        const start = cmdInput.selectionStart == null ? len : Math.min(cmdInput.selectionStart, len);
        const end = cmdInput.selectionEnd == null ? start : Math.min(cmdInput.selectionEnd, len);
        selection = { start, end: Math.max(start, end) };
      };
      cmdInput.addEventListener("focus", () => { selectionReady = true; rememberSelection(); });
      ["select", "keyup", "click", "blur"].forEach((ev) => cmdInput.addEventListener(ev, rememberSelection));

      const insertPath = (path, isFolder) => {
        let value = String(path || "");
        if (isFolder && value !== "/" && !value.endsWith("/")) value += "/";
        const quoted = shellQuote(value);
        const text = cmdInput.value;
        const start = Math.min(selection.start, text.length);
        const end = Math.min(Math.max(start, selection.end), text.length);
        const before = text.slice(0, start);
        const after = text.slice(end);
        const pre = before && !/\s$/.test(before) ? " " : "";
        const post = after && !/^\s/.test(after) ? " " : "";
        const inserted = pre + quoted + post;
        cmdInput.value = before + inserted + after;
        const pos = start + inserted.length;
        cmdInput.focus();
        cmdInput.setSelectionRange(pos, pos);
        selection = { start: pos, end: pos };
        step.command = cmdInput.value;
        clearErr();
      };

      const addFileBtn = h("button", {
        type: "button",
        class: "ewt-ghost",
        title: "Inserir o caminho de um arquivo no comando",
        onclick: () => {
          rememberSelection();
          openBrowse({
            mode: "file",
            title: "Inserir arquivo no comando",
            startPath: step.cwd.trim(),
            onPick: (path) => insertPath(path, false),
          });
        },
      }, "add file");

      const addFolderBtn = h("button", {
        type: "button",
        class: "ewt-ghost",
        title: "Inserir o caminho de uma pasta no comando",
        onclick: () => {
          rememberSelection();
          openBrowse({
            mode: "folder",
            title: "Inserir pasta no comando",
            startPath: step.cwd.trim(),
            onPick: (path) => insertPath(path, true),
          });
        },
      }, "add folder");

      const chooseCwdBtn = h("button", {
        type: "button",
        class: "ewt-choose",
        onclick: () => {
          openBrowse({
            mode: "folder",
            title: "Escolher pasta de trabalho",
            startPath: cwdInput.value.trim(),
            onPick: (path) => {
              cwdInput.value = path;
              step.cwd = path;
              clearErr();
              cwdInput.focus();
            },
          });
        },
      }, "Escolher pasta");

      const upBtn = h("button", {
        type: "button",
        class: "ewt-step-arrow",
        title: "Mover para cima",
        "aria-label": `Mover passo ${index + 1} para cima`,
        disabled: index === 0,
        onclick: () => moveStep(index, -1),
      }, "↑");
      const downBtn = h("button", {
        type: "button",
        class: "ewt-step-arrow",
        title: "Mover para baixo",
        "aria-label": `Mover passo ${index + 1} para baixo`,
        disabled: index === draft.length - 1,
        onclick: () => moveStep(index, 1),
      }, "↓");
      const removeBtn = h("button", {
        type: "button",
        class: "ewt-step-remove danger",
        title: "Remover passo",
        "aria-label": `Remover passo ${index + 1}`,
        onclick: () => removeStep(index),
      }, "Remover");

      return h("div", { class: "ewt-step-edit", "data-step": String(step.key) },
        h("div", { class: "ewt-step-edit-head" },
          h("span", { class: "ewt-step-edit-title" }, `Passo ${index + 1}`),
          h("span", { class: "spacer" }),
          upBtn, downBtn, removeBtn),
        h("div", { class: "ewt-field" },
          h("label", { class: "ewt-field-label", for: `${rowId}-name` }, "Nome do passo"),
          nameField),
        h("div", { class: "ewt-field" },
          h("label", { class: "ewt-field-label", for: `${rowId}-cwd` }, "Pasta de trabalho (cwd)"),
          h("div", { class: "ewt-row" }, cwdInput, chooseCwdBtn)),
        h("div", { class: "ewt-field" },
          h("div", { class: "ewt-field-head" },
            h("label", { class: "ewt-field-label", for: `${rowId}-cmd` }, "Comando"),
            h("div", { class: "ewt-code-tools" }, addFileBtn, addFolderBtn)),
          cmdInput),
        h("label", { class: "ewt-check" },
          h("input", {
            type: "checkbox",
            checked: step.continue_on_error,
            onchange: (event) => { step.continue_on_error = !!event.target.checked; },
          }),
          h("span", null, "Continuar se falhar")));
    }

    const addStepBtn = h("button", {
      type: "button",
      class: "ewt-add-step",
      onclick: addStep,
    }, "+ Adicionar passo");

    function focusStep(index, selector) {
      const step = draft[index];
      if (!step) return;
      const row = stepsEl.querySelector(`[data-step="${step.key}"]`);
      const input = row && row.querySelector(selector);
      if (input && typeof input.focus === "function") input.focus();
    }

    renderSteps();

    const body = h("div", { class: "ewt-form" },
      h("div", { class: "ewt-field" },
        h("label", { class: "ewt-field-label", for: `${uid}-name` }, "Nome do fluxo"),
        nameInput),
      h("div", { class: "ewt-steps-head" },
        h("h3", null, "Passos"),
        stepsCountEl),
      stepsEl,
      addStepBtn,
      errEl);

    openDialog({
      title: editing ? "Editar fluxo" : "Novo fluxo",
      className: "ewt-form-modal",
      body,
      focus: nameInput,
      hint: editing ? "As alterações valem na próxima execução." : "",
      actions: [
        { label: "Cancelar" },
        {
          label: "Salvar",
          primary: true,
          busyLabel: "Salvando…",
          onClick: async () => {
            clearErr();
            const name = nameInput.value.trim();
            if (!name) { showErr("Informe um nome para o fluxo."); nameInput.focus(); return false; }
            if (name.length > MAX_NAME) { showErr(`O nome pode ter no máximo ${MAX_NAME} caracteres.`); nameInput.focus(); return false; }
            if (!draft.length) { showErr("Adicione pelo menos um passo ao fluxo."); return false; }

            const stepsPayload = [];
            for (let i = 0; i < draft.length; i += 1) {
              const step = draft[i];
              const stepName = step.name.trim();
              const cwd = step.cwd.trim();
              const command = step.command;
              if (!stepName) {
                showErr(`Informe o nome do passo ${i + 1}.`);
                focusStep(i, ".ewt-step-name-input");
                return false;
              }
              if (stepName.length > MAX_STEP_NAME) {
                showErr(`O nome do passo ${i + 1} pode ter no máximo ${MAX_STEP_NAME} caracteres.`);
                focusStep(i, ".ewt-step-name-input");
                return false;
              }
              if (!cwd) {
                showErr(`Informe a pasta de trabalho (cwd) do passo ${i + 1}.`);
                focusStep(i, "input.mono");
                return false;
              }
              if (!cwd.startsWith("/")) {
                showErr(`A pasta do passo ${i + 1} precisa ser um caminho absoluto (começa com /).`);
                focusStep(i, "input.mono");
                return false;
              }
              if (!command.trim()) {
                showErr(`Escreva o comando do passo ${i + 1}.`);
                focusStep(i, "textarea");
                return false;
              }
              if (command.length > MAX_COMMAND) {
                showErr(`O comando do passo ${i + 1} pode ter no máximo ${MAX_COMMAND} caracteres.`);
                focusStep(i, "textarea");
                return false;
              }
              const payload = {
                name: stepName,
                cwd,
                command,
                continue_on_error: !!step.continue_on_error,
              };
              if (step.id) payload.id = step.id;
              stepsPayload.push(payload);
            }

            const payload = { name, steps: stepsPayload };
            if (editing) payload.id = flow.id;
            try {
              const out = await ctx.api("/flows", { method: "POST", body: payload });
              if (!pageActive) return false;
              if (out && out.flow) replaceFlow(out.flow);
              else loadFlows();
              flash(editing ? `"${name}" atualizado.` : `"${name}" criado.`, "ok");
              return true;
            } catch (err) {
              showErr((err && err.message) || "Não foi possível salvar o fluxo.");
              return false;
            }
          },
        },
      ],
    });
  }

  function openBrowse({ mode = "folder", title = "Escolher pasta", startPath = "", onPick }) {
    const fileMode = mode === "file";
    let current = null;
    let requestId = 0;
    let close = null;
    let useBtn = null;

    const pathEl = h("code", { class: "ewt-path", title: "" }, "…");
    const listElBrowse = h("div", { class: "ewt-browse-list" });
    const msgEl = h("div", { class: "ewt-browse-msg", hidden: true, role: "alert" });

    const upBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      disabled: true,
      onclick: () => { if (current && current.parent) go(current.parent); },
    }, "↑ Acima");

    const homeBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      onclick: () => go(null),
    }, "Início");

    function entryIsDir(entry) {
      return !!(entry && (entry.dir === true || entry.type === "dir"));
    }

    function renderEntries(entries) {
      const visible = fileMode ? entries : entries.filter(entryIsDir);
      if (!visible.length) {
        fill(listElBrowse, h("div", { class: "ewt-loading" },
          fileMode ? "Nenhum arquivo ou pasta aqui." : "Nenhuma subpasta aqui."));
        return;
      }
      const sorted = [...visible].sort((a, b) => (
        (entryIsDir(b) ? 1 : 0) - (entryIsDir(a) ? 1 : 0)
        || String((a && a.name) || "").localeCompare(String((b && b.name) || ""), "pt-BR")
      ));
      fill(listElBrowse, ...sorted.map((entry) => {
        if (entryIsDir(entry)) {
          return h("button", {
            type: "button",
            class: "ewt-entry is-dir",
            title: `Abrir ${entry.path}`,
            onclick: () => go(entry.path),
          },
          h("span", { class: "ewt-entry-ico", "aria-hidden": "true" }, "📁"),
          h("span", { class: "ewt-entry-name" }, entry.name || entry.path));
        }
        return h("button", {
          type: "button",
          class: "ewt-entry is-file",
          title: `Inserir ${entry.path}`,
          onclick: () => {
            const picked = entry.path;
            if (close) close();
            if (typeof onPick === "function") onPick(picked);
          },
        },
        h("span", { class: "ewt-entry-ico", "aria-hidden": "true" }, "📄"),
        h("span", { class: "ewt-entry-name" }, entry.name || entry.path));
      }));
    }

    async function go(path) {
      const rid = ++requestId;
      current = null;
      upBtn.disabled = true;
      if (useBtn) useBtn.disabled = true;
      msgEl.hidden = true;
      pathEl.textContent = path || "Carregando…";
      pathEl.title = path || "";
      fill(listElBrowse, h("div", { class: "ewt-loading" }, "Carregando…"));
      try {
        const data = await ctx.api(`/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`);
        if (rid !== requestId) return;
        current = data || null;
        if (!current) {
          fill(listElBrowse, h("div", { class: "ewt-loading" }, "Pasta vazia."));
          return;
        }
        pathEl.textContent = current.path || path || "/";
        pathEl.title = current.path || "";
        upBtn.disabled = !current.parent;
        if (useBtn) useBtn.disabled = false;
        renderEntries(Array.isArray(current.entries) ? current.entries : []);
      } catch (err) {
        if (rid !== requestId) return;
        current = null;
        if (useBtn) useBtn.disabled = true;
        msgEl.textContent = (err && err.message) || "Não foi possível abrir esta pasta.";
        msgEl.hidden = false;
        fill(listElBrowse, h("div", { class: "ewt-browse-actions" },
          h("button", { type: "button", onclick: () => go(path) }, "Tentar de novo"),
          h("button", { type: "button", onclick: () => go(null) }, "Ir para o início")));
      }
    }

    const actions = [{ label: "Cancelar" }];
    if (!fileMode) {
      actions.push({
        label: "Usar esta pasta",
        primary: true,
        disabled: true,
        ref: (btn) => { useBtn = btn; },
        onClick: () => {
          if (!current) return false;
          const picked = current.path;
          if (close) close();
          if (typeof onPick === "function") onPick(picked);
          return true;
        },
      });
    }

    close = openDialog({
      title,
      className: "ewt-wide",
      body: h("div", { class: "ewt-browse" },
        h("div", { class: "ewt-browse-bar" }, upBtn, homeBtn, pathEl),
        msgEl,
        listElBrowse),
      focus: homeBtn,
      hint: fileMode
        ? "Clique em uma pasta para navegar e em um arquivo para inserir o caminho."
        : "Navegue até a pasta desejada e clique em “Usar esta pasta”.",
      actions,
      onClose: () => { requestId += 1; },
    });

    go(startPath || null);
  }

  function buildShell() {
    el.replaceChildren(
      h("header", { class: "page-head" },
        h("div", { class: "crumb" }, "EasyWork / Ferramentas"),
        h("div", { class: "row" },
          h("h1", null, "Terminais"),
          h("span", { class: "spacer" }),
          h("button", { type: "button", class: "primary", onclick: () => openForm() }, "Novo fluxo")),
        h("div", { class: "muted" }, "Monte fluxos de passos, execute e acompanhe vários logs ao mesmo tempo.")),
      h("section", { class: "ewt-page" },
        h("div", { class: "ewt-toolbar" },
          summaryEl,
          flashEl,
          h("span", { class: "ewt-toolbar-spacer" }),
          updatedEl),
        connEl,
        listEl),
      dockEl);

    activeUi = {
      dock: dockEl,
      grid: dockGrid,
      count: dockCount,
      hint: dockHint,
      flash,
      paint,
      updateFlow: replaceFlow,
    };
    renderDock();
    mountPanes();
  }

  function stop() {
    pageActive = false;
    if (timer) { clearInterval(timer); timer = null; }
    clearTimeout(flashTimer);
    window.removeEventListener("easywork:route", onRoute);
    window.removeEventListener("pagehide", stop);
    document.removeEventListener("visibilitychange", onVisibility);
    teardownPanes();
    closeAllDialogs();
    activeUi = null;
    activeApi = null;
    if (activeStop === stop) activeStop = null;
  }

  function onRoute(event) {
    const path = event && event.detail ? event.detail.path : "";
    if (path !== "/terminals") stop();
  }

  function onVisibility() {
    if (!document.hidden) loadFlows();
  }

  buildShell();
  paint();

  activeStop = stop;
  window.addEventListener("easywork:route", onRoute);
  window.addEventListener("pagehide", stop);
  document.addEventListener("visibilitychange", onVisibility);

  await loadFlows();
  if (!pageActive || activeStop !== stop) return;
  timer = setInterval(() => {
    if (!document.hidden) loadFlows();
  }, FLOW_POLL_MS);
}
