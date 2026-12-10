// DO Apps: widget de favoritos dentro do canvas.
//
// A extensao registra um bloco no canvas e desenha apenas o corpo. Os dados
// vem do backend do proprio modulo (/api/m/do-apps) e o refresh acompanha o
// "refresh_sec" configurado, com um piso de 8s. Sem innerHTML: todo o DOM e
// montado com os helpers de /web/ui.js.

import { h, api as request, ago, pill } from "/web/ui.js";

const API = "/api/m/do-apps";
const CSS_HREF = "/modules/do-apps/ui/global.css";
const DEFAULT_REFRESH = 20;
const MIN_REFRESH = 8;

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

function updatedText(app, dep) {
  const value = (dep && dep.updated_at) || (app && app.updated_at);
  if (!value) return "";
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return "";
  return `há ${ago(new Date(ms).toISOString())}`;
}

function appRow(app) {
  const dep = currentDeployment(app);
  const progress = progressText(dep);
  const commit = shortCommit(dep);
  const when = updatedText(app, dep);
  const name = String(app && app.name ? app.name : (app && app.id) || "App");
  const classes = ["do-apps-row"];
  if (app && (app.building || String(app.phase || "").toUpperCase() === "BUILDING")) {
    classes.push("is-building");
  }
  if (app && app.failed) classes.push("is-failed");

  return h("li", { class: classes.join(" "), "data-app-id": app && app.id ? app.id : "" },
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
}

function build(element, api) {
  ensureCss();

  const stateText = h("span", { class: "do-apps-state", "aria-live": "polite" }, "carregando…");
  const head = h("div", { class: "do-apps-head" },
    h("span", { class: "do-apps-brand" }, "DO Apps"),
    stateText,
    h("a", {
      class: "do-apps-open",
      href: "/do-apps",
      "data-link": "",
      title: "Abrir DO Apps",
    }, "Abrir"));
  const stateBox = h("div", { class: "do-apps-statebox" });
  const list = h("ul", { class: "do-apps-list", role: "list" });
  const body = h("div", { class: "do-apps-body" }, stateBox, list);
  const root = h("div", {
    class: "cv-ext-do-apps do-apps-widget",
    role: "region",
    "aria-label": "DO Apps",
  }, head, body);

  let apps = [];
  let configured = true;
  let refreshSec = DEFAULT_REFRESH;
  let loading = true;
  let error = null;
  let timer = 0;
  let alive = true;
  let inFlight = false;

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function schedule() {
    clearTimer();
    if (!alive || !refreshSec) return;
    timer = setTimeout(tick, refreshSec * 1000);
  }

  function tick() {
    timer = 0;
    if (!alive) return;
    // Bloco fora do DOM ou aba escondida: mantem o timer, mas nao consulta.
    if (!root.isConnected || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
      schedule();
      return;
    }
    load({ quiet: true });
  }

  function summary() {
    if (loading && !apps.length) return "carregando…";
    if (error && !apps.length) return "sem conexão";
    if (!apps.length) return configured ? "sem favoritos" : "sem token";
    const building = apps.filter((app) => app && app.building).length;
    const failed = apps.filter((app) => app && app.failed).length;
    const parts = [`${apps.length} ${apps.length === 1 ? "app" : "apps"}`];
    if (building) parts.push(`${building} em build`);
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
    list.replaceChildren(...apps.map(appRow));
  }

  function loadingView() {
    const rows = [0, 1, 2].map(() => h("span", { class: "do-apps-skel" }));
    return h("div", { class: "do-apps-loading", "aria-label": "Carregando favoritos" }, ...rows);
  }

  function emptyView() {
    return h("div", { class: "do-apps-panel" },
      h("p", { class: "do-apps-msg" }, configured
        ? "Nenhum favorito. Favorite apps na aba DO Apps."
        : "Token da DigitalOcean não configurado."),
      h("div", { class: "do-apps-actions" },
        h("a", {
          class: "do-apps-cta",
          href: configured ? "/do-apps" : "/modules/do-apps",
          "data-link": "",
        }, configured ? "Abrir DO Apps" : "Configurar")));
  }

  function errorView() {
    const missingToken = error && error.code === "missing_token";
    const message = missingToken
      ? "Token da DigitalOcean não configurado."
      : (error && error.message) || "Não foi possível carregar os apps.";
    return h("div", { class: "do-apps-panel do-apps-error" },
      h("p", { class: "do-apps-msg" }, message),
      h("div", { class: "do-apps-actions" },
        h("button", {
          type: "button",
          class: "do-apps-btn",
          onclick: () => load({ quiet: false }),
        }, "Tentar de novo"),
        h("a", {
          class: "do-apps-cta",
          href: missingToken ? "/modules/do-apps" : "/do-apps",
          "data-link": "",
        }, missingToken ? "Configurar" : "Abrir DO Apps")));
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
    if (!alive) return;
    if (inFlight) {
      schedule();
      return;
    }
    inFlight = true;
    if (!quiet) {
      error = null;
      loading = true;
      render();
    }

    const [statusRes, appsRes] = await Promise.allSettled([
      request(`${API}/status`),
      request(`${API}/apps?scope=favorites`),
    ]);

    if (!alive) return;

    if (statusRes.status === "fulfilled" && statusRes.value && typeof statusRes.value === "object") {
      configured = statusRes.value.configured !== false;
      applyRefresh(statusRes.value.refresh_sec);
    }

    if (appsRes.status === "fulfilled") {
      const payload = appsRes.value;
      apps = payload && Array.isArray(payload.apps) ? payload.apps : [];
      error = null;
    } else {
      error = appsRes.reason || new Error("Não foi possível carregar os apps.");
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

  root.addEventListener("pointerdown", (event) => {
    event.stopPropagation();
    api.select();
  });

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }

  api.onCleanup(() => {
    alive = false;
    inFlight = false;
    clearTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
  });

  render();
  load({ quiet: false });

  return root;
}

function normalize() {
  return {};
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["do-apps"] = {
  label: "DO Apps",
  color: "#7c93ff",
  icon: "frame",
  w: 480,
  h: 380,
  defaults: () => ({}),
  normalize,
  build,
  inspector: () => null,
  onRemove: () => {},
};
