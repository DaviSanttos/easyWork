// DO Apps no canvas: três janelas que compartilham a API do módulo.
//
// - "do-apps": favoritos ou lista completa, com escopo configurável.
// - "do-apps-logs": log de um app/deployment/tipo, colorido e com auto-refresh.
// - "do-apps-stats": contadores e gráfico de barras do parque de apps.
//
// O canvas desenha cabeçalho/borda e chama build(element, api). Aqui só vive o
// corpo. Sem innerHTML: todo o DOM nasce dos helpers de /web/ui.js. Os timers
// são registrados em api.onCleanup e nenhum deles sobrevive à remoção do bloco.

import { h, api as request, ago, pill } from "/web/ui.js";
import { ansiRunNode, parseAnsiLines, stripAnsi } from "./ansi.js";

const API = "/api/m/do-apps";
const CSS_HREF = "/modules/do-apps/ui/global.css";
const DEFAULT_REFRESH = 20;
const MIN_REFRESH = 8;
const MAX_APPS = 12;
const LOG_POLL_MS = 2500;
const LOG_MAX_LINES = 4000;
const LOG_ERROR_RE = /(error|failed|exception|traceback)/i;
const LOG_TYPES = [["BUILD", "Build"], ["DEPLOY", "Deploy"], ["RUN", "Run"]];
const LOG_RUNNING = new Set(["BUILDING", "DEPLOYING", "INITIALIZING"]);
const LOG_TYPE_LABEL = new Map(LOG_TYPES);
const AUTO_PICKED_APP = new WeakMap();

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
  SUPERSEDED: ["", "substituído"],
};

function ensureCss() {
  if (document.querySelector('link[data-ew-css="do-apps-widget"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "do-apps-widget";
  document.head.append(link);
}

function payloadOf(element) {
  const raw = element && element.data && element.data.payload;
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

function normalizeScope(value, fallback = "favorites") {
  const scope = String(value || "").toLowerCase();
  if (scope === "all" || scope === "favorites") return scope;
  return fallback;
}

function normalizeType(value) {
  const type = String(value || "").trim().toUpperCase();
  return LOG_TYPE_LABEL.has(type) ? type : "BUILD";
}

function normalizeAppId(value) {
  return typeof value === "string" ? value.trim().slice(0, 80) : "";
}

function normalizeDeploymentId(value) {
  return typeof value === "string" ? value.trim().slice(0, 80) : "";
}

function normalizeRefresh(value, fallback = true) {
  return typeof value === "boolean" ? value : fallback;
}

function shortId(value) {
  const text = String(value || "");
  return text ? text.slice(0, 8) : "";
}

function phaseOf(phase) {
  const key = String(phase || "").toUpperCase();
  if (PHASE[key]) return PHASE[key];
  if (key.startsWith("PENDING_")) return ["warn", key.slice(8).toLowerCase()];
  return ["", key ? key.toLowerCase() : "?"];
}

function phasePill(phase) {
  const [tone, label] = phaseOf(phase);
  return pill(label, tone);
}

function currentDeployment(app) {
  if (!app || typeof app !== "object") return null;
  return app.current || app.active || null;
}

function isBuilding(app) {
  const phase = String((app && app.phase) || "").toUpperCase();
  return !!(app && app.building) || LOG_RUNNING.has(phase) || phase.startsWith("PENDING_");
}

function isFailed(app) {
  const phase = String((app && app.phase) || "").toUpperCase();
  return !!(app && app.failed) || phase === "FAILED" || phase === "ERROR";
}

function isActive(app) {
  return String((app && app.phase) || "").toUpperCase() === "ACTIVE";
}

function progressText(dep) {
  if (!dep) return "";
  const parts = [];
  if (dep.progress_done != null && dep.progress_total != null) {
    parts.push(`${dep.progress_done}/${dep.progress_total} passos`);
  }
  if (dep.step) parts.push(String(dep.step));
  if (!parts.length && dep.cause) parts.push(String(dep.cause));
  return parts.join(" · ");
}

function shortCommit(dep) {
  const sha = dep && dep.commit_sha;
  if (!sha) return "";
  return String(sha).slice(0, 7);
}

function relAgo(value) {
  if (!value) return "";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  return `há ${ago(new Date(ms).toISOString())}`;
}

function updatedText(app, dep) {
  const value = (dep && dep.updated_at) || (app && app.updated_at);
  return relAgo(value);
}

function errorMessage(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Não foi possível falar com o servidor local.";
}

function isTokenError(err, configured) {
  if (configured === false) return true;
  return !!(err && err.code === "missing_token");
}

function wireRoot(root, api) {
  root.addEventListener("pointerdown", (event) => {
    // Só o botão esquerdo seleciona. O direito precisa borbulhar para o pan.
    if (event.button !== 0) return;
    event.stopPropagation();
    if (api && typeof api.select === "function") api.select();
  });
  root.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });
}

function refreshButton(onClick) {
  return h("button", {
    type: "button",
    class: "do-apps-btn do-apps-refresh",
    title: "Atualizar agora",
    onclick: (event) => {
      event.preventDefault();
      event.stopPropagation();
      onClick();
    },
  }, "Atualizar");
}

function openLink(path, text, title) {
  return h("a", { class: "do-apps-open", href: path, "data-link": "", title: title || text }, text);
}

function inspSection(label, ...rows) {
  return h("section", { class: "cv-insp-section do-apps-insp" },
    label ? h("h3", { class: "cv-insp-label" }, label) : null,
    h("div", { class: "cv-group" }, ...rows));
}

function inspField(label, control) {
  return h("label", { class: "cv-field do-apps-field" },
    h("span", null, label),
    control);
}

function inspNote(text) {
  return h("p", { class: "do-apps-insp-note" }, text || "");
}

function setSelectOptions(select, options, value) {
  const list = Array.isArray(options) ? options : [];
  select.replaceChildren(...list.map((item) => h("option", {
    value: item.value,
    disabled: item.disabled === true,
  }, item.label)));
  const hasValue = list.some((item) => item.value === value);
  select.value = hasValue ? value : (list[0] ? list[0].value : "");
}

function makeSelect(options, value, onChange, ariaLabel) {
  const select = h("select", {
    class: "do-apps-select",
    "aria-label": ariaLabel,
    onchange: (event) => onChange(event.target.value),
  });
  setSelectOptions(select, options, value);
  return select;
}

function switchRow(label, checked, onChange) {
  return h("button", {
    type: "button",
    class: "cv-switch-row",
    role: "switch",
    "aria-checked": checked ? "true" : "false",
    onclick: () => onChange(!checked),
  }, h("span", null, label), h("i", { class: "cv-switch", "aria-hidden": "true" }));
}

// ---------------------------------------------------------------------------
// DO Apps · Favoritos / Todos
// ---------------------------------------------------------------------------

function appRow(app, scope) {
  const dep = currentDeployment(app);
  const progress = progressText(dep);
  const commit = shortCommit(dep);
  const when = updatedText(app, dep);
  const name = String((app && app.name) || (app && app.id) || "App");
  const classes = ["do-apps-row"];
  if (isBuilding(app)) classes.push("is-building");
  if (isFailed(app)) classes.push("is-failed");

  const row = h("li", { class: classes.join(" "), "data-app-id": (app && app.id) || "" },
    h("div", { class: "do-apps-row-top" },
      h("a", {
        class: "do-apps-name",
        href: "/do-apps",
        "data-link": "",
        title: "Abrir DO Apps",
      }, name),
      phasePill(app && app.phase)),
    progress ? h("div", { class: "do-apps-progress", title: progress }, progress) : null,
    h("div", { class: "do-apps-foot" },
      commit
        ? h("span", {
          class: "do-apps-commit",
          title: (dep && dep.commit_message) || commit,
        }, `commit ${commit}`)
        : h("span", { class: "do-apps-commit" }),
      when ? h("span", { class: "do-apps-when" }, when) : null));

  if (scope === "all") row.dataset.scope = "all";
  return row;
}

function orderForAll(apps) {
  return [...apps].sort((a, b) => {
    const pa = isBuilding(a) || isFailed(a) ? 0 : 1;
    const pb = isBuilding(b) || isFailed(b) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const na = String((a && a.name) || (a && a.id) || "").toLowerCase();
    const nb = String((b && b.name) || (b && b.id) || "").toLowerCase();
    return na.localeCompare(nb);
  });
}

function buildApps(element, api) {
  ensureCss();

  const payload = payloadOf(element);
  const scope = normalizeScope(payload.scope);
  const autoRefresh = normalizeRefresh(payload.refresh, true);

  let apps = [];
  let total = 0;
  let configured = true;
  let refreshSec = DEFAULT_REFRESH;
  let loading = true;
  let error = null;
  let timer = 0;
  let inFlight = false;
  let alive = true;

  const stateText = h("span", { class: "do-apps-state", "aria-live": "polite" }, "carregando…");
  const scopeTag = h("span", { class: "do-apps-scope" }, scope === "all" ? "todos" : "favoritos");
  const head = h("div", { class: "do-apps-head" },
    h("span", { class: "do-apps-brand" }, "DO Apps"),
    scopeTag,
    stateText,
    refreshButton(() => load({ quiet: false })),
    openLink("/do-apps", "Abrir", "Abrir DO Apps"));
  const stateBox = h("div", { class: "do-apps-statebox" });
  const list = h("ul", { class: "do-apps-list", role: "list" });
  const body = h("div", { class: "do-apps-body" }, stateBox, list);
  const root = h("div", {
    class: "cv-ext-do-apps do-apps-widget",
    role: "region",
    "aria-label": scope === "all" ? "DO Apps · todos" : "DO Apps · favoritos",
  }, head, body);

  let shown = [];

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function schedule() {
    clearTimer();
    if (!alive || !autoRefresh || !refreshSec) return;
    timer = setTimeout(tick, refreshSec * 1000);
  }

  function tick() {
    timer = 0;
    if (!alive) return;
    if (!root.isConnected || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      schedule();
      return;
    }
    load({ quiet: true });
  }

  function summary() {
    if (!configured) return "sem token";
    if (loading && !apps.length) return "carregando…";
    if (error && !apps.length) return "sem conexão";
    if (!apps.length) return scope === "all" ? "nenhum app" : "sem favoritos";
    const count = total || apps.length;
    const parts = [];
    if (scope === "all" && shown.length < count) parts.push(`${shown.length} de ${count} apps`);
    else parts.push(`${count} ${count === 1 ? "app" : "apps"}`);
    const building = apps.filter(isBuilding).length;
    const failed = apps.filter(isFailed).length;
    if (building) parts.push(`${building} em andamento`);
    if (failed) parts.push(`${failed} com falha`);
    if (error) parts.push("sem conexão");
    return parts.join(" · ");
  }

  function paintState(node) {
    list.hidden = true;
    stateBox.hidden = false;
    stateBox.replaceChildren(node);
  }

  function paintList() {
    stateBox.hidden = true;
    stateBox.replaceChildren();
    list.hidden = false;
    const rows = shown.map((app) => appRow(app, scope));
    if (scope === "all" && total > shown.length) {
      rows.push(h("li", { class: "do-apps-more" },
        h("span", null, `${shown.length} de ${total} apps`),
        h("a", { href: "/do-apps", "data-link": "" }, "ver todos")));
    }
    list.replaceChildren(...rows);
  }

  function loadingView() {
    const rows = [0, 1, 2].map(() => h("span", { class: "do-apps-skel" }));
    return h("div", { class: "do-apps-loading", "aria-label": "Carregando apps" }, ...rows);
  }

  function emptyView() {
    const token = !configured;
    return h("div", { class: "do-apps-panel" },
      h("p", { class: "do-apps-msg" }, token
        ? "Token da DigitalOcean não configurado."
        : scope === "all"
          ? "Nenhum app encontrado."
          : "Nenhum favorito. Favorite apps na aba DO Apps."),
      h("div", { class: "do-apps-actions" },
        h("a", {
          class: "do-apps-cta",
          href: token ? "/modules/do-apps" : "/do-apps",
          "data-link": "",
        }, token ? "Configurar" : "Abrir DO Apps")));
  }

  function errorView() {
    const token = isTokenError(error, configured);
    return h("div", { class: "do-apps-panel do-apps-error" },
      h("p", { class: "do-apps-msg" }, token
        ? "Token da DigitalOcean não configurado."
        : errorMessage(error)),
      h("div", { class: "do-apps-actions" },
        h("button", {
          type: "button",
          class: "do-apps-btn",
          onclick: () => load({ quiet: false }),
        }, "Tentar de novo"),
        h("a", {
          class: "do-apps-cta",
          href: token ? "/modules/do-apps" : "/do-apps",
          "data-link": "",
        }, token ? "Configurar" : "Abrir DO Apps")));
  }

  function render() {
    stateText.textContent = summary();
    if (loading && !apps.length) {
      paintState(loadingView());
      return;
    }
    if (error && !apps.length) {
      paintState(errorView());
      return;
    }
    if (!apps.length) {
      paintState(emptyView());
      return;
    }
    paintList();
  }

  function applyRefresh(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      refreshSec = DEFAULT_REFRESH;
      return;
    }
    refreshSec = n > 0 ? Math.max(MIN_REFRESH, Math.floor(n)) : 0;
  }

  async function load({ quiet = false } = {}) {
    if (!alive || inFlight) return;
    inFlight = true;
    if (!quiet) {
      error = null;
      loading = true;
      render();
    }

    const [statusRes, appsRes] = await Promise.allSettled([
      request(`${API}/status`),
      request(`${API}/apps?scope=${scope}`),
    ]);

    if (!alive) {
      inFlight = false;
      return;
    }

    if (statusRes.status === "fulfilled" && statusRes.value && typeof statusRes.value === "object") {
      configured = statusRes.value.configured !== false;
      applyRefresh(statusRes.value.refresh_sec);
    }

    if (appsRes.status === "fulfilled") {
      const data = appsRes.value || {};
      const rows = Array.isArray(data.apps) ? data.apps : [];
      apps = scope === "all" ? orderForAll(rows) : rows;
      total = scope === "all" && Number.isFinite(Number(data.total))
        ? Number(data.total)
        : apps.length;
      error = null;
    } else {
      error = appsRes.reason || new Error("Não foi possível carregar os apps.");
      if (error && error.code === "missing_token") configured = false;
    }

    shown = scope === "all" ? apps.slice(0, MAX_APPS) : apps;
    loading = false;
    inFlight = false;
    render();
    schedule();
  }

  function onVisibility() {
    if (!alive || typeof document === "undefined") return;
    if (document.visibilityState !== "visible" || !root.isConnected) return;
    load({ quiet: true });
  }

  wireRoot(root, api);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (api && typeof api.onCleanup === "function") {
    api.onCleanup(() => {
      alive = false;
      inFlight = false;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    });
  }

  render();
  load({ quiet: false });
  return root;
}

// ---------------------------------------------------------------------------
// DO Apps · Logs
// ---------------------------------------------------------------------------

function logDepLabel(dep) {
  if (!dep) return "deployment";
  const parts = [String(dep.phase || "?").toLowerCase()];
  if (dep.commit_sha) parts.push(String(dep.commit_sha).slice(0, 7));
  if (dep.created_at) {
    const date = new Date(dep.created_at);
    if (!Number.isNaN(date.getTime())) {
      const p = (n) => String(n).padStart(2, "0");
      parts.push(`${p(date.getDate())}/${p(date.getMonth() + 1)} ${p(date.getHours())}:${p(date.getMinutes())}`);
    }
  }
  return parts.filter(Boolean).join(" · ");
}

function normalizeDeps(items) {
  const out = [];
  const seen = new Set();
  for (const dep of Array.isArray(items) ? items : []) {
    if (!dep || !dep.id || seen.has(dep.id)) continue;
    out.push(dep);
    seen.add(dep.id);
  }
  return out;
}

function appCurrentId(app) {
  if (!app || typeof app !== "object") return "";
  const dep = app.current || app.active;
  return dep && dep.id ? String(dep.id) : "";
}

function fallbackCopy(text) {
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-1000px";
    area.style.opacity = "0";
    document.body.append(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

function logClock(iso) {
  const date = iso ? new Date(iso) : null;
  if (!date || Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function freshLogStatus(iso) {
  if (!iso) return "—";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "—";
  const secs = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (secs < 10) return "atualizado agora";
  if (secs < 60) return `atualizado há ${secs} s`;
  return `atualizado há ${ago(new Date(ms).toISOString())}`;
}

function logsSkeleton() {
  return h("div", { class: "do-logs-skel", "aria-hidden": "true" },
    h("span", { class: "w80" }), h("span", { class: "w60" }), h("span", { class: "w70" }),
    h("span", { class: "w40" }), h("span", { class: "w90" }), h("span", { class: "w50" }));
}

function buildLogs(element, api) {
  ensureCss();

  const payload = payloadOf(element);
  const appId = normalizeAppId(payload.app);
  const deploymentId = normalizeDeploymentId(payload.deployment);
  const type = normalizeType(payload.type);
  const autoRefresh = normalizeRefresh(payload.refresh, true);
  const typeText = LOG_TYPE_LABEL.get(type) || type;

  let data = null;
  let loading = true;
  let error = null;
  let configured = true;
  let refreshSec = DEFAULT_REFRESH;
  let timer = 0;
  let copyTimer = 0;
  let inFlight = false;
  let alive = true;
  let loadToken = 0;
  let lineCount = 0;
  let statusTask = null;
  let scrollToBottom = true;

  const stateText = h("span", { class: "do-apps-state", "aria-live": "polite" }, "configurando…");
  const head = h("div", { class: "do-apps-head" },
    h("span", { class: "do-apps-brand" }, "DO Apps · Logs"),
    stateText,
    openLink("/do-apps", "Abrir", "Abrir DO Apps"));

  const meta = h("span", { class: "do-logs-meta" });
  const refreshBtn = h("button", {
    type: "button",
    class: "do-apps-btn",
    title: "Atualizar o log agora",
    onclick: () => load({ quiet: false, keepScroll: true }),
  }, "Atualizar");
  const copyBtn = h("button", {
    type: "button",
    class: "do-apps-btn",
    title: "Copiar o log sem cores",
    onclick: () => copyLogs(),
  }, "Copiar");
  const tools = h("div", { class: "do-logs-tools" },
    pill(typeText, "accent"),
    meta,
    refreshBtn,
    copyBtn);

  const liveEl = h("span", { class: "do-logs-live" });
  const updatedEl = h("span", { class: "do-logs-updated" });
  const countEl = h("span", { class: "do-logs-count" });
  const truncEl = h("span", { class: "do-logs-trunc", hidden: true });
  const status = h("div", { class: "do-logs-status", role: "status", "aria-live": "polite" },
    liveEl, updatedEl, countEl, truncEl);

  const pre = h("pre", { class: "do-logs-pre", tabindex: "0", "aria-label": "Conteúdo do log" });
  const body = h("div", { class: "do-logs-body" });
  const root = h("div", {
    class: "cv-ext-do-apps do-logs-widget",
    role: "region",
    "aria-label": "DO Apps · Logs",
  }, head, tools, status, body);

  pre.addEventListener("scroll", () => {
    if (!alive) return;
    scrollToBottom = pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 24;
  });

  meta.textContent = [
    appId ? `app ${shortId(appId)}` : "sem app",
    deploymentId ? `dep ${shortId(deploymentId)}` : "sem deployment",
  ].join(" · ");

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function hasTarget() {
    return !!appId && !!deploymentId;
  }

  function shouldPoll() {
    if (!alive || !autoRefresh || !hasTarget()) return false;
    if (type === "RUN") return true;
    return !!(data && data.live);
  }

  function schedule() {
    clearTimer();
    if (!shouldPoll()) return;
    const delay = type === "RUN" || (data && data.live) ? LOG_POLL_MS : refreshSec * 1000;
    timer = setTimeout(tick, delay);
  }

  function tick() {
    timer = 0;
    if (!alive) return;
    if (!root.isConnected || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      schedule();
      return;
    }
    load({ quiet: true, keepScroll: true });
  }

  function summary() {
    if (!appId) return "configure o app";
    if (!deploymentId) return "configure o deployment";
    if (loading && !data) return "carregando…";
    if (error && !data) return isTokenError(error, configured) ? "sem token" : "sem conexão";
    if (data && data.live) return error ? `${typeText} · ao vivo · sem conexão` : `${typeText} · ao vivo`;
    if (data) {
      const base = `${typeText} · ${lineCount} ${lineCount === 1 ? "linha" : "linhas"}`;
      return error ? `${base} · sem conexão` : base;
    }
    return `${typeText} · sem dados`;
  }

  function paintStatusPending() {
    liveEl.classList.remove("is-live");
    liveEl.replaceChildren();
    updatedEl.textContent = "carregando…";
    updatedEl.removeAttribute("title");
    countEl.textContent = "—";
    truncEl.hidden = true;
    truncEl.removeAttribute("title");
  }

  function paintStatusIdle() {
    liveEl.classList.remove("is-live");
    liveEl.replaceChildren();
    updatedEl.textContent = "—";
    updatedEl.removeAttribute("title");
    countEl.textContent = "—";
    truncEl.hidden = true;
    truncEl.removeAttribute("title");
  }

  function paintStatus(payload, lines, linesTruncated) {
    const live = !!payload?.live;
    liveEl.classList.toggle("is-live", live);
    liveEl.replaceChildren();
    if (live) {
      liveEl.append(h("span", { class: "do-logs-dot", "aria-hidden": "true" }), "ao vivo");
    }

    updatedEl.textContent = freshLogStatus(payload?.fetched_at);
    const clock = logClock(payload?.fetched_at);
    if (clock) updatedEl.title = `Última leitura às ${clock}`;
    else updatedEl.removeAttribute("title");

    countEl.textContent = lines > 0 ? `${lines} ${lines === 1 ? "linha" : "linhas"}` : "sem linhas";

    if (payload?.truncated) {
      truncEl.hidden = false;
      truncEl.textContent = "histórico truncado";
      truncEl.title = "O backend omitiu o início do histórico.";
    } else if (linesTruncated) {
      truncEl.hidden = false;
      truncEl.textContent = `últimas ${LOG_MAX_LINES} linhas`;
      truncEl.title = "O widget mostra apenas o final do log para continuar leve.";
    } else {
      truncEl.hidden = true;
      truncEl.removeAttribute("title");
    }
  }

  function updateTools() {
    refreshBtn.disabled = loading || inFlight || !hasTarget();
    copyBtn.disabled = !data || !data.content;
  }

  function paintPanel(node) {
    body.replaceChildren(node);
  }

  function missingView() {
    return h("div", { class: "do-apps-panel do-logs-panel" },
      h("p", { class: "do-apps-msg" }, "Escolha um app/deployment no inspetor"),
      h("p", { class: "do-apps-msg do-apps-msg-sub" },
        "Selecione o app, o deployment e o tipo de log (Build, Deploy ou Run)."),
      h("div", { class: "do-apps-actions" },
        openLink("/do-apps", "Abrir DO Apps", "Abrir DO Apps")));
  }

  function emptyView() {
    return h("div", { class: "do-apps-panel do-logs-panel" },
      h("p", { class: "do-apps-msg" }, `Sem logs de ${typeText} para este deployment.`),
      h("div", { class: "do-apps-actions" },
        h("button", { type: "button", class: "do-apps-btn", onclick: () => load({ quiet: false }) }, "Tentar de novo"),
        openLink("/do-apps", "Abrir DO Apps")));
  }

  function errorView(err) {
    const token = isTokenError(err, configured);
    return h("div", { class: "do-apps-panel do-apps-error" },
      h("p", { class: "do-apps-msg" }, token
        ? "Token da DigitalOcean não configurado."
        : errorMessage(err)),
      h("div", { class: "do-apps-actions" },
        h("button", { type: "button", class: "do-apps-btn", onclick: () => load({ quiet: false }) }, "Tentar de novo"),
        openLink(token ? "/modules/do-apps" : "/do-apps", token ? "Configurar" : "Abrir DO Apps")));
  }

  function renderLog(payload) {
    const raw = typeof payload?.content === "string" ? payload.content : "";
    const text = raw.endsWith("\n") ? raw.slice(0, -1) : raw;
    const allLines = text ? text.split("\n") : [];
    lineCount = allLines.length;
    const linesTruncated = allLines.length > LOG_MAX_LINES;
    const visibleText = linesTruncated ? allLines.slice(-LOG_MAX_LINES).join("\n") : text;

    if (!visibleText.trim()) {
      paintPanel(emptyView());
      paintStatus(payload, 0, false);
      updateTools();
      return;
    }

    const nearBottom = scrollToBottom
      || pre.scrollTop + pre.clientHeight >= pre.scrollHeight - 32;

    if (body.firstChild !== pre) body.replaceChildren(pre);

    const frag = document.createDocumentFragment();
    const parsed = parseAnsiLines(visibleText);
    for (const runs of parsed) {
      const row = document.createElement("span");
      row.className = "do-logs-line";
      const plain = runs.map((run) => run.text).join("");
      const colored = runs.some((run) => {
        const style = run.style || {};
        return style.fg || style.bg || style.inverse || style.bold;
      });
      if (!colored && LOG_ERROR_RE.test(plain)) row.classList.add("do-logs-err");
      if (!runs.length) {
        row.textContent = " ";
      } else {
        for (const run of runs) row.append(ansiRunNode(run));
      }
      frag.append(row);
    }
    pre.replaceChildren(frag);

    if (nearBottom) pre.scrollTop = pre.scrollHeight;
    scrollToBottom = nearBottom;
    paintStatus(payload, lineCount, linesTruncated);
    updateTools();
  }

  async function ensureStatus() {
    if (!statusTask) {
      statusTask = request(`${API}/status`).then((status) => {
        if (!alive) return;
        if (status && typeof status === "object") {
          configured = status.configured !== false;
          const n = Number(status.refresh_sec);
          if (Number.isFinite(n)) refreshSec = n > 0 ? Math.max(MIN_REFRESH, Math.floor(n)) : 0;
        }
      }).catch(() => {
        statusTask = null;
      });
    }
    await statusTask;
  }

  async function load({ quiet = false, keepScroll = false } = {}) {
    if (!alive) return;
    if (!hasTarget()) {
      data = null;
      loading = false;
      error = null;
      lineCount = 0;
      paintPanel(missingView());
      paintStatusIdle();
      updateTools();
      schedule();
      return;
    }
    if (inFlight) return;

    inFlight = true;
    const token = ++loadToken;
    await ensureStatus();
    if (!alive || token !== loadToken) {
      inFlight = false;
      return;
    }

    if (!quiet) {
      error = null;
      loading = true;
      if (!keepScroll || !data || body.firstChild !== pre) {
        scrollToBottom = true;
        paintStatusPending();
        paintPanel(logsSkeleton());
      }
    } else if (data) {
      updatedEl.textContent = "atualizando…";
    }
    updateTools();

    try {
      const query = new URLSearchParams({ app: appId, deployment: deploymentId, type });
      const payload = await request(`${API}/logs?${query.toString()}`);
      if (!alive || token !== loadToken) return;
      data = payload && typeof payload === "object" ? payload : {};
      error = null;
      renderLog(data);
    } catch (err) {
      if (!alive || token !== loadToken) return;
      error = err || new Error("Falha ao carregar os logs.");
      if (quiet && data) {
        updatedEl.textContent = "falha ao atualizar";
      } else {
        paintPanel(errorView(error));
        if (data) paintStatus(data, lineCount, false);
        else paintStatusIdle();
      }
    } finally {
      if (token === loadToken) {
        loading = false;
        inFlight = false;
        stateText.textContent = summary();
        updateTools();
        schedule();
      } else {
        inFlight = false;
      }
    }
  }

  async function copyLogs() {
    const content = stripAnsi(data?.content);
    if (!content) return;
    let ok = false;
    try {
      await navigator.clipboard.writeText(content);
      ok = true;
    } catch {
      ok = fallbackCopy(content);
    }
    copyBtn.textContent = ok ? "Copiado" : "Falhou";
    if (copyTimer) clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      if (alive) copyBtn.textContent = "Copiar";
    }, 1400);
  }

  function onVisibility() {
    if (!alive || typeof document === "undefined") return;
    if (document.visibilityState !== "visible" || !root.isConnected) return;
    load({ quiet: true, keepScroll: true });
  }

  wireRoot(root, api);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (api && typeof api.onCleanup === "function") {
    api.onCleanup(() => {
      alive = false;
      inFlight = false;
      loadToken += 1;
      clearTimer();
      if (copyTimer) {
        clearTimeout(copyTimer);
        copyTimer = 0;
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    });
  }

  stateText.textContent = summary();
  paintStatusPending();
  updateTools();
  load({ quiet: false });
  return root;
}

// ---------------------------------------------------------------------------
// DO Apps · Stats
// ---------------------------------------------------------------------------

function statsOf(apps) {
  let online = 0;
  let busy = 0;
  let failed = 0;
  for (const app of apps) {
    const phase = String((app && app.phase) || "").toUpperCase();
    if (isFailed(app)) failed += 1;
    if (isBuilding(app)) busy += 1;
    if (phase === "ACTIVE") online += 1;
  }
  return {
    total: apps.length,
    online,
    busy,
    failed,
  };
}

function statBar(label, value, total, tone) {
  const pct = total > 0 ? Math.round((value / total) * 100) : 0;
  const fill = h("div", { class: `do-stats-bar is-${tone}` });
  fill.style.height = value > 0 ? `${Math.max(4, Math.min(100, pct))}%` : "0%";
  return h("div", {
    class: "do-stats-col",
    title: `${label}: ${value} de ${total}`,
  },
    h("span", { class: "do-stats-value" }, String(value)),
    h("div", { class: "do-stats-track" }, fill),
    h("span", { class: "do-stats-label" }, label));
}

function buildStats(element, api) {
  ensureCss();

  const payload = payloadOf(element);
  const scope = normalizeScope(payload.scope, "all");
  const autoRefresh = normalizeRefresh(payload.refresh, true);

  let apps = [];
  let total = 0;
  let configured = true;
  let refreshSec = DEFAULT_REFRESH;
  let loading = true;
  let error = null;
  let timer = 0;
  let inFlight = false;
  let alive = true;

  const stateText = h("span", { class: "do-apps-state", "aria-live": "polite" }, "carregando…");
  const scopeTag = h("span", { class: "do-apps-scope" }, scope === "all" ? "todos" : "favoritos");
  const head = h("div", { class: "do-apps-head" },
    h("span", { class: "do-apps-brand" }, "DO Apps · Stats"),
    scopeTag,
    stateText,
    refreshButton(() => load({ quiet: false })),
    openLink("/do-apps", "Abrir", "Abrir DO Apps"));
  const stateBox = h("div", { class: "do-apps-statebox" });
  const content = h("div", { class: "do-stats-body" });
  const body = h("div", { class: "do-apps-body" }, stateBox, content);
  const root = h("div", {
    class: "cv-ext-do-apps do-stats-widget",
    role: "region",
    "aria-label": scope === "all" ? "DO Apps · estatísticas" : "DO Apps · favoritos",
  }, head, body);

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function schedule() {
    clearTimer();
    if (!alive || !autoRefresh || !refreshSec) return;
    timer = setTimeout(tick, refreshSec * 1000);
  }

  function tick() {
    timer = 0;
    if (!alive) return;
    if (!root.isConnected || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      schedule();
      return;
    }
    load({ quiet: true });
  }

  function summary(counts) {
    if (!configured) return "sem token";
    if (loading && !apps.length) return "carregando…";
    if (error && !apps.length) return "sem conexão";
    if (!apps.length) return scope === "all" ? "nenhum app" : "sem favoritos";
    const parts = [`${total || counts.total} ${total === 1 ? "app" : "apps"}`];
    parts.push(`${counts.online} online`);
    parts.push(`${counts.busy} em andamento`);
    if (counts.failed) parts.push(`${counts.failed} com falha`);
    if (error) parts.push("sem conexão");
    return parts.join(" · ");
  }

  function paintState(node) {
    content.hidden = true;
    stateBox.hidden = false;
    stateBox.replaceChildren(node);
  }

  function paintStats() {
    const counts = statsOf(apps);
    const denominator = total || counts.total;
    stateBox.hidden = true;
    stateBox.replaceChildren();
    content.hidden = false;

    const cards = [
      ["total", "apps", counts.total, "muted"],
      ["online", "online", counts.online, "ok"],
      ["busy", "em andamento", counts.busy, "accent"],
      ["failed", "falhas", counts.failed, "bad"],
    ].map(([key, label, value, tone]) => h("div", {
      class: `do-stats-card is-${tone}`,
      "data-stat": key,
    },
      h("span", { class: "do-stats-num" }, String(value)),
      h("span", { class: "do-stats-label" }, label)));

    const chart = h("div", {
      class: "do-stats-chart",
      role: "img",
      "aria-label": `Gráfico de apps: ${counts.online} online, ${counts.busy} em andamento, ${counts.failed} com falha, ${counts.total} no total`,
    },
      statBar("online", counts.online, denominator, "ok"),
      statBar("em andamento", counts.busy, denominator, "accent"),
      statBar("falhas", counts.failed, denominator, "bad"),
      statBar("total", counts.total, denominator, "muted"));

    content.replaceChildren(
      h("div", { class: "do-stats-counters" }, ...cards),
      chart,
      h("p", { class: "do-stats-foot" },
        scope === "all" ? "Todos os apps do App Platform" : "Apenas os favoritos da aba DO Apps"));
  }

  function loadingView() {
    return h("div", { class: "do-apps-loading", "aria-label": "Carregando estatísticas" },
      h("span", { class: "do-apps-skel" }),
      h("span", { class: "do-apps-skel" }),
      h("span", { class: "do-apps-skel" }));
  }

  function emptyView() {
    const token = !configured;
    return h("div", { class: "do-apps-panel" },
      h("p", { class: "do-apps-msg" }, token
        ? "Token da DigitalOcean não configurado."
        : scope === "all"
          ? "Nenhum app encontrado."
          : "Nenhum favorito. Favorite apps na aba DO Apps."),
      h("div", { class: "do-apps-actions" },
        h("a", {
          class: "do-apps-cta",
          href: token ? "/modules/do-apps" : "/do-apps",
          "data-link": "",
        }, token ? "Configurar" : "Abrir DO Apps")));
  }

  function errorView() {
    const token = isTokenError(error, configured);
    return h("div", { class: "do-apps-panel do-apps-error" },
      h("p", { class: "do-apps-msg" }, token
        ? "Token da DigitalOcean não configurado."
        : errorMessage(error)),
      h("div", { class: "do-apps-actions" },
        h("button", { type: "button", class: "do-apps-btn", onclick: () => load({ quiet: false }) }, "Tentar de novo"),
        h("a", {
          class: "do-apps-cta",
          href: "/modules/do-apps",
          "data-link": "",
        }, "Configurar"),
        h("a", {
          class: "do-apps-cta",
          href: "/do-apps",
          "data-link": "",
        }, "Abrir DO Apps")));
  }

  function render() {
    const counts = statsOf(apps);
    stateText.textContent = summary(counts);
    if (loading && !apps.length) {
      paintState(loadingView());
      return;
    }
    if (error && !apps.length) {
      paintState(errorView());
      return;
    }
    if (!apps.length) {
      paintState(emptyView());
      return;
    }
    paintStats();
  }

  function applyRefresh(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      refreshSec = DEFAULT_REFRESH;
      return;
    }
    refreshSec = n > 0 ? Math.max(MIN_REFRESH, Math.floor(n)) : 0;
  }

  async function load({ quiet = false } = {}) {
    if (!alive || inFlight) return;
    inFlight = true;
    if (!quiet) {
      error = null;
      loading = true;
      render();
    }

    const [statusRes, appsRes] = await Promise.allSettled([
      request(`${API}/status`),
      request(`${API}/apps?scope=${scope}`),
    ]);

    if (!alive) {
      inFlight = false;
      return;
    }

    if (statusRes.status === "fulfilled" && statusRes.value && typeof statusRes.value === "object") {
      configured = statusRes.value.configured !== false;
      applyRefresh(statusRes.value.refresh_sec);
    }

    if (appsRes.status === "fulfilled") {
      const data = appsRes.value || {};
      apps = Array.isArray(data.apps) ? data.apps : [];
      total = scope === "all" && Number.isFinite(Number(data.total))
        ? Number(data.total)
        : apps.length;
      error = null;
    } else {
      error = appsRes.reason || new Error("Não foi possível carregar os apps.");
      if (error && error.code === "missing_token") configured = false;
    }

    loading = false;
    inFlight = false;
    render();
    schedule();
  }

  function onVisibility() {
    if (!alive || typeof document === "undefined") return;
    if (document.visibilityState !== "visible" || !root.isConnected) return;
    load({ quiet: true });
  }

  wireRoot(root, api);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }
  if (api && typeof api.onCleanup === "function") {
    api.onCleanup(() => {
      alive = false;
      inFlight = false;
      clearTimer();
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility);
      }
    });
  }

  render();
  load({ quiet: false });
  return root;
}

// ---------------------------------------------------------------------------
// Inspetor
// ---------------------------------------------------------------------------

function scopeInspector(element, api, label, fallback = "favorites") {
  const payload = payloadOf(element);
  const scope = normalizeScope(payload.scope, fallback);
  const autoRefresh = normalizeRefresh(payload.refresh, true);

  return [
    inspSection(label,
      inspField("Escopo", makeSelect([
        { value: "favorites", label: "Favoritos" },
        { value: "all", label: "Todos" },
      ], scope, (value) => {
        api.update({ scope: normalizeScope(value, fallback) }, { rerender: true, history: true });
      }, "Escopo")),
      inspNote(scope === "all"
        ? "Mostra até 12 apps, com builds e falhas primeiro."
        : "Segue a ordem dos favoritos da aba DO Apps."),
      switchRow("Atualizar sozinho", autoRefresh, (on) => {
        api.update({ refresh: on }, { rerender: true, history: true });
      }),
      inspNote("Respeita o refresh do módulo (mínimo 8 s).")),
  ];
}

function appsInspector(element, api) {
  ensureCss();
  return scopeInspector(element, api, "DO Apps");
}

function statsInspector(element, api) {
  ensureCss();
  return scopeInspector(element, api, "DO Apps · Stats", "all");
}

function logsInspector(element, api) {
  ensureCss();

  const payload = payloadOf(element);
  const appId = normalizeAppId(payload.app);
  const deploymentId = normalizeDeploymentId(payload.deployment);
  const type = normalizeType(payload.type);
  const autoRefresh = normalizeRefresh(payload.refresh, true);

  let appsById = new Map();
  let appCount = 0;

  const appSelect = makeSelect([
    { value: "", label: "Carregando apps…", disabled: true },
  ], appId, (value) => {
    api.update({ app: normalizeAppId(value), deployment: "" }, { rerender: true, history: true });
  }, "App do deployment");

  const depSelect = makeSelect([
    { value: "", label: appId ? "Carregando deployments…" : "Escolha um app", disabled: true },
  ], deploymentId, (value) => {
    api.update({ deployment: normalizeDeploymentId(value) }, { rerender: true, history: true });
  }, "Deployment");
  if (!appId) depSelect.disabled = true;

  const typeSelect = makeSelect(
    LOG_TYPES.map(([value, label]) => ({ value, label })),
    type,
    (value) => {
      api.update({ type: normalizeType(value) }, { rerender: true, history: true });
    },
    "Tipo de log",
  );

  const note = inspNote("Carregando apps…");

  function currentOf(app) {
    return appCurrentId(appsById.get(app));
  }

  async function loadDeployments() {
    if (!appId) {
      depSelect.disabled = true;
      setSelectOptions(depSelect, [{ value: "", label: "Escolha um app", disabled: true }], "");
      return;
    }
    depSelect.disabled = true;
    setSelectOptions(depSelect, [
      { value: "", label: "Carregando deployments…", disabled: true },
    ], deploymentId);
    try {
      const data = await request(`${API}/deployments?id=${encodeURIComponent(appId)}`);
      if (!depSelect.isConnected) return;
      const deps = normalizeDeps(data && data.deployments);
      const currentId = currentOf(appId);
      const ordered = [...deps].sort((a, b) => {
        const ca = a.id === currentId ? 0 : 1;
        const cb = b.id === currentId ? 0 : 1;
        return ca - cb;
      });
      const options = [{
        value: "",
        label: currentId ? `Escolha um deployment… (atual ${shortId(currentId)})` : "Escolha um deployment…",
      }];
      for (const dep of ordered) {
        const prefix = dep.id === currentId ? "atual · " : "";
        options.push({ value: dep.id, label: `${prefix}${logDepLabel(dep)}` });
      }
      if (deploymentId && !ordered.some((dep) => dep.id === deploymentId)) {
        options.push({ value: deploymentId, label: `deployment ${shortId(deploymentId)}` });
      }
      if (currentId && !ordered.some((dep) => dep.id === currentId) && currentId !== deploymentId) {
        options.push({ value: currentId, label: `atual · deployment ${shortId(currentId)}` });
      }
      setSelectOptions(depSelect, options, deploymentId);
      depSelect.disabled = false;
      if (!deploymentId && currentId && AUTO_PICKED_APP.get(element) !== appId) {
        // Primeira abertura (ou app novo): já abre o log no deployment atual.
        AUTO_PICKED_APP.set(element, appId);
        api.update({ deployment: currentId }, { rerender: true, history: true });
        return;
      }
      const prefix = appCount ? `${appCount} app${appCount === 1 ? "" : "s"} · ` : "";
      note.textContent = deps.length
        ? `${prefix}${deps.length} deployment${deps.length === 1 ? "" : "s"} recente${deps.length === 1 ? "" : "s"}.`
        : `${prefix}nenhum deployment encontrado para este app.`;
    } catch (err) {
      if (!depSelect.isConnected) return;
      const options = [{ value: "", label: "Falha ao carregar", disabled: true }];
      if (deploymentId) options.push({ value: deploymentId, label: `deployment ${shortId(deploymentId)}` });
      setSelectOptions(depSelect, options, deploymentId);
      depSelect.disabled = !deploymentId;
      note.textContent = `Falha ao carregar deployments: ${errorMessage(err)}`;
    }
  }

  async function loadApps() {
    try {
      const data = await request(`${API}/apps?scope=all`);
      if (!appSelect.isConnected) return;
      const apps = Array.isArray(data && data.apps) ? data.apps : [];
      appsById = new Map(apps.map((app) => [app.id, app]));
      appCount = apps.length;
      const options = [{ value: "", label: "Escolha um app…" }];
      for (const app of apps) {
        options.push({ value: app.id, label: String(app.name || app.id) });
      }
      if (appId && !apps.some((app) => app.id === appId)) {
        options.push({ value: appId, label: `app ${shortId(appId)}` });
      }
      setSelectOptions(appSelect, options, appId);
      appSelect.disabled = false;
      note.textContent = `${apps.length} app${apps.length === 1 ? "" : "s"} disponíveis.`;
      if (appId) await loadDeployments();
    } catch (err) {
      if (!appSelect.isConnected) return;
      const options = [{ value: "", label: "Falha ao carregar apps", disabled: true }];
      if (appId) options.push({ value: appId, label: `app ${shortId(appId)}` });
      setSelectOptions(appSelect, options, appId);
      appSelect.disabled = false;
      note.textContent = `Falha ao carregar apps: ${errorMessage(err)}`;
      if (appId) loadDeployments();
    }
  }

  loadApps();

  return [
    inspSection("DO Apps · Logs",
      inspField("App", appSelect),
      inspField("Deployment", depSelect),
      inspField("Tipo", typeSelect),
      switchRow("Atualizar sozinho", autoRefresh, (on) => {
        api.update({ refresh: on }, { rerender: true, history: true });
      }),
      note,
      inspNote("Ao vivo atualiza a cada 2,5 s.")),
  ];
}

// ---------------------------------------------------------------------------
// Registro no canvas
// ---------------------------------------------------------------------------

function normalizeApps(raw) {
  return {
    scope: normalizeScope(raw && raw.scope),
    refresh: normalizeRefresh(raw && raw.refresh, true),
  };
}

function normalizeLogs(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  return {
    app: normalizeAppId(source.app),
    deployment: normalizeDeploymentId(source.deployment),
    type: normalizeType(source.type),
    refresh: normalizeRefresh(source.refresh, true),
  };
}

function normalizeStats(raw) {
  return {
    scope: normalizeScope(raw && raw.scope, "all"),
    refresh: normalizeRefresh(raw && raw.refresh, true),
  };
}

function defaultsApps() {
  return { scope: "favorites", refresh: true };
}

function defaultsLogs() {
  return { app: "", deployment: "", type: "BUILD", refresh: true };
}

function defaultsStats() {
  return { scope: "all", refresh: true };
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};

window.__easyworkCanvasExt["do-apps"] = {
  label: "DO Apps",
  group: "DO Apps",
  color: "#7c93ff",
  icon: "frame",
  w: 480,
  h: 380,
  defaults: defaultsApps,
  normalize: normalizeApps,
  build: buildApps,
  inspector: appsInspector,
  onRemove: () => {},
};

window.__easyworkCanvasExt["do-apps-logs"] = {
  label: "DO Apps · Logs",
  group: "DO Apps",
  color: "#22b8cf",
  icon: "terminal",
  w: 520,
  h: 420,
  defaults: defaultsLogs,
  normalize: normalizeLogs,
  build: buildLogs,
  inspector: logsInspector,
  onRemove: () => {},
};

window.__easyworkCanvasExt["do-apps-stats"] = {
  label: "DO Apps · Stats",
  group: "DO Apps",
  color: "#8b7cf6",
  icon: "kanban",
  w: 440,
  h: 340,
  defaults: defaultsStats,
  normalize: normalizeStats,
  build: buildStats,
  inspector: statsInspector,
  onRemove: () => {},
};
