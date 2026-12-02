import { fill, pill } from "/web/ui.js";

const LAYOUT_KEY = "easywork.board.layout"; // "table" | "board" (preferencia sua, vale para todas as views)
const VIEW_KEY = "easywork.board.view";

export async function mount(el, ctx) {
  const { h } = ctx;
  let project;
  try {
    project = await ctx.api("/project");
  } catch (err) {
    if (err.code === "missing_config") return pickProject(el, ctx);
    el.replaceChildren(ctx.errorView(err));
    return;
  }

  let me = null;
  try { const s = await ctx.core("/api/github/status"); me = s.ok ? s.viewer.login : null; } catch { /* sem login: so esconde o chip */ }

  // A view vem da URL *de agora* (nao de quando a pagina abriu), senao as abas nao trocam.
  const wanted = Number(new URLSearchParams(location.search).get("view")) || Number(localStorage.getItem(VIEW_KEY));
  const current = project.views.find((v) => v.number === wanted) || project.views[0];
  const layout = localStorage.getItem(LAYOUT_KEY) === "board" ? "board" : "table";
  // filtros ficam na URL (?status=..&assignee=..): sobrevivem a recarregar e a trocar de view
  const qs = new URLSearchParams(location.search);
  const state = { status: qs.get("status") || "", assignee: qs.get("assignee") || "", text: "", all: [], next: null };
  const NONE = "__none__";
  const body = h("div");
  const foot = h("div", { class: "row more" });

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

  const tabs = h("div", { class: "tabs" }, project.views.map((v) => h("button", {
    class: `tab${current && v.number === current.number ? " on" : ""}`,
    onclick: () => gotoView(v.number),
  }, v.name)));

  const search = h("input", { type: "text", placeholder: "Filtrar por texto, repo ou label", oninput: (e) => { state.text = e.target.value.toLowerCase(); draw(); } });
  const statusSel = h("select", { title: "Status", onchange: (e) => { state.status = e.target.value; sync(); draw(); } });
  const assigneeSel = h("select", { title: "Responsavel", onchange: (e) => { state.assignee = e.target.value; sync(); draw(); } });
  const sync = () => history.replaceState({}, "", urlFor(current.number));
  const clear = h("button", { class: "linkbtn", onclick: () => { state.status = ""; state.assignee = ""; state.text = ""; search.value = ""; sync(); draw(); } }, "Limpar filtros");
  const seg = h("div", { class: "seg" },
    h("button", { class: layout === "table" ? "on" : "", onclick: () => setLayout("table") }, "Tabela"),
    h("button", { class: layout === "board" ? "on" : "", onclick: () => setLayout("board") }, "Quadro"));

  el.replaceChildren(
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Board"),
      h("div", { class: "row" }, h("h1", null, project.title), h("span", { class: "spacer" }),
        h("a", { href: project.url, target: "_blank", rel: "noopener" }, "Abrir no GitHub"),
        h("button", { onclick: () => pickProject(el, ctx) }, "Trocar Project"),
        h("button", { onclick: () => pickOrg(el, ctx) }, "Trocar organizacao"),
        h("button", { onclick: () => { state.all = []; load(true); } }, "Atualizar"))),
    tabs,
    current && current.filter ? h("div", { class: "view-filter" }, "Filtro da view: ", h("code", null, current.filter)) : null,
    h("div", { class: "row" }, search, statusSel, assigneeSel, clear, h("span", { class: "spacer" }), seg),
    body, foot,
  );
  if (!current) { body.replaceChildren(h("div", { class: "notice" }, "Este Project nao tem views.")); return; }

  const q = (after, refresh) => `/items?view=${current.number}` +
    (after ? `&after=${encodeURIComponent(after)}` : "") + (refresh ? "&refresh=1" : "");

  async function load(refresh = false, quiet = false) {
    if (!quiet) foot.replaceChildren();
    if (!state.all.length) body.replaceChildren(h("div", { class: "skeleton" }, "Carregando itens..."));
    try {
      const data = await ctx.api(q(state.next && !refresh ? state.next : null, refresh));
      state.all = refresh ? data.items : state.all.concat(data.items);
      state.next = data.next;
    } catch (err) { body.replaceChildren(ctx.errorView(err)); state.next = null; return; }
    if (!quiet) draw();
  }

  async function loadAll() {
    for (let i = 0; i < 20 && state.next; i++) {
      foot.replaceChildren(h("span", { class: "muted small" }, `Carregando... ${state.all.length} itens`));
      await load(false, true);
    }
    draw();
  }

  const colorClass = (c) => (c ? `c-${c}` : "");
  const repoRef = (it) => (it.repo ? `${it.repo}${it.number ? `#${it.number}` : ""}` : "rascunho");
  const link = (it) => (it.url ? h("a", { href: it.url, target: "_blank", rel: "noopener" }, it.title) : it.title);

  function cell(col, it) {
    switch (col.type) {
      case "TITLE":
        return h("td", { class: "t-title" },
          h("div", { class: "muted small" }, repoRef(it), it.state === "closed" ? " · fechada" : ""),
          h("div", null, link(it)),
          it.labels.length ? h("div", { class: "meta" }, ...it.labels.map((l) => h("span", { class: "label" }, l))) : null);
      case "ASSIGNEES":
        return h("td", { class: "muted" }, it.assignees.map((a) => `@${a}`).join(" "));
      case "SINGLE_SELECT": {
        const v = it.fields[col.name];
        return h("td", null, v ? h("span", { class: `pill ${colorClass(col.name === "Status" ? it.status_color : null)}` }, v) : "");
      }
      case "LINKED_PULL_REQUESTS":
        return h("td", null, h("div", { class: "meta" }, it.prs.map((p) =>
          h("a", { class: "pill", href: p.url, target: "_blank", rel: "noopener", title: p.repo }, `#${p.number}`))));
      case "SUB_ISSUES_PROGRESS":
        return h("td", { class: "muted" }, it.progress ? `${it.progress.completed}/${it.progress.total}` : "");
      case "LABELS":
        return h("td", null, it.labels.map((l) => h("span", { class: "label" }, l)));
      case "REPOSITORY":
        return h("td", { class: "muted" }, it.repo);
      default:
        return h("td", { class: "muted" }, it.fields[col.name] || "");
    }
  }

  function card(it) {
    return h("div", { class: "item" },
      h("div", { class: "meta" }, repoRef(it), it.type === "PullRequest" ? pill("PR", "accent") : null),
      h("span", { class: "t" }, link(it)),
      h("div", { class: "meta" }, ...it.labels.map((l) => h("span", { class: "label" }, l)), ...it.assignees.map((a) => h("span", null, `@${a}`))));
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
    const rows = state.all.filter(matches);
    if (!rows.length) {
      body.replaceChildren(h("div", { class: "notice" }, state.next ? "Nada nos itens ja carregados com esses filtros. Use Carregar mais ou Carregar tudo." : "Nenhum item com esses filtros."));
    } else if (layout === "board") {
      const cols = new Map();
      for (const it of rows) { const k = it.status || "Sem status"; (cols.get(k) || cols.set(k, []).get(k)).push(it); }
      body.replaceChildren(h("div", { class: "cols" }, [...cols].map(([k, items]) =>
        h("div", { class: "col" }, h("div", { class: "col-head" }, k, h("span", { class: "muted" }, items.length)), items.map(card)))));
    } else {
      const columns = current.columns.length ? current.columns : [
        { name: "Title", type: "TITLE" }, { name: "Assignees", type: "ASSIGNEES" }, { name: "Status", type: "SINGLE_SELECT" }];
      body.replaceChildren(h("table", { class: "table" },
        h("thead", null, h("tr", null, columns.map((c) => h("th", null, c.type === "TITLE" ? "Item" : c.name)))),
        h("tbody", null, rows.map((it) => h("tr", null, columns.map((c) => cell(c, it)))))));
    }
    const filtering = state.status || state.assignee || state.text;
    fill(foot,
      h("span", { class: "muted small" }, `${rows.length} de ${state.all.length} carregados${state.next ? " (ha mais)" : ""}`),
      filtering && state.next ? h("span", { class: "muted small" }, "· o filtro vale so para o que ja foi carregado") : null,
      state.next ? h("button", { onclick: () => load(false) }, "Carregar mais") : null,
      state.next ? h("button", { onclick: loadAll }, "Carregar tudo") : null);
  }

  load(false);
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
