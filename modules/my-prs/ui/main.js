import { ago, h, pill } from "/web/ui.js";

const CSS_HREF = "/modules/my-prs/ui/main.css";
const TABS = [
  { id: "all", label: "Todos" },
  { id: "open", label: "Abertos" },
  { id: "draft", label: "Drafts" },
  { id: "merged", label: "Mergeados" },
  { id: "closed", label: "Fechados" },
];

// Ordem de prioridade: o que precisa de acao primeiro; mergeados/fechados por ultimo.
const GROUPS = [
  {
    id: "changes",
    label: "Reprovados / mudancas pedidas",
    tone: "bad",
    match: (pr) => pr.state === "open" && !pr.merged && pr.review_decision === "CHANGES_REQUESTED",
  },
  {
    id: "pending",
    label: "Aguardando review",
    tone: "warn",
    match: (pr) => pr.state === "open" && !pr.merged && !pr.draft
      && (!pr.review_decision || pr.review_decision === "REVIEW_REQUIRED"),
  },
  {
    id: "approved",
    label: "Aprovados, nao mergeados",
    tone: "ok",
    match: (pr) => pr.state === "open" && !pr.merged && pr.review_decision === "APPROVED",
  },
  {
    id: "draft",
    label: "Drafts",
    tone: "warn",
    match: (pr) => pr.state === "open" && !pr.merged && pr.draft,
  },
  {
    id: "open",
    label: "Abertos",
    tone: "accent",
    match: (pr) => pr.state === "open" && !pr.merged,
  },
  {
    id: "merged",
    label: "Mergeados",
    tone: "ok",
    match: (pr) => pr.merged,
  },
  {
    id: "closed",
    label: "Fechados sem merge",
    tone: "",
    match: (pr) => pr.state === "closed" && !pr.merged,
  },
];

function ensureCss() {
  if (document.querySelector('link[data-ew-css="my-prs"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "my-prs";
  document.head.append(link);
}

function category(pr) {
  if (pr.merged) return "merged";
  if (pr.state === "closed") return "closed";
  if (pr.draft) return "draft";
  return "open";
}

function groupFor(pr) {
  return GROUPS.find((group) => group.match(pr)) || GROUPS[GROUPS.length - 1];
}

function statePill(pr) {
  const cat = category(pr);
  if (cat === "merged") return pill("mergeado", "ok");
  if (cat === "closed") return pill("fechado", "bad");
  if (cat === "draft") return pill("draft", "warn");
  return pill("aberto", "accent");
}

function decisionPill(value) {
  if (value === "APPROVED") return pill("aprovado", "ok");
  if (value === "CHANGES_REQUESTED") return pill("mudancas pedidas", "bad");
  if (value === "REVIEW_REQUIRED") return pill("review pendente", "warn");
  return null;
}

function prCard(pr) {
  return h("article", { class: "pr-card" },
    h("div", { class: "pr-top" },
      h("span", { class: "pr-ref" }, `${pr.repo}#${pr.number}`),
      h("span", { class: "spacer" }),
      statePill(pr),
      pr.review_decision ? decisionPill(pr.review_decision) : null),
    h("a", { class: "pr-title", href: pr.url, target: "_blank", rel: "noopener" }, pr.title || "(sem titulo)"),
    h("div", { class: "pr-meta" },
      h("span", null, `@${pr.author || "ghost"}`),
      h("span", null, `atualizado ${ago(pr.updated_at)}`),
      pr.additions != null ? h("span", { class: "pr-diff" }, `+${pr.additions} −${pr.deletions}`) : null,
      pr.files != null ? h("span", null, `${pr.files} arquivo(s)`) : null,
      h("span", { class: "spacer" }),
      h("a", { href: pr.url, target: "_blank", rel: "noopener", class: "small" }, "Abrir no GitHub")));
}

export async function mount(el, ctx) {
  ensureCss();
  const state = { items: [], filter: "all", text: "" };
  const body = h("div");
  const tabs = h("div", { class: "tabs" });
  const search = h("input", {
    type: "text",
    placeholder: "Filtrar por titulo, repo ou numero...",
    oninput: (e) => { state.text = e.target.value.toLowerCase(); draw(); },
  });

  async function load(refresh = false) {
    body.replaceChildren(h("div", { class: "skeleton" }, "Carregando pull requests..."));
    try {
      const data = await ctx.api(`/prs${refresh ? "?refresh=1" : ""}`);
      state.items = Array.isArray(data.items) ? data.items : [];
      draw();
    } catch (err) {
      body.replaceChildren(ctx.errorView(err));
    }
  }

  function counts() {
    const out = { all: state.items.length, open: 0, draft: 0, merged: 0, closed: 0 };
    for (const pr of state.items) out[category(pr)] += 1;
    return out;
  }

  function drawTabs() {
    const c = counts();
    tabs.replaceChildren(...TABS.map((t) => h("button", {
      class: `tab${state.filter === t.id ? " on" : ""}`,
      onclick: () => { state.filter = t.id; draw(); },
    }, t.label, h("span", { class: "muted small" }, ` ${c[t.id] ?? 0}`))));
  }

  function draw() {
    drawTabs();
    const rows = state.items
      .filter((pr) => {
        if (state.filter !== "all" && category(pr) !== state.filter) return false;
        if (!state.text) return true;
        return `${pr.repo} ${pr.number} ${pr.title}`.toLowerCase().includes(state.text);
      })
      .sort((a, b) => String(b.updated_at || "").localeCompare(String(a.updated_at || "")));

    if (!rows.length) {
      body.replaceChildren(h("div", { class: "notice" }, "Nenhum pull request com esses filtros."));
      return;
    }

    const byGroup = new Map();
    for (const pr of rows) {
      const group = groupFor(pr).id;
      if (!byGroup.has(group)) byGroup.set(group, []);
      byGroup.get(group).push(pr);
    }

    const sections = GROUPS
      .filter((group) => (byGroup.get(group.id) || []).length)
      .map((group) => {
        const items = byGroup.get(group.id) || [];
        return h("section", { class: `pr-group pr-group-${group.id}` },
          h("div", { class: "pr-group-head" },
            h("span", { class: `pr-group-dot ${group.tone}` }),
            h("h2", null, group.label),
            h("span", { class: "pr-group-count" }, items.length)),
          h("div", { class: "pr-list" }, items.map(prCard)));
      });

    body.replaceChildren(h("div", { class: "pr-groups" }, sections));
  }

  el.replaceChildren(
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Revisoes"),
      h("div", { class: "row" }, h("h1", null, "Meus PRs"), h("span", { class: "spacer" }),
        h("a", { href: "https://github.com/pulls?q=is%3Apr+author%3A%40me", target: "_blank", rel: "noopener" }, "Abrir no GitHub"),
        h("button", { onclick: () => load(true) }, "Atualizar"))),
    h("div", { class: "row" }, search),
    tabs,
    h("div", { class: "muted small pr-order-note" },
      "Prioridade: reprovados → aguardando review → aprovados (nao mergeados) → drafts → abertos → mergeados/fechados."),
    body,
  );
  await load();
}
