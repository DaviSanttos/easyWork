// Scripts: lista compacta dos fluxos do modulo Terminais dentro do canvas.
//
// O canvas desenha o cabecalho e a borda; aqui fica so o corpo do bloco. Os
// fluxos continuam morando no backend em /api/m/terminals; o payload do bloco
// guarda apenas o filtro "so fluxos rodando" (a lista e a fonte da verdade).

import { h, api as request, ago, pill } from "/web/ui.js";

const API = "/api/m/terminals";
const CSS_HREF = "/modules/terminals/ui/global.css";
const POLL_MS = 2500;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="scripts-widget"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "scripts-widget";
  document.head.append(link);
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Não foi possível falar com o servidor.";
}

function extractFlows(data) {
  const list = Array.isArray(data) ? data
    : data && Array.isArray(data.flows) ? data.flows : [];
  return list.filter((flow) => flow && typeof flow === "object" && typeof flow.id === "string");
}

function infoOf(run) {
  const status = run && typeof run.status === "string" ? run.status : "";
  if (status === "running") return { key: "running", label: "rodando", tone: "ok", running: true };
  if (status === "success") return { key: "success", label: "sucesso", tone: "ok", running: false };
  if (status === "failed") return { key: "failed", label: "falhou", tone: "bad", running: false };
  if (status === "stopped") return { key: "stopped", label: "parado", tone: "", running: false };
  return { key: status || "idle", label: "parado", tone: "", running: false };
}

function isRunning(flow) {
  return infoOf(flow && flow.run).running;
}

function statusTitle(run, info) {
  const parts = [`Status: ${info.label}`];
  if (run && run.exit_code != null && run.exit_code !== "") parts.push(`código ${run.exit_code}`);
  return parts.join(" · ");
}

function stepsText(flow) {
  const count = flow && Array.isArray(flow.steps) ? flow.steps.length : 0;
  return `${count} ${count === 1 ? "passo" : "passos"}`;
}

function relTime(value) {
  if (value == null || value === "") return "";
  let ms = NaN;
  if (typeof value === "number" && Number.isFinite(value)) {
    // started_at/finished_at do backend sao segundos (float).
    ms = value > 1e12 ? value : value * 1000;
  } else if (typeof value === "string") {
    ms = Date.parse(value);
  }
  if (!Number.isFinite(ms)) return "";
  return ago(new Date(ms).toISOString());
}

function flowMeta(flow) {
  const run = (flow && flow.run) || {};
  const total = flow && Array.isArray(flow.steps) ? flow.steps.length : 0;
  const info = infoOf(run);
  const parts = [stepsText(flow)];
  if (info.running && Number.isInteger(run.step_index) && total > 0) {
    parts.push(`passo ${Math.min(run.step_index + 1, total)}/${total}`);
  }
  const stamp = info.running ? run.started_at : (run.finished_at || run.started_at);
  const rel = relTime(stamp);
  if (rel) parts.push(`há ${rel}`);
  return parts.join(" · ");
}

function build(element, api) {
  ensureCss();
  const payload = element && element.data && element.data.payload ? element.data.payload : {};
  const onlyRunning = payload.onlyRunning === true;

  let alive = true;
  let loaded = false;
  let flows = [];
  let error = "";
  let timer = 0;
  let inFlight = false;
  let order = "";
  const busy = new Set();
  const rows = new Map();

  // -- cabecalho -----------------------------------------------------------

  const count = h("span", { class: "sw-count", "aria-live": "polite" });
  const head = h("div", { class: "sw-head" },
    h("div", { class: "sw-headline" },
      h("span", { class: "sw-title" }, "Scripts"),
      count),
    h("a", { class: "sw-open", href: "/scripts", "data-link": "" }, "Abrir Scripts"));

  // -- estados -------------------------------------------------------------

  const loading = h("div", { class: "sw-note" }, "Carregando scripts…");
  const emptyTitle = h("p");
  const emptyLink = h("a", { class: "sw-link", href: "/scripts", "data-link": "" }, "Abrir Scripts");
  const clearFilter = h("button", {
    class: "sw-btn sw-clear",
    type: "button",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      api.update({ onlyRunning: false }, { rerender: true, history: true });
    },
  }, "Mostrar todos");
  const empty = h("div", { class: "sw-note sw-empty" }, emptyTitle, emptyLink, clearFilter);
  const errorTextEl = h("p", { class: "sw-error-text" });
  const retry = h("button", {
    class: "sw-btn sw-retry",
    type: "button",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      loadFlows(true);
    },
  }, "Tentar de novo");
  const errorBox = h("div", { class: "sw-note sw-error", role: "alert" }, errorTextEl, retry);
  const staleText = h("span", null, "Sem conexão. Mostrando a última atualização.");
  const staleRetry = h("button", {
    class: "sw-link sw-stale-retry",
    type: "button",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      loadFlows(true);
    },
  }, "Tentar de novo");
  const stale = h("div", { class: "sw-stale", role: "status" }, staleText, staleRetry);
  const list = h("div", { class: "sw-list", role: "list" });
  const body = h("div", { class: "sw-body" }, stale, list, loading, empty, errorBox);
  const root = h("div", { class: "sw-root", role: "region", "aria-label": "Scripts" }, head, body);

  // -- linhas --------------------------------------------------------------

  function makeRow(flow) {
    const name = h("a", {
      class: "sw-name",
      href: "/scripts",
      "data-link": "",
      title: flow.name || "",
    });
    const meta = h("span", { class: "sw-meta" });
    const main = h("div", { class: "sw-main" }, name, meta);
    const status = pill("parado", "");
    status.classList.add("sw-pill");
    const runBtn = h("button", { class: "sw-btn sw-run", type: "button" }, "Executar");
    const stopBtn = h("button", { class: "sw-btn sw-stop", type: "button" }, "Parar");
    const actions = h("div", { class: "sw-actions" }, status, runBtn, stopBtn);
    const rootRow = h("div", { class: "sw-row", role: "listitem" }, main, actions);

    const row = { root: rootRow, name, meta, status, runBtn, stopBtn, flow };
    runBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      act(row, "start");
    });
    stopBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      act(row, "stop");
    });
    return row;
  }

  function updateRow(row, flow) {
    row.flow = flow;
    const name = flow.name || "Script sem nome";
    const info = infoOf(flow.run);
    const total = Array.isArray(flow.steps) ? flow.steps.length : 0;
    const blocked = busy.has(flow.id);

    row.name.textContent = name;
    row.name.title = name;
    row.meta.textContent = flowMeta(flow);
    row.status.textContent = info.label;
    row.status.className = `pill sw-pill ${info.tone}`.trim();
    row.status.title = statusTitle(flow.run, info);
    row.runBtn.disabled = info.running || blocked || total === 0;
    row.stopBtn.disabled = !info.running || blocked;
    row.runBtn.title = info.running ? "Este script já está rodando"
      : total === 0 ? "Este script não tem passos" : `Executar ${name}`;
    row.stopBtn.title = info.running ? `Parar ${name}` : "Este script não está rodando";
    row.runBtn.setAttribute("aria-label", `Executar ${name}`);
    row.stopBtn.setAttribute("aria-label", `Parar ${name}`);
    row.root.classList.toggle("is-running", info.running);
    row.root.dataset.status = info.key;
  }

  function visibleFlows() {
    return onlyRunning ? flows.filter(isRunning) : flows;
  }

  function syncList() {
    const shown = visibleFlows();
    const nextOrder = shown.map((flow) => flow.id).join("|");
    if (nextOrder === order) return;
    order = nextOrder;
    list.replaceChildren(...shown.map((flow) => rows.get(flow.id).root));
  }

  function syncRows() {
    const seen = new Set();
    for (const flow of flows) {
      seen.add(flow.id);
      let row = rows.get(flow.id);
      if (!row) {
        row = makeRow(flow);
        rows.set(flow.id, row);
      }
      updateRow(row, flow);
    }
    for (const [id, row] of [...rows]) {
      if (seen.has(id)) continue;
      row.root.remove();
      rows.delete(id);
    }
    syncList();
  }

  function renderState() {
    const shown = visibleFlows();
    const showList = shown.length > 0;
    const showError = !showList && !!error;
    const showEmpty = !showList && !error && loaded;
    const showLoading = !showList && !error && !loaded;
    list.hidden = !showList;
    errorBox.hidden = !showError;
    empty.hidden = !showEmpty;
    loading.hidden = !showLoading;
    stale.hidden = !(showList && !!error);
    if (showError) errorTextEl.textContent = error;
    if (showEmpty) {
      const filtered = onlyRunning && flows.length > 0;
      emptyTitle.textContent = filtered ? "Nenhum fluxo rodando." : "Nenhum script ainda.";
      emptyLink.hidden = filtered;
      clearFilter.hidden = !filtered;
    }
    if (!showList) count.textContent = "";
    else if (onlyRunning) count.textContent = `${shown.length} de ${flows.length} rodando`;
    else count.textContent = `${flows.length} ${flows.length === 1 ? "script" : "scripts"}`;
  }

  function applyFlows(next) {
    flows = next;
    loaded = true;
    error = "";
    syncRows();
    renderState();
  }

  function applyOne(flow) {
    if (!flow || typeof flow.id !== "string") return;
    const index = flows.findIndex((item) => item.id === flow.id);
    if (index < 0) return;
    flows[index] = flow;
    const row = rows.get(flow.id);
    if (row) updateRow(row, flow);
    syncList();
    renderState();
  }

  async function loadFlows(manual = false) {
    if (!alive) return;
    if (manual) {
      error = "";
      renderState();
    }
    if (inFlight) return;
    inFlight = true;
    try {
      const data = await request(`${API}/flows`);
      if (!alive) return;
      applyFlows(extractFlows(data));
    } catch (err) {
      if (!alive) return;
      error = errorText(err);
      renderState();
    } finally {
      inFlight = false;
    }
  }

  async function act(row, kind) {
    const flow = row.flow;
    if (!alive || !flow || busy.has(flow.id)) return;
    busy.add(flow.id);
    updateRow(row, flow);
    try {
      const data = await request(`${API}/flows/${kind}`, {
        method: "POST",
        body: { id: flow.id },
      });
      if (!alive) return;
      const fresh = data && data.flow;
      if (fresh) applyOne(fresh);
      else pollSoon(0);
      if (kind === "start") api.toast(`Executando "${flow.name || "script"}".`);
    } catch (err) {
      if (!alive) return;
      if (err && err.status === 409) api.toast("Este script já está rodando.");
      else api.toast(errorText(err));
      pollSoon(0);
    } finally {
      busy.delete(flow.id);
      if (alive) {
        updateRow(row, row.flow);
        pollSoon(0);
      }
    }
  }

  // -- poll ----------------------------------------------------------------

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function pollSoon(delay = POLL_MS) {
    clearTimer();
    if (!alive || document.visibilityState === "hidden") return;
    timer = setTimeout(async () => {
      timer = 0;
      await loadFlows(false);
      if (alive) pollSoon(POLL_MS);
    }, delay);
  }

  function onVisibility() {
    if (!alive) return;
    if (document.visibilityState === "hidden") clearTimer();
    else pollSoon(0);
  }

  document.addEventListener("visibilitychange", onVisibility);

  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    api.select();
  });
  // Teclas e roda ficam com o widget (nao com atalhos/zoom do canvas).
  root.addEventListener("keydown", (e) => e.stopPropagation());
  root.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  api.onCleanup(() => {
    alive = false;
    clearTimer();
    document.removeEventListener("visibilitychange", onVisibility);
    rows.clear();
    flows = [];
  });

  renderState();
  loadFlows(false);
  pollSoon(POLL_MS);

  return root;
}

function normalize(payload) {
  return { onlyRunning: !!(payload && payload.onlyRunning === true) };
}

// Inspetor: filtra a lista para os fluxos que estao rodando agora.
function inspector(element, api) {
  const payload = element && element.data && element.data.payload ? element.data.payload : {};
  const only = payload.onlyRunning === true;
  const toggle = h("button", {
    type: "button",
    class: "cv-switch-row",
    role: "switch",
    "aria-checked": only ? "true" : "false",
    "data-focus": "ext:scripts-running",
    onclick: () => api.update({ onlyRunning: !only }, { rerender: true, history: true }),
  }, h("span", null, "Só fluxos rodando"), h("i", { class: "cv-switch", "aria-hidden": "true" }));

  return [
    h("section", { class: "cv-insp-section" },
      h("h3", { class: "cv-insp-label" }, "Scripts"),
      h("div", { class: "cv-group" }, toggle)),
  ];
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["scripts"] = {
  label: "Scripts",
  color: "#6fcf97",
  icon: "terminal",
  w: 480,
  h: 380,
  group: "Ferramentas",
  defaults: () => ({ onlyRunning: false }),
  normalize,
  build,
  inspector,
  onRemove: () => {},
};
