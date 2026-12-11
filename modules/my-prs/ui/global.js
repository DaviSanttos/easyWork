// Meus PRs no canvas: contadores por estado e uma lista curta dos mais recentes.
//
// O canvas desenha o cabecalho e a borda; aqui fica so o corpo do bloco. Os
// dados continuam vindo de /api/m/my-prs/prs e o payload do bloco guarda apenas
// o filtro e o limite de linhas. A atualizacao automatica so roda com a aba
// visivel; o botao Atualizar forca uma busca nova no GitHub.

import { h, api as request, ago, pill } from "/web/ui.js";

const API = "/api/m/my-prs/prs";
const CSS_HREF = "/modules/my-prs/ui/global.css";
const REFRESH_MS = 60000;
const LIMIT_MIN = 3;
const LIMIT_MAX = 20;
const LIMIT_DEFAULT = 6;

const FILTERS = [
  { id: "all", label: "Todos" },
  { id: "open", label: "Abertos" },
  { id: "draft", label: "Drafts" },
  { id: "merged", label: "Mergeados" },
  { id: "closed", label: "Fechados" },
];

const COUNTERS = [
  { id: "open", label: "abertos" },
  { id: "draft", label: "drafts" },
  { id: "merged", label: "mergeados" },
  { id: "closed", label: "fechados" },
];

function ensureCss() {
  if (document.querySelector('link[data-ew-css="my-prs-widget"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "my-prs-widget";
  document.head.append(link);
}

function clampLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return LIMIT_DEFAULT;
  return Math.min(LIMIT_MAX, Math.max(LIMIT_MIN, Math.round(n)));
}

function normalize(raw) {
  const source = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const filter = FILTERS.some((item) => item.id === source.filter) ? source.filter : "all";
  return { filter, limit: clampLimit(source.limit) };
}

function category(pr) {
  if (pr.merged) return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.draft) return "draft";
  return "open";
}

function statePill(pr) {
  const cat = category(pr);
  if (cat === "merged") return pill("mergeado", "ok");
  if (cat === "closed") return pill("fechado", "bad");
  if (cat === "draft") return pill("draft", "warn");
  return pill("aberto", "accent");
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

  const select = h("select", {
    class: "mp-insp-select",
    "aria-label": "Filtro de pull requests",
  }, ...FILTERS.map((item) => h("option", {
    value: item.id,
    selected: item.id === payload.filter,
  }, item.label)));
  select.addEventListener("change", () => {
    api.update({ filter: select.value, limit: payload.limit }, { rerender: true, history: true });
  });

  const number = h("input", {
    type: "number",
    class: "cv-num",
    min: String(LIMIT_MIN),
    max: String(LIMIT_MAX),
    step: "1",
    value: String(payload.limit),
    "aria-label": "Quantidade de pull requests",
  });
  number.addEventListener("change", () => {
    const next = clampLimit(number.value);
    number.value = String(next);
    if (next !== payload.limit) {
      api.update({ filter: payload.filter, limit: next }, { rerender: true, history: true });
    }
  });

  return [
    h("section", { class: "cv-insp-section" },
      h("h3", { class: "cv-insp-label" }, "Meus PRs"),
      h("div", { class: "cv-group" },
        h("label", { class: "mp-insp-field" }, h("span", null, "Filtro"), select),
        h("label", { class: "cv-field cv-num-field" }, h("span", null, "Mostrar"), number),
        h("a", { class: "mp-insp-link", href: "/my-prs", "data-link": "" }, "Abrir Meus PRs"))),
  ];
}

function build(element, api) {
  ensureCss();
  const payload = normalize(element && element.data ? element.data.payload : null);

  let alive = true;
  let inFlight = false;
  let loaded = false;
  let error = "";
  let items = [];
  let timer = 0;
  let loadSeq = 0;

  // --- contadores e atualizar ----------------------------------------------

  const counterNodes = new Map();
  function makeCounter(def) {
    const value = h("strong", null, "0");
    const button = h("button", {
      type: "button",
      class: `mp-count mp-count-${def.id}`,
      "aria-pressed": "false",
      title: `Filtrar por ${def.label}`,
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!alive) return;
        const next = payload.filter === def.id ? "all" : def.id;
        api.update({ filter: next, limit: payload.limit }, { rerender: true, history: true });
      },
    }, value, h("span", null, def.label));
    counterNodes.set(def.id, { root: button, value });
    return button;
  }

  const counts = h("div", { class: "mp-counts" }, ...COUNTERS.map(makeCounter));

  const refreshBtn = h("button", {
    type: "button",
    class: "mp-refresh",
    title: "Buscar os PRs de novo (atualiza automaticamente a cada 60 s)",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!alive || inFlight) return;
      load(true);
    },
  }, "Atualizar");

  const head = h("div", { class: "mp-head" }, counts, refreshBtn);

  // --- estados --------------------------------------------------------------

  const list = h("div", { class: "mp-list", role: "list" });
  const loading = h("div", { class: "mp-note mp-loading", role: "status" },
    h("span", { class: "mp-sr" }, "Carregando pull requests…"),
    ...Array.from({ length: 5 }, () => h("span", { class: "mp-skel" })));
  const emptyText = h("p", null, "Nenhum pull request encontrado.");
  const empty = h("div", { class: "mp-note mp-empty" },
    emptyText,
    h("a", { class: "mp-link", href: "/my-prs", "data-link": "" }, "Abrir Meus PRs"));
  const errorMsg = h("p", { class: "mp-error-text" });
  const retry = h("button", {
    type: "button",
    class: "mp-retry",
    onclick: (e) => {
      e.preventDefault();
      e.stopPropagation();
      load(true);
    },
  }, "Tentar de novo");
  const errorBox = h("div", { class: "mp-note mp-error", role: "alert" }, errorMsg, retry);
  const stale = h("div", { class: "mp-stale", role: "status" },
    h("span", null, "Sem conexão. Mostrando os últimos dados."),
    h("button", {
      type: "button",
      class: "mp-stale-retry",
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        load(true);
      },
    }, "Tentar de novo"));
  const body = h("div", { class: "mp-body" }, stale, list, loading, empty, errorBox);
  const root = h("div", { class: "mp-root", role: "region", "aria-label": "Meus PRs" }, head, body);

  // --- render ---------------------------------------------------------------

  function prRow(pr) {
    const ref = `${pr.repo || "?"}#${pr.number}`;
    const when = relative(pr);
    return h("a", {
      class: "mp-pr",
      href: pr.url || undefined,
      target: pr.url ? "_blank" : undefined,
      rel: pr.url ? "noopener" : undefined,
      role: "listitem",
      title: pr.title || ref,
    },
      h("span", { class: "mp-ref", title: ref }, ref),
      h("span", { class: "mp-title" }, pr.title || "(sem título)"),
      statePill(pr),
      when ? h("span", { class: "mp-when" }, when) : null);
  }

  function filteredItems() {
    if (payload.filter === "all") return recent(items);
    return recent(items).filter((pr) => category(pr) === payload.filter);
  }

  function render() {
    const countsByCat = { open: 0, draft: 0, merged: 0, closed: 0 };
    for (const pr of items) countsByCat[category(pr)] += 1;
    for (const def of COUNTERS) {
      const node = counterNodes.get(def.id);
      if (!node) continue;
      node.value.textContent = String(countsByCat[def.id]);
      node.root.setAttribute("aria-pressed", payload.filter === def.id ? "true" : "false");
    }

    const rows = filteredItems().slice(0, payload.limit);
    list.replaceChildren(...rows.map(prRow));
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
    if (showEmpty) {
      emptyText.textContent = items.length
        ? "Nenhum PR com esse filtro."
        : "Nenhum pull request encontrado.";
    }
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
      const raw = data && Array.isArray(data.items) ? data.items : [];
      items = raw.filter(validPr);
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
    items = [];
    counterNodes.clear();
  });

  render();
  load(false);
  schedule();

  return root;
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["my-prs"] = {
  label: "Meus PRs",
  group: "GitHub",
  color: "#6fcf97",
  icon: "copy",
  w: 460,
  h: 360,
  defaults: () => ({ filter: "all", limit: LIMIT_DEFAULT }),
  normalize,
  build,
  inspector,
  onRemove: () => {},
};
