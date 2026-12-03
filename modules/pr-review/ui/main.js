import { pill, ago, modal, md, copyText, actMenuCell } from "/web/ui.js";

const CI = { SUCCESS: ["ok", "CI passou"], FAILURE: ["bad", "CI falhou"], ERROR: ["bad", "CI com erro"], PENDING: ["warn", "CI rodando"], EXPECTED: ["warn", "CI esperado"] };
const DECISION = { APPROVED: ["ok", "aprovado"], CHANGES_REQUESTED: ["bad", "mudancas pedidas"], REVIEW_REQUIRED: ["warn", "review pendente"] };
const STATUS = { running: ["accent", "revisando..."], done: ["ok", "revisado"], failed: ["bad", "falhou"], cancelled: ["", "cancelado"] };
const VIA = "Revisao de PR";

export async function mount(el, ctx) {
  const runId = new URLSearchParams(location.search).get("run");
  if (runId && ctx.units.has("pr-review.draft")) return mountRun(el, ctx, runId);
  return mountQueue(el, ctx);
}

// ---------------------------------------------------------------- janela de datas
const DAY_CHOICES = [4, 7, 14, 30, 60, 90, 180, 0];

function withinDays(pr, days) {
  if (!days) return true;
  const cut = Date.now() - days * 864e5;
  return new Date(pr.updated_at).getTime() >= cut;
}

/** Logins dos autores na fila (API ou extraido dos PRs carregados). */
function uniqueAuthors(data) {
  if (data.authors?.length) return data.authors;
  return [...new Set([...(data.requested || []), ...(data.reviewed || [])]
    .map((p) => p.author)
    .filter(Boolean))].sort((a, b) => a.localeCompare(b));
}

function windowPicker(ctx, days, reload) {
  const { h } = ctx;
  const choices = DAY_CHOICES.includes(days) ? DAY_CHOICES : [...DAY_CHOICES, days].sort((a, b) => (a || 1e9) - (b || 1e9));
  const select = h("select", { title: "Ultima atualizacao do PR. Afeta as duas listas ('Pedem a sua review' filtra no navegador; 'Voce ja revisou' na busca do GitHub)." },
    choices.map((d) => h("option", { value: String(d), selected: d === days }, d ? `Ultimos ${d} dias` : "Sem limite de data")));
  select.addEventListener("change", async () => {
    try {
      await ctx.core("/api/modules/pr-review/config", { method: "PUT", body: { days: Number(select.value) } });
      reload();
    } catch (e) { alert(e.message); }
  });
  return select;
}

function authorPicker(ctx, authors, author, reload) {
  const { h } = ctx;
  const select = h("select", { title: "Mostrar só PRs deste autor" },
    h("option", { value: "", selected: !author }, "Todos os autores"),
    authors.map((a) => h("option", { value: a, selected: a === author }, `@${a}`)),
  );
  select.addEventListener("change", async () => {
    try {
      await ctx.core("/api/modules/pr-review/config", { method: "PUT", body: { author: select.value } });
      reload();
    } catch (e) { alert(e.message); }
  });
  return select;
}

// ---------------------------------------------------------------- fila
const TAB_QUEUE = "queue";
const TAB_ACTIVE = "active";

function queueTab() {
  return new URLSearchParams(location.search).get("tab") === TAB_ACTIVE ? TAB_ACTIVE : TAB_QUEUE;
}

async function mountQueue(el, ctx) {
  const { h } = ctx;
  const canDraft = ctx.units.has("pr-review.draft");
  const tab = queueTab();
  el.className = "reviews-page";
  el.replaceChildren(h("div", { class: "skeleton" }, "Buscando..."));
  let data, runs = {}, activeRuns = [];
  try {
    data = await ctx.api("/queue");
    if (canDraft) {
      runs = (await ctx.api("/runs")).runs;
      const raw = (await ctx.api("/runs?status=running")).runs;
      activeRuns = Array.isArray(raw) ? raw : [];
    }
  } catch (err) { el.replaceChildren(ctx.errorView(err)); return; }

  const days = data.days;
  const authors = uniqueAuthors(data);
  const author = data.author || "";
  const requested = (data.requested || []).filter((pr) => withinDays(pr, days));
  const reviewed = data.reviewed || [];

  const switchTab = (next) => {
    const u = new URL(location.href);
    if (next === TAB_QUEUE) u.searchParams.delete("tab");
    else u.searchParams.set("tab", TAB_ACTIVE);
    history.pushState({}, "", `${u.pathname}${u.search}`);
    mount(el, ctx);
  };

  const open = (id) => {
    const u = new URL(location.href);
    history.pushState({}, "", `/reviews?run=${id}${u.searchParams.get("tab") ? `&tab=${u.searchParams.get("tab")}` : ""}`);
    mount(el, ctx);
  };

  const confirmReview = (pr) => modal({
    title: `Revisar ${pr.repo}#${pr.number}?`,
    content: [
      h("p", null, pr.title),
      h("p", { class: "muted" }, "Roda a sua skill de review no claude, aqui na sua maquina. Isso usa seus creditos do Claude e pode levar alguns minutos."),
      h("p", { class: "muted" }, "Somente leitura: ele le o PR pelo gh e gera um relatorio e RCs como rascunho. Nada vai para o GitHub."),
    ],
    actions: [
      { label: "Cancelar" },
      { label: "Revisar", primary: true, onClick: async () => {
        try {
          const run = await ctx.api("/review", { method: "POST", body: { repo: pr.repo, number: pr.number } });
          open(run.id);
        } catch (e) { alert(e.message); return false; }
      } },
    ],
  });

  const branchLine = (pr) => {
    if (!pr.head_branch && !pr.base_branch) return h("span", { class: "muted" }, "—");
    const head = pr.head_repo && pr.head_repo !== pr.repo ? `${pr.head_repo}:${pr.head_branch}` : pr.head_branch;
    const label = head && pr.base_branch ? `${head} → ${pr.base_branch}` : head || pr.base_branch;
    return h("span", { class: "branch-line", title: `origem: ${head || "?"} · destino: ${pr.base_branch || "?"}` }, label);
  };

  const actionCell = (pr) => {
    const run = runs[`${pr.repo}#${pr.number}`];
    const st = run && STATUS[run.status];
    const head = [
      `${pr.repo}#${pr.number}`,
      st ? (run.status === "done" ? `revisado · ${run.rc_count ?? 0} RCs` : st[1]) : null,
    ].filter(Boolean).join(" · ");
    const actions = [
      run && run.status !== "failed" && run.status !== "cancelled"
        ? { label: "Abrir revisao", via: VIA, onClick: () => open(run.id) }
        : null,
      !run || run.status !== "running"
        ? { label: run ? "Revisar de novo" : "Revisar", via: VIA, primary: true, onClick: () => confirmReview(pr) }
        : null,
    ];
    return actMenuCell(actions, { head });
  };

  const prRow = (pr) => {
    const ci = CI[pr.ci] || ["", "sem CI"];
    const dec = DECISION[pr.decision];
    return h("tr", null,
      h("td", { class: "ci-col" }, h("span", { class: `dot ${ci[0]}`, title: ci[1] })),
      h("td", { class: "pr-col" },
        h("div", { class: "muted small" }, `${pr.repo}#${pr.number}`),
        h("a", { class: "pr-title", href: pr.url, target: "_blank", rel: "noopener", title: pr.title }, pr.title)),
      h("td", { class: "muted" }, `@${pr.author}`),
      h("td", { class: "merge-col" }, branchLine(pr)),
      h("td", { class: "mono changes-col" }, h("span", { class: "add" }, `+${pr.additions}`), " ", h("span", { class: "del" }, `-${pr.deletions}`), h("span", { class: "muted" }, ` · ${pr.files} arq.`)),
      h("td", null, dec ? pill(dec[1], dec[0]) : ""),
      h("td", { class: "muted when-col" }, `${ago(pr.updated_at)} atras`),
      canDraft ? actionCell(pr) : null);
  };

  const section = (title, rows, empty) => h("section", { class: "card" },
    h("h2", null, `${title} `, h("span", { class: "muted" }, rows.length)),
    rows.length ? h("div", { class: "table-scroll" }, h("table", { class: "table table-reviews" },
      h("thead", null, h("tr", null,
        [{ k: "", cls: "ci-col" }, { k: "PR", cls: "pr-col" }, { k: "Autor" }, { k: "Merge", cls: "merge-col" },
          { k: "Mudancas", cls: "changes-col" }, { k: "Estado" }, { k: "Atualizado", cls: "when-col" },
          ...(canDraft ? [{ k: "Acao", cls: "act-col" }] : [])]
          .map(({ k, cls }) => h("th", { class: cls }, k)))),
      h("tbody", null, rows.map(prRow)))) : h("div", { class: "muted" }, empty));

  const activeSection = () => h("section", { class: "card" },
    h("h2", null, "Revisando agora ", h("span", { class: "muted" }, activeRuns.length)),
    activeRuns.length ? h("div", { class: "table-scroll" }, h("table", { class: "table table-reviews" },
      h("thead", null, h("tr", null,
        h("th", { class: "pr-col" }, "PR"),
        h("th", null, "Estado"),
        h("th", { class: "when-col" }, "Iniciado"),
        h("th", { class: "changes-col" }, "Ultimo passo"),
        h("th", { class: "act-col" }, "Acao"))),
      h("tbody", null, activeRuns.map((run) => {
        const last = run.progress?.length ? run.progress[run.progress.length - 1] : "iniciando...";
        const startedIso = new Date((run.started || 0) * 1000).toISOString();
        return h("tr", null,
          h("td", { class: "pr-col" },
            h("div", { class: "muted small" }, run.key || `${run.repo}#${run.number}`),
            h("span", { class: "pr-title", title: run.label }, run.label || "—"),
            run.url ? h("a", { class: "small", href: run.url, target: "_blank", rel: "noopener" }, "GitHub") : null),
          h("td", null, pill("revisando...", "accent")),
          h("td", { class: "muted when-col" }, `${ago(startedIso)} atras`),
          h("td", { class: "changes-col" }, h("span", { class: "rv-active-last", title: last }, last)),
          h("td", { class: "act-col" }, actMenuCell([
            { label: "Abrir", via: VIA, primary: true, onClick: () => open(run.id) },
            { label: "Cancelar", via: VIA, onClick: async () => {
              if (!confirm("Cancelar esta revisao?")) return;
              try {
                await ctx.api("/run/cancel", { method: "POST", body: { id: run.id } });
                mount(el, ctx);
              } catch (e) { alert(e.message); }
            } },
          ], { head: run.key })));
      })))) : h("div", { class: "muted" }, "Nenhuma revisao rodando. Use Revisar na fila para enfileirar."));

  const tabs = h("div", { class: "tabs" },
    h("button", { type: "button", class: `tab${tab === TAB_QUEUE ? " on" : ""}`, onclick: () => switchTab(TAB_QUEUE) },
      "Fila", h("span", { class: "n" }, requested.length + reviewed.length)),
    canDraft ? h("button", { type: "button", class: `tab${tab === TAB_ACTIVE ? " on" : ""}`, onclick: () => switchTab(TAB_ACTIVE) },
      "Revisoes em andamento", h("span", { class: "n" }, activeRuns.length)) : null);

  el.replaceChildren(
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Revisoes"),
      h("div", { class: "row" }, h("h1", null, "Pedidos de review"), h("span", { class: "spacer" }),
        tab === TAB_QUEUE ? windowPicker(ctx, days, () => mount(el, ctx)) : null,
        tab === TAB_QUEUE ? authorPicker(ctx, authors, author, () => mount(el, ctx)) : null,
        h("a", { href: "/modules/pr-review" }, "Configurar"),
        h("button", { onclick: () => mount(el, ctx) }, "Atualizar")),
      tab === TAB_QUEUE ? h("div", { class: "muted" }, "Lista PRs abertos em que o GitHub pede a sua review (review-requested). Nao inclui PRs de outras pessoas onde voce nao foi adicionado como revisor.") : null,
      canDraft ? h("div", { class: "muted" }, "Revisar roda a sua skill em modo leitura. Nada vai para o GitHub sem a sua confirmacao.") : null),
    tabs,
    tab === TAB_ACTIVE
      ? activeSection()
      : h("div", { class: "stack" },
          section("Pedem a sua review", requested, days
            ? "Nada pedindo review com atualizacao nos ultimos dias (troque a janela ou use 'Sem limite')."
            : "Nada pedindo review agora."),
          section("Voce ja revisou e seguem abertos", reviewed, "Nenhum PR aberto que voce tenha revisado.")),
  );

  const needsPoll = activeRuns.length || Object.values(runs).some((r) => r.status === "running");
  if (needsPoll) {
    setTimeout(() => {
      if (el.isConnected && !new URLSearchParams(location.search).get("run")) mountQueue(el, ctx);
    }, 4000);
  }
}

// ---------------------------------------------------------------- revisao
async function mountRun(el, ctx, runId) {
  const { h } = ctx;
  let run;
  try { run = await ctx.api(`/run?id=${encodeURIComponent(runId)}`); }
  catch (err) { el.replaceChildren(ctx.errorView(err)); return; }

  const back = () => {
    const tab = new URLSearchParams(location.search).get("tab");
    history.pushState({}, "", tab === TAB_ACTIVE ? "/reviews?tab=active" : "/reviews");
    mount(el, ctx);
  };
  const canPending = ctx.units.has("pr-review.pending");
  const st = STATUS[run.status] || ["", run.status];
  const state = { keep: run.rcs.map(() => true), body: run.rcs.map((r) => r.body), editing: new Set(), replace: false };

  const header = h("header", { class: "page-head" },
    h("div", { class: "crumb" }, h("a", { href: "/reviews", onclick: (e) => { e.preventDefault(); back(); } }, "← Pedidos de review")),
    h("div", { class: "row" },
      h("h1", null, `${run.repo}#${run.number}`), pill(st[1], st[0]), h("span", { class: "spacer" }),
      run.url ? h("a", { href: run.url, target: "_blank", rel: "noopener" }, "Abrir PR no GitHub") : null,
      run.status === "running" ? h("button", { class: "danger", onclick: async () => { await ctx.api("/run/cancel", { method: "POST", body: { id: run.id } }); mount(el, ctx); } }, "Cancelar") : null),
    h("div", { class: "muted" }, run.label, run.cost != null ? ` · custo ~US$ ${run.cost.toFixed(2)}` : ""));

  if (run.status === "running") {
    el.replaceChildren(header, h("section", { class: "card stack" },
      h("div", null, h("span", { class: "rv-spin" }), `Rodando a skill ${run.skill}... pode levar alguns minutos.`),
      h("div", { class: "rv-log" }, run.progress.length ? run.progress.map((l) => h("div", null, l)) : h("div", null, "iniciando..."))));
    setTimeout(() => { if (el.isConnected && new URLSearchParams(location.search).get("run") === runId) mountRun(el, ctx, runId); }, 2500);
    return;
  }
  if (run.status !== "done") {
    el.replaceChildren(header, h("div", { class: "notice bad" }, h("h3", null, run.status === "cancelled" ? "Revisao cancelada" : "A revisao falhou"),
      h("p", { class: "muted" }, run.error || ""), h("button", { onclick: back }, "Voltar")));
    return;
  }

  // ---- RCs (rascunho local) ----
  const list = h("div", { class: "stack" });
  const bar = h("div", { class: "sticky-bar" });

  function drawRcs() {
    list.replaceChildren(...run.rcs.map((rc, i) => {
      const editing = state.editing.has(i);
      return h("article", { class: `rc ${rc.severity}${state.keep[i] ? "" : " off"}` },
        h("div", { class: "rc-head" },
          canPending ? h("label", { class: "row small" }, h("input", { type: "checkbox", checked: state.keep[i], onchange: (e) => { state.keep[i] = e.target.checked; drawRcs(); drawBar(); } }), "incluir") : null,
          pill(rc.severity, rc.severity === "blocker" ? "bad" : "warn"),
          h("code", null, `${rc.path}:${rc.line}`), rc.title ? h("span", { class: "muted" }, rc.title) : null,
          h("span", { class: "rc-actions" },
            h("button", { class: "linkbtn", onclick: () => { editing ? state.editing.delete(i) : state.editing.add(i); drawRcs(); } }, editing ? "Pronto" : "Editar"),
            h("button", { class: "linkbtn", onclick: async (e) => { const ok = await copyText(state.body[i]); e.target.textContent = ok ? "Copiado" : "Falhou"; setTimeout(() => { e.target.textContent = "Copiar"; }, 1200); } }, "Copiar"))),
        editing
          ? h("textarea", { oninput: (e) => { state.body[i] = e.target.value; } }, state.body[i])
          : md(state.body[i]));
    }));
  }

  function drawBar() {
    const n = state.keep.filter(Boolean).length;
    if (!run.rcs.length) { bar.replaceChildren(h("span", { class: "muted" }, "Sem findings materiais: nada para criar no GitHub.")); return; }
    if (run.pending_url) {
      bar.replaceChildren(pill("review pendente criado", "ok"), h("a", { href: run.pending_url, target: "_blank", rel: "noopener" }, "Abrir no GitHub para revisar e submeter"));
      return;
    }
    if (!canPending) {
      bar.replaceChildren(h("span", { class: "muted" }, "Use Copiar em cada RC, ou ligue 'Criar review pendente no GitHub' em Integracoes → Extensoes."));
      return;
    }
    bar.replaceChildren(
      h("span", { class: "muted" }, `${n} de ${run.rcs.length} RCs entram no rascunho`),
      h("label", { class: "row small" }, h("input", { type: "checkbox", onchange: (e) => { state.replace = e.target.checked; } }), "substituir meu review pendente existente neste PR"),
      h("span", { class: "spacer" }),
      h("button", { class: "primary", disabled: n === 0, onclick: confirmPending }, "Criar review pendente no GitHub..."));
  }

  function confirmPending() {
    const picked = state.keep.map((k, i) => (k ? { index: i, body: state.body[i] } : null)).filter(Boolean);
    modal({
      title: "Criar review PENDENTE no GitHub?",
      content: [
        h("p", null, `PR ${run.repo}#${run.number} · ${picked.length} comentario(s) inline.`),
        h("p", { class: "muted" }, "O review fica PENDENTE: so voce enxerga, e nada e publicado, aprovado ou mergeado. Para publicar, abra o PR no GitHub e use 'Finish your review'."),
        state.replace ? h("p", { class: "muted" }, "O seu review pendente atual neste PR sera apagado e substituido.") : null,
        h("p", { class: "muted" }, "Comentarios cuja linha nao esta no diff vao no corpo do review."),
      ],
      actions: [
        { label: "Cancelar" },
        { label: "Criar pendente", primary: true, onClick: async () => {
          try {
            const out = await ctx.api("/pending", { method: "POST", body: { id: run.id, comments: picked, replace: state.replace } });
            run.pending_url = out.url;
            drawBar();
          } catch (e) { alert(e.message); return false; }
        } },
      ],
    });
  }

  el.replaceChildren(
    header,
    h("div", { class: "stack" },
      h("section", { class: "card" }, h("h2", null, "Relatorio"), md(run.report || "(sem relatorio)")),
      h("section", { class: "stack" }, h("h2", null, `RCs rascunho ${run.rcs.length}`),
        run.rcs.length ? list : h("div", { class: "muted" }, "Nenhum finding blocker/should-fix.")),
      bar),
  );
  drawRcs();
  drawBar();
}
