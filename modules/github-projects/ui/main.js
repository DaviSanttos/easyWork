import { fill, labelChip, pill, toggle } from "/web/ui.js";

const LAYOUT_KEY = "easywork.board.layout"; // "table" | "cards" | "board" (preferencia sua, vale para todas as views)
const VIEW_KEY = "easywork.board.view";
const MODE_KEY = "easywork.board.mode"; // "more" | "all"
const MINE_KEY = "easywork.board.mineFirst";
const SORT_KEY = "easywork.board.sort.";
const TTL_MS = 15000;
const TICK_MS = 1000;
const CACHE = new Map(); // org|project|view|mode -> { items, next, pagesLoaded, savedAt }

let activeGeneration = 0;
let activeTimer = null;
let activeVisibility = null;

// Cada recurso opcional vive numa extensao propria (aba Extensoes).
const FEATURES = {
  cache: false,
  priority: false,
  sort: false,
  cards: false,
  bestOrder: false,
};

const FEATURE_CSS = {
  cache: "/modules/perfectview/ui/cache.css",
  sort: "/modules/perfectview/ui/sort.css",
  cards: "/modules/perfectview/ui/cards.css",
};

function ensureCss(href, key) {
  const attr = `data-ew-css-${key}`;
  if (document.querySelector(`link[${attr}="1"]`)) return;
  const linkEl = document.createElement("link");
  linkEl.rel = "stylesheet";
  linkEl.href = href;
  linkEl.setAttribute(attr, "1");
  document.head.append(linkEl);
}

function readSort(view) {
  try {
    const raw = localStorage.getItem(`${SORT_KEY}${view}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.key === "string" && (parsed.dir === "asc" || parsed.dir === "desc")) return parsed;
  } catch { /* preferencia invalida: volta ao padrao */ }
  return null;
}

export async function mount(el, ctx) {
  const units = ctx.units instanceof Set ? ctx.units : new Set();
  FEATURES.cache = units.has("perfectview.cache");
  FEATURES.priority = units.has("perfectview.priority");
  FEATURES.sort = units.has("perfectview.sort");
  FEATURES.cards = units.has("perfectview.cards");
  FEATURES.bestOrder = units.has("perfectview.order");
  for (const key of Object.keys(FEATURE_CSS)) {
    if (FEATURES[key]) ensureCss(FEATURE_CSS[key], key);
  }

  const gen = ++activeGeneration;
  if (activeTimer) { clearInterval(activeTimer); activeTimer = null; }
  if (activeVisibility) { document.removeEventListener("visibilitychange", activeVisibility); activeVisibility = null; }

  const { h } = ctx;
  let cardView = null;
  if (FEATURES.cards) {
    try { cardView = await import("/modules/perfectview/ui/cards.js"); } catch { cardView = null; }
  }

  let org = "";
  try { org = (await ctx.core("/api/modules/github-projects/config")).org || ""; } catch { /* chave fica sem org */ }
  if (gen !== activeGeneration) return;

  let project;
  try {
    project = await ctx.api("/project");
  } catch (err) {
    if (gen !== activeGeneration) return;
    if (err.code === "missing_config") return pickProject(el, ctx);
    el.replaceChildren(ctx.errorView(err));
    return;
  }
  if (gen !== activeGeneration) return;

  const statusOrder = new Map();
  for (const f of project.fields || []) {
    if (f && f.name === "Status" && Array.isArray(f.options)) {
      f.options.forEach((o, i) => { if (o && o.name) statusOrder.set(o.name, i); });
    }
  }

  let bestOrderCfg = {};
  if (FEATURES.bestOrder) {
    try { bestOrderCfg = await ctx.core("/api/modules/perfectview/config") || {}; } catch { /* usa ordem do Project */ }
  }
  if (gen !== activeGeneration) return;

  const normalizeStatus = (value) => String(value || "")
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  const customOrder = String(bestOrderCfg.status_order || "")
    .split(/[,\n;]+/).map(normalizeStatus).filter(Boolean);

  function customRank(name) {
    const norm = normalizeStatus(name);
    for (let i = 0; i < customOrder.length; i += 1) {
      const entry = customOrder[i];
      if (norm === entry || norm.startsWith(`${entry} `)) return i;
    }
    return -1;
  }

  let me = null;
  try { const s = await ctx.core("/api/github/status"); me = s.ok ? s.viewer.login : null; } catch { /* sem login: so esconde o chip */ }
  if (gen !== activeGeneration) return;

  // A view vem da URL *de agora* (nao de quando a pagina abriu), senao as abas nao trocam.
  const wanted = Number(new URLSearchParams(location.search).get("view")) || Number(localStorage.getItem(VIEW_KEY));
  const current = project.views.find((v) => v.number === wanted) || project.views[0];
  const storedLayout = localStorage.getItem(LAYOUT_KEY);
  const layout = FEATURES.cards && storedLayout === "cards"
    ? "cards"
    : storedLayout === "board" ? "board" : "table";
  const mode = FEATURES.cache && localStorage.getItem(MODE_KEY) === "all" ? "all" : "more";
  let mineFirst = FEATURES.priority && localStorage.getItem(MINE_KEY) !== "0";
  const shouldLoadAll = () => FEATURES.priority && mineFirst && !!me;
  // filtros ficam na URL (?status=..&assignee=..): sobrevivem a recarregar e a trocar de view
  const qs = new URLSearchParams(location.search);
  const state = {
    status: qs.get("status") || "",
    assignee: qs.get("assignee") || "",
    text: "",
    all: [],
    next: null,
    pagesLoaded: 0,
  };
  const NONE = "__none__";

  const cacheKey = FEATURES.cache && current ? `${org}|${project.number}|${current.number}|${mode}` : null;
  const cached = cacheKey ? CACHE.get(cacheKey) : null;
  let lastUpdated = cached ? cached.savedAt : 0;
  let lastAttemptAt = 0;
  let lastError = null;
  let inflight = false;
  if (cached) {
    state.all = cached.items.slice();
    state.next = cached.next;
    state.pagesLoaded = cached.pagesLoaded;
  }
  let sort = FEATURES.sort && current ? readSort(current.number) : null;

  const body = h("div");
  const foot = h("div", { class: "row more" });
  const statusBar = h("div", { class: "board-status" });
  const notice = h("div", { class: "board-notice" });
  const minePill = h("span", { class: "board-mine" });

  const urlFor = (n) => {
    const p = new URLSearchParams({ view: String(n) });
    if (state.status) p.set("status", state.status);
    if (state.assignee) p.set("assignee", state.assignee);
    return `/board?${p}`;
  };
  const gotoView = (n) => {
    localStorage.setItem(VIEW_KEY, String(n));
    history.replaceState({}, "", urlFor(n));
    mount(el, ctx);
  };
  const setLayout = (l) => { localStorage.setItem(LAYOUT_KEY, l); mount(el, ctx); };
  const setMode = (m) => { localStorage.setItem(MODE_KEY, m); mount(el, ctx); };

  const tabs = h("div", { class: "tabs" }, project.views.map((v) => h("button", {
    class: `tab${current && v.number === current.number ? " on" : ""}`,
    onclick: () => gotoView(v.number),
  }, v.name)));

  const search = h("input", { type: "text", placeholder: "Filtrar por texto, repo ou label", oninput: (e) => { state.text = e.target.value.toLowerCase(); draw(); } });
  const statusSel = h("select", { title: "Status", onchange: (e) => { state.status = e.target.value; sync(); draw(); } });
  const assigneeSel = h("select", { title: "Responsavel", onchange: (e) => { state.assignee = e.target.value; sync(); draw(); } });
  const sync = () => history.replaceState({}, "", urlFor(current.number));
  // E4EbyE ligado: o filtro "Eu (...)" ja vem selecionado ao abrir o board.
  if (FEATURES.priority && mineFirst && me && !qs.has("assignee")) {
    state.assignee = me;
    sync();
  }
  const clear = h("button", { class: "linkbtn", onclick: () => { state.status = ""; state.assignee = ""; state.text = ""; search.value = ""; sync(); draw(); } }, "Limpar filtros");
  const seg = h("div", { class: "seg" },
    h("button", { class: layout === "table" ? "on" : "", onclick: () => setLayout("table") }, "Tabela"),
    FEATURES.cards ? h("button", { class: layout === "cards" ? "on" : "", onclick: () => setLayout("cards") }, "Cards") : null,
    h("button", { class: layout === "board" ? "on" : "", onclick: () => setLayout("board") }, "Quadro"));
  const modeSeg = h("div", { class: "seg" },
    h("button", { class: mode === "more" ? "on" : "", onclick: () => setMode("more") }, "Carregar mais"),
    h("button", { class: mode === "all" ? "on" : "", onclick: () => setMode("all") }, "Carregar tudo"));
  const mineToggle = toggle(mineFirst, (on) => {
    mineFirst = on;
    localStorage.setItem(MINE_KEY, on ? "1" : "0");
    if (on && me && !state.assignee) { state.assignee = me; sync(); }
    if (on && shouldLoadAll() && state.next) loadAll();
    else draw();
  }, !me);

  el.replaceChildren(
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Board"),
      h("div", { class: "row" }, h("h1", null, project.title), h("span", { class: "spacer" }),
        h("a", { href: project.url, target: "_blank", rel: "noopener" }, "Abrir no GitHub"),
        h("button", { onclick: () => pickProject(el, ctx) }, "Trocar Project"),
        h("button", { onclick: () => pickOrg(el, ctx) }, "Trocar organizacao"),
        h("button", { onclick: () => refreshData({ quiet: state.all.length > 0 }) }, "Atualizar"))),
    tabs,
    current && current.filter ? h("div", { class: "view-filter" }, "Filtro da view: ", h("code", null, current.filter)) : null,
    h("div", { class: "row" }, search, statusSel, assigneeSel, clear, h("span", { class: "spacer" }),
      ...(FEATURES.priority ? [
        minePill,
        h("div", { class: "row small" }, mineToggle, h("span", null, "Atribuídos a mim primeiro")),
      ] : []),
      ...(FEATURES.cache ? [h("span", { class: "muted small" }, "Modo:"), modeSeg] : []),
      seg),
    ...(FEATURES.cache ? [h("div", { class: "row board-meta" }, statusBar, notice)] : []),
    body, foot,
  );
  if (!current) { body.replaceChildren(h("div", { class: "notice" }, "Este Project nao tem views.")); return; }

  const q = (after, refresh) => `/items?view=${current.number}` +
    (after ? `&after=${encodeURIComponent(after)}` : "") + (refresh ? "&refresh=1" : "");

  async function getPage(after, refresh) {
    const data = await ctx.api(q(after, refresh));
    return gen === activeGeneration ? data : null; // resposta de mount antigo: descarta
  }

  // Busca `maxPages` paginas a partir de `startAfter`; devolve a lista final e o cursor.
  async function fetchInto({ startAfter = null, maxPages = 1, refresh = false, replace = false, onProgress } = {}) {
    const items = replace ? [] : state.all.slice();
    let after = startAfter;
    let pages = 0;
    let next = replace ? null : state.next;
    while (pages < Math.min(maxPages, 20)) {
      const data = await getPage(after, refresh);
      if (!data) return null;
      items.push(...(data.items || []));
      pages += 1;
      next = data.next;
      if (onProgress) onProgress(items.length, pages);
      if (!next) break;
      after = next;
    }
    return { items, next, pages };
  }

  function saveCache() {
    if (!FEATURES.cache || !cacheKey) return;
    CACHE.set(cacheKey, { items: state.all.slice(), next: state.next, pagesLoaded: state.pagesLoaded, savedAt: lastUpdated });
  }

  function updateStatus() {
    if (!FEATURES.cache) return;
    const visible = document.visibilityState === "visible";
    const secs = lastUpdated ? Math.floor((Date.now() - lastUpdated) / 1000) : null;
    fill(statusBar,
      h("span", { class: "muted" }, secs == null ? (inflight ? "Carregando itens..." : "Ainda não atualizado") : `Atualizado há ${secs}s`),
      h("span", { class: `refresh-dot${inflight ? " busy" : visible ? " on" : ""}`, title: visible ? "Atualização automática a cada 15s" : "Atualização automática pausada (aba oculta)" }),
      h("span", { class: "muted small" }, inflight ? "atualizando" : visible ? "Auto 15s" : "auto pausado"));
    if (lastError) {
      fill(notice, h("span", { class: "pill bad", title: (lastError && lastError.message) || "" }, "Falha ao atualizar; exibindo dados em cache"));
    } else {
      fill(notice);
    }
  }

  async function refreshData({ quiet = true } = {}) {
    if (inflight) return;
    const hadCache = lastUpdated > 0;
    inflight = true;
    lastAttemptAt = Date.now();
    updateStatus();
    if (!quiet && !hadCache) body.replaceChildren(h("div", { class: "skeleton" }, "Carregando itens..."));
    try {
      const maxPages = FEATURES.cache
        ? (mode === "all" || shouldLoadAll() ? 20 : Math.max(state.pagesLoaded, 1))
        : (shouldLoadAll() ? 20 : 1);
      const result = await fetchInto({
        startAfter: null, maxPages, refresh: true, replace: true,
        onProgress: (n, p) => { if (mode === "all") foot.replaceChildren(h("span", { class: "muted small" }, `Carregando... ${n} itens (${p} paginas)`)); },
      });
      if (!result || gen !== activeGeneration) return;
      state.all = result.items;
      state.next = result.next;
      state.pagesLoaded = result.pages;
      lastUpdated = Date.now();
      lastError = null;
      saveCache();
      const y = window.scrollY;
      draw();
      window.scrollTo(0, y);
    } catch (err) {
      if (gen !== activeGeneration) return;
      lastError = err;
      if (!hadCache) {
        body.replaceChildren(ctx.errorView(err));
        state.next = null;
      }
      // com dados em cache o board continua na tela; o aviso discreto fica no status
    } finally {
      if (gen === activeGeneration) {
        inflight = false;
        updateStatus();
      }
    }
  }

  async function initialLoad() {
    inflight = true;
    lastAttemptAt = Date.now();
    body.replaceChildren(h("div", { class: "skeleton" }, "Carregando itens..."));
    updateStatus();
    try {
      const maxPages = (FEATURES.cache && mode === "all") || shouldLoadAll() ? 20 : 1;
      const result = await fetchInto({
        startAfter: null, maxPages, refresh: false, replace: true,
        onProgress: (n, p) => { if (mode === "all") foot.replaceChildren(h("span", { class: "muted small" }, `Carregando... ${n} itens (${p} paginas)`)); },
      });
      if (!result || gen !== activeGeneration) return;
      state.all = result.items;
      state.next = result.next;
      state.pagesLoaded = result.pages;
      lastUpdated = Date.now();
      lastError = null;
      saveCache();
      draw();
    } catch (err) {
      if (gen !== activeGeneration) return;
      body.replaceChildren(ctx.errorView(err));
      state.next = null;
    } finally {
      if (gen === activeGeneration) {
        inflight = false;
        updateStatus();
      }
    }
  }

  async function loadMore() {
    if (inflight || !state.next) return;
    inflight = true;
    lastAttemptAt = Date.now();
    updateStatus();
    try {
      const result = await fetchInto({ startAfter: state.next, maxPages: 1, refresh: false, replace: false });
      if (!result || gen !== activeGeneration) return;
      state.all = result.items;
      state.next = result.next;
      state.pagesLoaded += result.pages;
      lastError = null;
      saveCache();
      draw();
    } catch (err) {
      if (gen !== activeGeneration) return;
      lastError = err;
    } finally {
      if (gen === activeGeneration) {
        inflight = false;
        updateStatus();
      }
    }
  }

  async function loadAll() {
    if (inflight || !state.next) return;
    inflight = true;
    lastAttemptAt = Date.now();
    updateStatus();
    try {
      const result = await fetchInto({
        startAfter: state.next, maxPages: 20, refresh: false, replace: false,
        onProgress: (n, p) => foot.replaceChildren(h("span", { class: "muted small" }, `Carregando... ${n} itens (${p} paginas)`)),
      });
      if (!result || gen !== activeGeneration) return;
      state.all = result.items;
      state.next = result.next;
      state.pagesLoaded += result.pages;
      lastError = null;
      saveCache();
      draw();
    } catch (err) {
      if (gen !== activeGeneration) return;
      lastError = err;
    } finally {
      if (gen === activeGeneration) {
        inflight = false;
        updateStatus();
      }
    }
  }

  const colorClass = (c) => (c ? `c-${c}` : "");
  const repoRef = (it) => (it.repo ? `${it.repo}${it.number ? `#${it.number}` : ""}` : "rascunho");
  const link = (it) => (it.url ? h("a", { href: it.url, target: "_blank", rel: "noopener" }, it.title) : it.title);

  function titleBlock(it) {
    return h("div", { class: "t-title" },
      h("div", { class: "muted small" }, repoRef(it), it.state === "closed" ? " · fechada" : ""),
      h("div", null, link(it)),
      it.labels.length ? h("div", { class: "meta" }, ...it.labels.map((l) => labelChip(l, it.label_colors?.[l]))) : null);
  }

  function valueFor(col, it) {
    switch (col.type) {
      case "TITLE":
        return titleBlock(it);
      case "ASSIGNEES":
        return h("span", { class: "muted" }, it.assignees.map((a) => `@${a}`).join(" "));
      case "SINGLE_SELECT": {
        const v = it.fields[col.name];
        return v ? h("span", { class: `pill ${colorClass(col.name === "Status" ? it.status_color : null)}` }, v) : "";
      }
      case "LINKED_PULL_REQUESTS":
        return h("div", { class: "meta" }, it.prs.map((p) =>
          h("a", { class: "pill", href: p.url, target: "_blank", rel: "noopener", title: p.repo }, `#${p.number}`)));
      case "SUB_ISSUES_PROGRESS":
        return h("span", { class: "muted" }, it.progress ? `${it.progress.completed}/${it.progress.total}` : "");
      case "LABELS":
        return h("span", null, it.labels.map((l) => labelChip(l, it.label_colors?.[l])));
      case "REPOSITORY":
        return h("span", { class: "muted" }, it.repo);
      default:
        return h("span", { class: "muted" }, it.fields[col.name] || "");
    }
  }

  function cell(col, it) {
    const cls = col.type === "TITLE" ? "t-title" : (col.type === "ASSIGNEES" || col.type === "SUB_ISSUES_PROGRESS" || col.type === "REPOSITORY" || col.type === "SINGLE_SELECT") ? "muted" : "";
    return h("td", { class: cls }, valueFor(col, it));
  }

  function kanbanCard(it) {
    return h("div", { class: "item" },
      h("div", { class: "meta" }, repoRef(it), it.type === "PullRequest" ? pill("PR", "accent") : null),
      h("span", { class: "t" }, link(it)),
      h("div", { class: "meta" }, ...it.labels.map((l) => labelChip(l, it.label_colors?.[l])), ...it.assignees.map((a) => h("span", null, `@${a}`))));
  }

  function columns() {
    return current.columns.length ? current.columns : [
      { name: "Title", type: "TITLE" }, { name: "Assignees", type: "ASSIGNEES" }, { name: "Status", type: "SINGLE_SELECT" }];
  }

  const columnKey = (c) => (c.type === "TITLE" ? "TITLE" : `${c.type}:${c.name}`);

  const sortValue = (col, it) => {
    switch (col.type) {
      case "TITLE": return it.title || "";
      case "ASSIGNEES": return (it.assignees || []).join(" ");
      case "SINGLE_SELECT": return col.name === "Status" ? (it.status || "") : (it.fields[col.name] || "");
      case "LABELS": return (it.labels || []).join(" ");
      case "REPOSITORY": return it.repo || "";
      default: return it.fields[col.name] || "";
    }
  };

  function compareItems(col, a, b, dir) {
    const sign = dir === "desc" ? -1 : 1;
    if (col.type === "LINKED_PULL_REQUESTS") {
      const ap = a.prs || [], bp = b.prs || [];
      if (!ap.length && !bp.length) return 0;
      if (!ap.length) return 1; // sem PR por ultimo
      if (!bp.length) return -1;
      const byCount = (ap.length - bp.length) * sign;
      if (byCount) return byCount;
      const minA = Math.min(...ap.map((p) => p.number || 0));
      const minB = Math.min(...bp.map((p) => p.number || 0));
      return (minA - minB) * sign;
    }
    if (col.type === "SUB_ISSUES_PROGRESS") {
      const ap = a.progress, bp = b.progress;
      if (!ap && !bp) return 0;
      if (!ap) return 1; // sem progresso por ultimo
      if (!bp) return -1;
      const pa = ap.total ? ap.completed / ap.total : 0;
      const pb = bp.total ? bp.completed / bp.total : 0;
      const byPercent = (pa - pb) * sign;
      if (byPercent) return byPercent;
      return ((ap.total || 0) - (bp.total || 0)) * sign;
    }
    const av = sortValue(col, a);
    const bv = sortValue(col, b);
    if (!av && !bv) return 0;
    if (!av) return 1; // vazio por ultimo
    if (!bv) return -1;
    return av.localeCompare(bv, "pt-BR", { numeric: true, sensitivity: "base" }) * sign;
  }

  function sortRows(rows, activeSort) {
    const col = columns().find((c) => columnKey(c) === activeSort.key);
    if (!col) return rows;
    return rows
      .map((it, i) => ({ it, i }))
      .sort((a, b) => compareItems(col, a.it, b.it, activeSort.dir) || (a.i - b.i)) // desempate estavel: ordem original
      .map((x) => x.it);
  }

  function mineFirstRows(rows) {
    const mine = [], others = [];
    for (const it of rows) (me && it.assignees.includes(me) ? mine : others).push(it);
    return mine.concat(others);
  }

  function bestOrderRows(rows) {
    const rank = (it) => {
      const name = it.status || "";
      if (!name) return [20000, ""];
      const custom = customRank(name);
      if (custom >= 0) return [custom, name];
      const idx = statusOrder.get(name);
      return [1000 + (idx == null ? 10000 : idx), name];
    };
    return rows
      .map((it, i) => ({ it, i }))
      .sort((a, b) => {
        const ra = rank(a.it), rb = rank(b.it);
        if (ra[0] !== rb[0]) return ra[0] - rb[0];
        if (ra[1] !== rb[1]) return ra[1].localeCompare(rb[1], "pt-BR", { numeric: true, sensitivity: "base" });
        return a.i - b.i;
      })
      .map((x) => x.it);
  }

  function cycleSort(key) {
    if (!sort || sort.key !== key) sort = { key, dir: "asc" };
    else if (sort.dir === "asc") sort = { key, dir: "desc" };
    else sort = null;
    if (sort) localStorage.setItem(`${SORT_KEY}${current.number}`, JSON.stringify(sort));
    else localStorage.removeItem(`${SORT_KEY}${current.number}`);
    draw();
  }

  function headerCell(col) {
    const label = col.type === "TITLE" ? "Item" : col.name;
    if (!FEATURES.sort) return h("th", { scope: "col" }, label);
    const key = columnKey(col);
    const active = sort && sort.key === key;
    return h("th", {
      scope: "col",
      class: `th-sort${active ? " on" : ""}`,
      "aria-sort": active ? (sort.dir === "asc" ? "ascending" : "descending") : "none",
      tabindex: "0",
      title: "Clique para ordenar",
      onclick: () => cycleSort(key),
      onkeydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); cycleSort(key); } },
    }, h("span", null, label),
      h("span", { class: "sort-arrow", "aria-hidden": "true" }, active ? (sort.dir === "asc" ? "▲" : "▼") : "↕"));
  }

  function fillFilters() {
    const statuses = new Map(), people = new Map();
    let unassigned = 0;
    for (const it of state.all) {
      const s = it.status || "Sem status";
      statuses.set(s, (statuses.get(s) || 0) + 1);
      if (!it.assignees.length) unassigned++;
      for (const a of it.assignees) people.set(a, (people.get(a) || 0) + 1);
    }
    const opt = (value, label, sel) => h("option", { value, selected: sel === value }, label);
    statusSel.replaceChildren(opt("", "Todos os status", state.status),
      ...[...statuses].map(([s, n]) => opt(s, `${s} (${n})`, state.status)));
    assigneeSel.replaceChildren(opt("", "Todos os responsaveis", state.assignee),
      ...(me ? [opt(me, `Eu (${me})`, state.assignee)] : []),
      opt(NONE, `Sem responsavel (${unassigned})`, state.assignee),
      ...[...people].filter(([a]) => a !== me).sort((a, b) => b[1] - a[1]).map(([a, n]) => opt(a, `@${a} (${n})`, state.assignee)));
    // valor vindo da URL que ainda nao existe nos itens carregados: mantem como opcao
    if (state.status && !statuses.has(state.status)) statusSel.append(opt(state.status, state.status, state.status));
    if (state.assignee && state.assignee !== NONE && !people.has(state.assignee) && state.assignee !== me) assigneeSel.append(opt(state.assignee, `@${state.assignee}`, state.assignee));
    statusSel.value = state.status;
    assigneeSel.value = state.assignee;
  }

  const matches = (it) =>
    (!state.status || (it.status || "Sem status") === state.status) &&
    (!state.assignee || (state.assignee === NONE ? !it.assignees.length : it.assignees.includes(state.assignee))) &&
    (!state.text || `${it.title} ${it.repo} ${it.labels.join(" ")}`.toLowerCase().includes(state.text));

  function draw() {
    fillFilters();
    const filtered = state.all.filter(matches);
    const mineCount = FEATURES.priority && me ? filtered.filter((it) => it.assignees.includes(me)).length : 0;
    fill(minePill, FEATURES.priority && mineCount ? pill(`${mineCount} meus`, "accent") : null);

    let rows = filtered;
    const activeSort = FEATURES.sort && sort && columns().some((c) => columnKey(c) === sort.key) ? sort : null;
    if (activeSort) rows = sortRows(filtered, activeSort);
    else if (FEATURES.priority && mineFirst && me) {
      // O toggle "Atribuídos a mim primeiro" e global; dentro de cada grupo
      // (meus/outros) o BestOrder mantem a ordem de Status.
      rows = mineFirstRows(FEATURES.bestOrder ? bestOrderRows(filtered) : filtered);
    } else if (FEATURES.bestOrder) rows = bestOrderRows(filtered);

    if (!rows.length) {
      body.replaceChildren(h("div", { class: "notice" }, state.next ? "Nada nos itens ja carregados com esses filtros. Use Carregar mais ou Carregar tudo." : "Nenhum item com esses filtros."));
    } else if (layout === "board") {
      const cols = new Map();
      for (const it of rows) { const k = it.status || "Sem status"; (cols.get(k) || cols.set(k, []).get(k)).push(it); }
      body.replaceChildren(h("div", { class: "cols" }, [...cols].map(([k, items]) =>
        h("div", { class: "col" }, h("div", { class: "col-head" }, k, h("span", { class: "muted" }, items.length)), items.map(kanbanCard)))));
    } else if (layout === "cards" && FEATURES.cards && cardView) {
      body.replaceChildren(cardView.renderCards({ h, rows, columns: columns(), valueFor }));
    } else {
      const cols = columns();
      body.replaceChildren(h("table", { class: "table" },
        h("thead", null, h("tr", null, cols.map(headerCell))),
        h("tbody", null, rows.map((it) => h("tr", null, cols.map((c) => cell(c, it)))))));
    }

    const filtering = state.status || state.assignee || state.text;
    const canLoad = state.next && mode === "more";
    fill(foot,
      h("span", { class: "muted small" }, `${rows.length} de ${state.all.length} carregados${state.next ? " (há mais)" : ""}`),
      filtering && state.next ? h("span", { class: "muted small" }, "· o filtro vale só para o que já foi carregado") : null,
      canLoad ? h("button", { onclick: loadMore }, "Carregar mais") : null,
      canLoad ? h("button", { onclick: loadAll }, "Carregar tudo") : null,
      mode === "all" ? h("span", { class: "muted small" }, "modo Carregar tudo: o Project inteiro (limite de 20 páginas)") : null,
      shouldLoadAll() && !state.next ? h("span", { class: "muted small" }, "E4EbyE: todos os itens carregados para priorizar") : null);
    updateStatus();
  }

  if (FEATURES.cache) {
    const timer = setInterval(() => {
      if (gen !== activeGeneration || !el.isConnected) { clearInterval(timer); return; }
      updateStatus();
      if (!lastUpdated || inflight || document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastUpdated >= TTL_MS && now - lastAttemptAt >= TTL_MS) refreshData({ quiet: true });
    }, TICK_MS);
    activeTimer = timer;

    activeVisibility = () => {
      if (gen !== activeGeneration || !el.isConnected) return;
      updateStatus();
      if (document.visibilityState !== "visible" || !lastUpdated || inflight) return;
      const now = Date.now();
      if (now - lastUpdated >= TTL_MS && now - lastAttemptAt >= TTL_MS) refreshData({ quiet: true });
    };
    document.addEventListener("visibilitychange", activeVisibility);
  }

  if (cached) {
    draw(); // pinta o cache na hora, sem skeleton
    if (Date.now() - lastUpdated >= TTL_MS || (shouldLoadAll() && state.next)) refreshData({ quiet: true });
  } else {
    initialLoad();
  }
}

async function pickProject(el, ctx) {
  const { h } = ctx;
  el.replaceChildren(h("div", { class: "skeleton" }, "Buscando Projects da organizacao..."));
  let data;
  try { data = await ctx.api("/projects"); }
  catch (err) {
    if (err.code === "missing_config") return pickOrg(el, ctx);
    el.replaceChildren(ctx.errorView(err)); return;
  }
  const select = h("select", null, data.projects.map((p) => h("option", { value: p.number }, `#${p.number} ${p.title}`)));
  const msg = h("span", { class: "muted small" });
  el.replaceChildren(
    h("header", { class: "page-head" }, h("div", { class: "crumb" }, "EasyWork / Board"), h("h1", null, "Escolha o Project do time"),
      h("div", { class: "muted" }, `Projects abertos em ${data.org}`)),
    h("section", { class: "card stack" }, select,
      h("div", { class: "row" }, h("button", { class: "primary", onclick: async () => {
        try {
          await ctx.core("/api/modules/github-projects/config", { method: "PUT", body: { project: select.value } });
          history.replaceState({}, "", "/board"); mount(el, ctx);
        } catch (e) { msg.textContent = e.message; }
      } }, "Usar este Project"), h("button", { onclick: () => pickOrg(el, ctx) }, "Trocar organizacao"), msg)),
  );
}

async function pickOrg(el, ctx) {
  const { h } = ctx;
  let orgs = [];
  try { orgs = (await ctx.api("/orgs")).orgs; } catch { /* sem lista: o campo de texto continua valendo */ }
  const input = h("input", { type: "text", placeholder: "ou digite o login da organizacao", autocomplete: "off" });
  const msg = h("span", { class: "muted small" });
  const select = orgs.length
    ? h("select", null, [h("option", { value: "" }, "Escolha uma das suas organizacoes"),
        ...orgs.map((o) => h("option", { value: o.login }, o.name ? `${o.login} (${o.name})` : o.login))])
    : null;
  const save = async () => {
    const org = input.value.trim() || (select ? select.value : "");
    if (!org) { msg.textContent = "Escolha ou digite uma organizacao."; return; }
    try {
      // o numero do Project pertence a organizacao: trocar de org limpa o Project escolhido
      await ctx.core("/api/modules/github-projects/config", { method: "PUT", body: { org, project: "" } });
      history.replaceState({}, "", "/board"); mount(el, ctx);
    } catch (e) { msg.textContent = e.message; }
  };
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") save(); });
  el.replaceChildren(
    h("header", { class: "page-head" }, h("div", { class: "crumb" }, "EasyWork / Board"), h("h1", null, "Qual organizacao do GitHub?"),
      h("div", { class: "muted" }, "Os Projects dela serao listados usando o seu login do gh.")),
    h("section", { class: "card stack" }, select, input,
      h("div", { class: "row" }, h("button", { class: "primary", onclick: save }, "Continuar"), msg)),
  );
}
