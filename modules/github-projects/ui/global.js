// Board (GitHub Projects) no canvas: contagens por status e atalho para a view.
//
// A extensao entrega apenas o corpo do bloco "board"; o canvas desenha o
// cabecalho e a borda. A config org/project continua no modulo; aqui so
// escolhemos qual view consultar. Sem innerHTML: todo o DOM e montado com os
// helpers de /web/ui.js.

import { h, api as request, ago, pill } from "/web/ui.js";

const API = "/api/m/github-projects";
const CSS_HREF = "/modules/github-projects/ui/global.css";
const CSS_KEY = "github-projects-widget";
const REFRESH_MS = 60000;
const PROJECT_TTL = 60000;
const LIST_LIMIT = 6;

const LAYOUTS = {
  TABLE: "Tabela",
  BOARD: "Board",
  ROADMAP: "Roadmap",
};

// Cores que o GitHub usa no campo de selecao unica (status_color).
const STATUS_COLORS = {
  BLUE: "#4c8dff",
  GREEN: "#3ccf91",
  YELLOW: "#e5c030",
  ORANGE: "#f5a524",
  RED: "#f06a6a",
  PINK: "#e86bb5",
  PURPLE: "#a678f0",
  GRAY: "#8b93a7",
};

// O Project e o mesmo para todos os blocos: um cache curto evita pedir
// /project de novo no build e no inspetor, mas ainda acompanha config nova.
let projectCache = null;
let projectCacheAt = 0;
let projectFlight = null;

function ensureCss() {
  if (document.querySelector(`link[data-ew-css="${CSS_KEY}"]`)) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = CSS_KEY;
  document.head.append(link);
}

function payloadOf(element) {
  const data = element && element.data;
  if (data && data.payload && typeof data.payload === "object") return data.payload;
  return {};
}

function normalize(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  const view = Number(p.view);
  return { view: Number.isFinite(view) && view > 0 ? Math.floor(view) : 0 };
}

function viewList(project) {
  const views = project && Array.isArray(project.views) ? project.views : [];
  return views
    .filter((view) => view && Number.isFinite(Number(view.number)) && Number(view.number) > 0)
    .map((view) => ({ ...view, number: Number(view.number) }));
}

function pickView(project, wanted) {
  const views = viewList(project);
  if (!views.length) return null;
  return views.find((view) => view.number === wanted) || views[0];
}

function layoutLabel(layout) {
  const key = String(layout || "").toUpperCase().replace(/_LAYOUT$/, "");
  return LAYOUTS[key] || "";
}

function viewLabel(view) {
  const name = String((view && view.name) || `View ${view && view.number}`);
  const layout = layoutLabel(view && view.layout);
  if (!layout || layout.toLowerCase() === name.toLowerCase()) return name;
  return `${name} · ${layout}`;
}

function statusColor(raw) {
  const value = String(raw || "").trim();
  if (!value) return "";
  if (/^#[0-9a-f]{3,8}$/i.test(value)) return value;
  if (/^[0-9a-f]{6}$/i.test(value)) return `#${value}`;
  return STATUS_COLORS[value.toUpperCase()] || "";
}

function statusTone(raw) {
  const key = String(raw || "").trim().toUpperCase();
  return STATUS_COLORS[key] ? `c-${key}` : "";
}

function statusOrder(project) {
  const fields = project && Array.isArray(project.fields) ? project.fields : [];
  const field = fields.find((item) => item && item.name === "Status");
  const options = field && Array.isArray(field.options) ? field.options : [];
  const names = [];
  for (const option of options) {
    if (option && option.name && !names.includes(String(option.name))) {
      names.push(String(option.name));
    }
  }
  return names;
}

// Agrupa por item.status. So entram status que aparecem na pagina carregada:
// uma opcao com zero aqui pode ter itens depois do primeiro lote, entao exibir
// "0" seria enganoso. A ordem segue as opcoes do campo Status do Project.
function statusGroups(project, items) {
  const groups = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.status || "").trim() || "Sem status";
    if (!groups.has(name)) groups.set(name, { name, count: 0, color: "" });
    const group = groups.get(name);
    group.count += 1;
    if (!group.color) group.color = statusColor(item.status_color);
  }
  const order = statusOrder(project);
  const rank = (name) => {
    if (name === "Sem status") return Number.MAX_SAFE_INTEGER;
    const index = order.indexOf(name);
    return index === -1 ? Number.MAX_SAFE_INTEGER - 1 : index;
  };
  return [...groups.values()].sort((a, b) => {
    const diff = rank(a.name) - rank(b.name);
    if (diff) return diff;
    return b.count - a.count || a.name.localeCompare(b.name);
  });
}

function repoRef(item) {
  const repo = String((item && item.repo) || "").trim();
  const number = Number(item && item.number);
  if (repo && Number.isFinite(number)) return `${repo}#${number}`;
  if (repo) return repo;
  if (Number.isFinite(number)) return `#${number}`;
  return "";
}

function safeHttp(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : "";
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Tente de novo em instantes.";
}

function boardHref(view) {
  return view ? `/board?view=${encodeURIComponent(view.number)}` : "/board";
}

function cachedProject() {
  if (projectCache && Date.now() - projectCacheAt < PROJECT_TTL) return projectCache;
  return null;
}

function loadProject({ force = false } = {}) {
  if (!force) {
    const cached = cachedProject();
    if (cached) return Promise.resolve(cached);
  }
  if (projectFlight) return projectFlight;
  projectFlight = request(`${API}/project`)
    .then((project) => {
      if (!project || typeof project !== "object") {
        throw new Error("Resposta invalida do servidor.");
      }
      projectCache = project;
      projectCacheAt = Date.now();
      return project;
    })
    .catch((err) => {
      projectCache = null;
      projectCacheAt = 0;
      throw err;
    })
    .finally(() => {
      projectFlight = null;
    });
  return projectFlight;
}

// --- widget ---------------------------------------------------------------

function build(element, api) {
  ensureCss();

  let alive = true;
  let inFlight = false;
  let timer = 0;
  let loading = true;
  let error = null;
  let project = null;
  let view = null;
  let items = [];
  let next = null;
  let lastLoaded = 0;

  // --- cabecalho -----------------------------------------------------------

  const titleEl = h("span", { class: "gpw-title", title: "Board" }, "Project");
  const totalEl = h("strong", { class: "gpw-total" }, "—");
  const stateEl = h("span", { class: "gpw-state", "aria-live": "polite" }, "carregando…");

  const refreshBtn = h("button", {
    type: "button",
    class: "gpw-refresh",
    title: "Atualizar as contagens",
    "aria-label": "Atualizar o board",
    onclick: () => load({ quiet: true, manual: true }),
  }, "Atualizar");

  const openLink = h("a", {
    class: "gpw-open",
    href: "/board",
    "data-link": "",
    title: "Abrir o Board completo",
  }, "Abrir Board");

  const head = h("div", { class: "gpw-head" },
    h("span", { class: "gpw-brand" }, "Board"),
    titleEl,
    refreshBtn,
    openLink);

  const meta = h("div", { class: "gpw-meta" }, totalEl, stateEl);
  const body = h("div", { class: "gpw-body" });
  const root = h("div", {
    class: "cv-ext-board gpw-root",
    role: "region",
    "aria-label": "Board do GitHub Projects",
  }, head, meta, body);

  // --- timer ---------------------------------------------------------------

  function clearTimer() {
    if (!timer) return;
    clearTimeout(timer);
    timer = 0;
  }

  function schedule() {
    clearTimer();
    if (!alive) return;
    timer = setTimeout(tick, REFRESH_MS);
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

  function onVisibility() {
    if (!alive || typeof document === "undefined") return;
    if (document.visibilityState !== "visible" || !root.isConnected) return;
    load({ quiet: true });
  }

  // --- textos --------------------------------------------------------------

  function updatedLabel() {
    if (!lastLoaded) return "";
    const seconds = Math.max(0, (Date.now() - lastLoaded) / 1000);
    if (seconds < 45) return "atualizado agora";
    return `atualizado há ${ago(new Date(lastLoaded).toISOString())}`;
  }

  function summary() {
    if (loading && !project) return "carregando…";
    if (!project) {
      if (error && (error.code === "missing_config" || error.status === 412)) return "sem config";
      return error ? "sem conexão" : "";
    }
    const parts = [];
    if (view) parts.push(viewLabel(view));
    if (next) parts.push("primeiros 100");
    if (lastLoaded) parts.push(updatedLabel());
    if (error) parts.push("falha ao atualizar");
    return parts.join(" · ");
  }

  function renderMeta() {
    titleEl.textContent = project
      ? String(project.title || `Project #${project.number}`)
      : "Project";
    titleEl.title = project ? String(project.title || "") : "Board";
    totalEl.textContent = project
      ? `${items.length}${next ? "+" : ""} ${items.length === 1 ? "item" : "itens"}`
      : "—";
    stateEl.textContent = summary();
    refreshBtn.classList.toggle("is-busy", inFlight);
    refreshBtn.disabled = inFlight;
  }

  // --- estados -------------------------------------------------------------

  function loadingView() {
    const bars = [0, 1, 2].map(() => h("span", { class: "gpw-skel gpw-skel-bar" }));
    const rows = [0, 1, 2].map(() => h("span", { class: "gpw-skel gpw-skel-row" }));
    return h("div", { class: "gpw-loading", role: "status", "aria-label": "Carregando board" },
      h("span", { class: "gpw-sr" }, "Carregando board…"),
      ...bars,
      ...rows);
  }

  function errorView() {
    const missing = error && (error.code === "missing_config" || error.status === 412);
    const title = missing
      ? "Project do GitHub não configurado."
      : "Não foi possível carregar o board.";
    const detail = missing
      ? "Escolha a organização e o Project nas configurações do módulo."
      : errorText(error);
    return h("div", { class: "gpw-panel gpw-error", role: "alert" },
      h("p", { class: "gpw-panel-title" }, title),
      h("p", { class: "gpw-panel-detail" }, detail),
      h("div", { class: "gpw-actions" },
        h("button", {
          type: "button",
          class: "gpw-btn",
          onclick: () => load({ quiet: false }),
        }, "Tentar de novo"),
        missing
          ? h("a", {
            class: "gpw-cta",
            href: "/modules/github-projects",
            "data-link": "",
          }, "Configurar Project")
          : h("a", { class: "gpw-cta", href: "/board", "data-link": "" }, "Abrir Board")));
  }

  function noViewsView() {
    return h("div", { class: "gpw-panel" },
      h("p", { class: "gpw-panel-title" }, "Este Project ainda não tem views."),
      h("p", { class: "gpw-panel-detail" }, "Crie uma view no GitHub para ver as contagens aqui."),
      h("div", { class: "gpw-actions" },
        h("a", { class: "gpw-cta", href: "/board", "data-link": "" }, "Abrir Board"),
        h("a", {
          class: "gpw-cta",
          href: "/modules/github-projects",
          "data-link": "",
        }, "Configurar Project")));
  }

  function itemRow(item) {
    const title = String((item && item.title) || "(sem título)");
    const status = String((item && item.status) || "").trim();
    const ref = repoRef(item);
    const url = safeHttp(item && item.url);

    const children = [
      h("span", { class: "gpw-item-main" },
        h("span", { class: "gpw-item-title" }, title),
        ref ? h("span", { class: "gpw-item-ref" }, ref) : null),
      status ? pill(status, statusTone(item && item.status_color)) : null,
    ];

    if (url) {
      return h("a", {
        class: "gpw-item",
        href: url,
        target: "_blank",
        rel: "noopener",
        title,
      }, ...children);
    }
    return h("a", {
      class: "gpw-item",
      href: boardHref(view),
      "data-link": "",
      title,
    }, ...children);
  }

  function contentView() {
    const groups = statusGroups(project, items);
    const max = Math.max(1, ...groups.map((group) => group.count));
    const bars = groups.map((group) => {
      const percent = group.count ? Math.max(4, Math.round((group.count / max) * 100)) : 0;
      const bar = h("div", {
        class: "gpw-bar",
        role: "listitem",
        title: `${group.name}: ${group.count}`,
      },
        h("div", { class: "gpw-bar-top" },
          h("span", { class: "gpw-dot", "aria-hidden": "true" }),
          h("span", { class: "gpw-bar-name" }, group.name),
          h("span", { class: "gpw-bar-count" }, String(group.count))),
        h("div", { class: "gpw-track", "aria-hidden": "true" },
          h("span", { class: "gpw-fill", style: `width:${percent}%` })));
      if (group.color) bar.style.setProperty("--gpw-status", group.color);
      return bar;
    });

    const rows = items.slice(0, LIST_LIMIT).map(itemRow);
    const list = rows.length
      ? h("div", { class: "gpw-list", role: "list", "aria-label": "Primeiros itens da view" }, ...rows)
      : null;
    const empty = items.length
      ? null
      : h("p", { class: "gpw-empty" }, "Nenhum item nesta view.");

    return h("div", { class: "gpw-content" },
      h("div", {
        class: "gpw-bars",
        role: "list",
        "aria-label": "Itens por status",
      }, ...bars),
      empty,
      list);
  }

  function render() {
    renderMeta();
    if (loading && !project && !items.length) {
      body.replaceChildren(loadingView());
      return;
    }
    if (error && !project) {
      body.replaceChildren(errorView());
      return;
    }
    if (error && !lastLoaded) {
      body.replaceChildren(errorView());
      return;
    }
    if (loading && !lastLoaded) {
      body.replaceChildren(loadingView());
      return;
    }
    if (project && !view) {
      body.replaceChildren(noViewsView());
      return;
    }
    if (!project) {
      body.replaceChildren(loadingView());
      return;
    }
    body.replaceChildren(contentView());
  }

  // --- carregar ------------------------------------------------------------

  async function load({ quiet = false, manual = false } = {}) {
    if (!alive) return;
    if (inFlight) {
      schedule();
      return;
    }
    inFlight = true;
    if (!quiet) {
      loading = true;
      error = null;
      render();
    } else if (manual) {
      stateEl.textContent = "atualizando…";
      renderMeta();
    }

    try {
      const meta = await loadProject();
      if (!alive) return;
      project = meta;
      view = pickView(project, normalize(payloadOf(element)).view);
      if (!view) {
        items = [];
        next = null;
        error = null;
        lastLoaded = Date.now();
        return;
      }
      const data = await request(`${API}/items?view=${encodeURIComponent(view.number)}`);
      if (!alive) return;
      items = data && Array.isArray(data.items) ? data.items : [];
      next = data && data.next ? data.next : null;
      error = null;
      lastLoaded = Date.now();
    } catch (err) {
      if (!alive) return;
      // Mantem o ultimo conteudo bom; o rodape avisa que o refresh falhou.
      error = err;
    } finally {
      if (!alive) return;
      inFlight = false;
      loading = false;
      render();
      schedule();
    }
  }

  // --- eventos do bloco ----------------------------------------------------

  root.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    api.select();
  });
  root.addEventListener("keydown", (event) => event.stopPropagation());
  root.addEventListener("wheel", (event) => event.stopPropagation(), { passive: true });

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

// --- inspetor --------------------------------------------------------------

function inspector(element, api) {
  ensureCss();

  const select = h("select", {
    class: "gpw-insp-select",
    "aria-label": "View do Project",
  });
  const note = h("p", { class: "gpw-insp-note" });
  note.hidden = true;

  const section = h("section", { class: "cv-insp-section gpw-insp" },
    h("h3", { class: "cv-insp-label" }, "Board"),
    h("div", { class: "cv-group" },
      h("label", { class: "cv-field gpw-insp-field" },
        h("span", null, "View"),
        select),
      h("div", { class: "cv-insp-line gpw-insp-config" },
        h("span", null, "Project"),
        h("a", {
          class: "gpw-insp-link",
          href: "/modules/github-projects",
          "data-link": "",
          title: "Configurar organização e Project",
        }, "Configurar Project"))),
    note);

  function paint(projectData) {
    // Pode ser chamado antes de o inspetor anexar a secao; so a resposta
    // assincrona precisa conferir isConnected.
    const views = viewList(projectData);
    if (!views.length) {
      select.disabled = true;
      select.replaceChildren(h("option", { value: "0" }, "Project sem views"));
      note.hidden = false;
      note.textContent = "Crie uma view no GitHub para escolher aqui.";
      return;
    }
    const wanted = normalize(payloadOf(element)).view;
    const chosen = views.find((view) => view.number === wanted) || views[0];
    select.disabled = false;
    select.replaceChildren(...views.map((view) => h("option", {
      value: String(view.number),
    }, viewLabel(view))));
    select.value = String(chosen.number);
    note.hidden = true;
    note.textContent = "";
  }

  function fail(err) {
    const missing = err && (err.code === "missing_config" || err.status === 412);
    select.disabled = true;
    select.replaceChildren(h("option", { value: "0" }, missing ? "Sem config" : "Indisponível"));
    note.hidden = false;
    note.textContent = missing
      ? "Project do GitHub não configurado."
      : "Não foi possível carregar as views.";
  }

  select.addEventListener("change", () => {
    const number = Number(select.value);
    if (!Number.isFinite(number) || number <= 0) return;
    if (number === normalize(payloadOf(element)).view) return;
    api.update({ view: number }, { rerender: true, history: true });
  });

  const cached = cachedProject();
  if (cached) {
    paint(cached);
  } else {
    select.disabled = true;
    select.replaceChildren(h("option", { value: "0" }, "Carregando views…"));
    loadProject()
      .then((projectData) => {
        if (!section.isConnected) return;
        paint(projectData);
      })
      .catch((err) => {
        if (!section.isConnected) return;
        fail(err);
      });
  }

  return [section];
}

function onRemove() {}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["board"] = {
  label: "Board",
  group: "GitHub",
  color: "#7c93ff",
  icon: "kanban",
  w: 520,
  h: 380,
  defaults: () => ({ view: 0 }),
  normalize,
  build,
  inspector,
  onRemove,
};
