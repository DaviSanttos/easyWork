// Pedidos de review no canvas: fila de PRs que pedem a sua review.
//
// O canvas desenha o cabecalho e a borda; aqui fica so o corpo do bloco. Os
// dados vem de /api/m/pr-review/queue e o payload guarda apenas quantas linhas
// mostrar. A atualizacao automatica so roda com a aba visivel.

import { h, api as request, ago, pill } from "/web/ui.js";

const API = "/api/m/pr-review/queue";
const CSS_HREF = "/modules/pr-review/ui/global.css";
const REFRESH_MS = 60000;
const LIMIT_MIN = 3;
const LIMIT_MAX = 20;
const LIMIT_DEFAULT = 6;

const CI = {
  SUCCESS: ["ok", "CI passou"],
  FAILURE: ["bad", "CI falhou"],
  ERROR: ["bad", "CI com erro"],
  PENDING: ["warn", "CI rodando"],
  EXPECTED: ["warn", "CI esperado"],
};

const DECISION = {
  APPROVED: ["ok", "aprovado"],
  CHANGES_REQUESTED: ["bad", "mudanças pedidas"],
  REVIEW_REQUIRED: ["warn", "review pendente"],
};

function ensureCss() {
  if (document.querySelector('link[data-ew-css="pr-review-widget"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "pr-review-widget";
  document.head.append(link);
}

function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return LIMIT_DEFAULT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.round(n)));
}

function normalize(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  return { limit: clampLimit(source.limit) };
}

function updatedAt(pr) {
  const ms = Date.parse(pr && pr.updated_at ? pr.updated_at : "");
  return Number.isFinite(ms) ? ms : 0;
}

function recent(items) {
  return [...items].sort((a, b) => updatedAt(b) - updatedAt(a));
}

function relative(pr) {
  if (!pr || !pr.updated_at) return "";
  const ms = Date.parse(pr.updated_at);
  if (!Number.isFinite(ms)) return "";
  return `há ${ago(pr.updated_at)}`;
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Não foi possível falar com o servidor.";
}

function validPr(pr) {
  return !!pr && typeof pr === "object" && Number.isInteger(pr.number);
}

function inspector(element, api) {
  ensureCss();
  const payload = normalize(element && element.data ? element.data.payload : null);

  const number = h("input", {
    type: "number",
    class: "cv-num",
    min: String(LIMIT_MIN),
    max: String(LIMIT_MAX),
    step: "1",
    value: String(payload.limit),
    "aria-label": "Quantidade de pedidos de review",
  });
  number.addEventListener("change", () => {
    const next = clampLimit(number.value);
    number.value = String(next);
    if (next !== payload.limit) {
      api.update({ limit: next }, { rerender: true, history: true });
    }
  });

  return [
    h("section", { class: "cv-insp-section" },
      h("h3", { class: "cv-insp-label" }, "Pedidos de review"),
      h("div", { class: "cv-group" },
        h("label", { class: "cv-field cv-num-field" }, h("span", null, "Mostrar"), number),
        h("a", { class: "rv-insp-link", href: "/reviews", "data-link": "" }, "Abrir Pedidos de review"))),
  ];
}

function build(element, api) {
  ensureCss();
  const payload = normalize(element && element.data ? element.data.payload : null);

  let alive = true;
  let inFlight = false;
  let loaded = false;
  let error = "";
  let requested = [];
  let reviewed = [];
  let timer = 0;
  let loadSeq = 0;

  // --- contadores e atualizar ----------------------------------------------

  const requestedValue = h("strong", null, "0");
  const reviewedValue = h("strong", null, "0");
  const counts = h("div", { class: "rv-counts" },
    h("span", { class: "rv-count rv-count-requested", title: "PRs pedindo a sua review" },
      requestedValue, h("span", null, "pedindo review")),
    h("span", { class: "rv-count rv-count-reviewed", title: "PRs que você já revisou e seguem abertos" },
      reviewedValue, h("span", null, "já revisados")));

  const refreshBtn = h("button", {
    type: "button",
    class: "rv-refresh",
    title: "Buscar os pedidos de review de novo (atualiza automaticamente a cada 60 s)",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!alive || inFlight) return;
      load(true);
    },
  }, "Atualizar");

  const head = h("div", { class: "rv-head" }, counts, refreshBtn);

  // --- estados --------------------------------------------------------------

  const list = h("div", { class: "rv-list", role: "list" });
  const loading = h("div", { class: "rv-note rv-loading", role: "status" },
    h("span", { class: "rv-sr" }, "Carregando pedidos de review…"),
    ...Array.from({ length: 5 }, () => h("span", { class: "rv-skel" })));
  const emptyText = h("p", null, "Nenhum pedido de review agora.");
  const empty = h("div", { class: "rv-note rv-empty" },
    emptyText,
    h("a", { class: "rv-link", href: "/reviews", "data-link": "" }, "Abrir Pedidos de review"));
  const errorMsg = h("p", { class: "rv-error-text" });
  const retry = h("button", {
    type: "button",
    class: "rv-retry",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      load(true);
    },
  }, "Tentar de novo");
  const errorBox = h("div", { class: "rv-note rv-error", role: "alert" }, errorMsg, retry);
  const stale = h("div", { class: "rv-stale", role: "status" },
    h("span", null, "Sem conexão. Mostrando os últimos dados."),
    h("button", {
      type: "button",
      class: "rv-stale-retry",
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        load(true);
      },
    }, "Tentar de novo"));
  const body = h("div", { class: "rv-body" }, stale, list, loading, empty, errorBox);
  const root = h("div", { class: "rv-root", role: "region", "aria-label": "Pedidos de review" }, head, body);

  // --- render ---------------------------------------------------------------

  function ciDot(pr) {
    const info = CI[pr.ci];
    if (!info) return null;
    return h("span", {
      class: `rv-ci is-${info[0]}`,
      title: info[1],
      "aria-label": info[1],
      role: "img",
    });
  }

  function reviewRow(pr) {
    const ref = `${pr.repo || "?"}#${pr.number}`;
    const when = relative(pr);
    const dec = DECISION[pr.decision];
    return h("a", {
      class: "rv-pr",
      href: pr.url || undefined,
      target: pr.url ? "_blank" : undefined,
      rel: pr.url ? "noopener" : undefined,
      role: "listitem",
      title: pr.title || ref,
    },
      ciDot(pr),
      h("span", { class: "rv-main" },
        h("span", { class: "rv-line" },
          h("span", { class: "rv-ref", title: ref }, ref),
          h("span", { class: "rv-title" }, pr.title || "(sem título)")),
        h("span", { class: "rv-meta" },
          h("span", { class: "rv-author" }, `@${pr.author || "ghost"}`),
          when ? h("span", { class: "rv-when" }, when) : null,
          pr.draft ? pill("draft", "warn") : null,
          dec ? pill(dec[1], dec[0]) : null)));
  }

  function render() {
    requestedValue.textContent = String(requested.length);
    reviewedValue.textContent = String(reviewed.length);

    const rows = recent(requested).slice(0, payload.limit);
    list.replaceChildren(...rows.map(reviewRow));
    const showList = rows.length > 0;
    const showError = !showList && !!error;
    const showEmpty = !showList && !error && loaded;
    const showLoading = !showList && !error && !loaded;

    list.hidden = !showList;
    errorBox.hidden = !showError;
    empty.hidden = !showEmpty;
    loading.hidden = !showLoading;
    stale.hidden = !(showList && !!error);
    if (showError) errorMsg.textContent = error;
  }

  // --- carregar -------------------------------------------------------------

  async function load(manual = false) {
    if (!alive || inFlight) return;
    const seq = ++loadSeq;
    inFlight = true;
    if (!loaded) render();
    try {
      const data = await request(`${API}${manual ? "?refresh=1" : ""}`);
      if (!alive || seq !== loadSeq) return;
      requested = data && Array.isArray(data.requested) ? data.requested.filter(validPr) : [];
      reviewed = data && Array.isArray(data.reviewed) ? data.reviewed.filter(validPr) : [];
      error = "";
      loaded = true;
      render();
    } catch (err) {
      if (!alive || seq !== loadSeq) return;
      error = errorText(err);
      loaded = true;
      render();
    } finally {
      inFlight = false;
      if (manual && alive) schedule();
    }
  }

  // --- atualizacao automatica ----------------------------------------------

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function schedule() {
    clearTimer();
    if (!alive || (typeof document !== "undefined" && document.visibilityState === "hidden")) return;
    timer = setTimeout(async () => {
      timer = 0;
      await load(false);
      if (alive) schedule();
    }, REFRESH_MS);
  }

  function onVisibility() {
    if (!alive) return;
    if (document.visibilityState === "hidden") {
      clearTimer();
      return;
    }
    load(false);
    schedule();
  }

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibility);
  }

  root.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    api.select();
  });
  root.addEventListener("keydown", (e) => e.stopPropagation());
  root.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  api.onCleanup(() => {
    alive = false;
    loadSeq += 1;
    inFlight = false;
    clearTimer();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibility);
    }
    requested = [];
    reviewed = [];
  });

  render();
  load(false);
  schedule();

  return root;
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["reviews"] = {
  label: "Pedidos de review",
  group: "Reviews",
  color: "#f2c94c",
  icon: "select",
  w: 460,
  h: 360,
  defaults: () => ({ limit: LIMIT_DEFAULT }),
  normalize,
  build,
  inspector,
  onRemove: () => {},
};
