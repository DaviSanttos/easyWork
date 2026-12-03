import { ago, fill, pill } from "/web/ui.js";

const CSS = "/modules/do-apps/ui/main.css";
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
  SUPERSEDED: ["", "substituido"],
};

function ensureCss() {
  if (document.querySelector('link[data-ew-css="do-apps"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS;
  link.dataset.ewCss = "do-apps";
  document.head.append(link);
}

function phasePill(phase) {
  const p = PHASE[phase] || ["", phase || "?"];
  return pill(p[1], p[0]);
}

function progressLine(dep) {
  if (!dep) return "—";
  const parts = [];
  if (dep.progress_done != null && dep.progress_total != null) {
    parts.push(`${dep.progress_done}/${dep.progress_total} passos`);
  }
  if (dep.step) parts.push(dep.step);
  return parts.join(" · ") || dep.cause || "—";
}

function matchesFilter(app, q) {
  if (!q) return true;
  const hay = `${app.name} ${app.region} ${app.phase} ${app.live_url || ""}`.toLowerCase();
  return hay.includes(q);
}

function wireFavDrag(grid, saveFavorites) {
  let dragEl = null;

  grid.addEventListener("dragstart", (e) => {
    const card = e.target.closest?.(".do-fav-card");
    if (!card || e.target.closest?.(".star")) {
      e.preventDefault();
      return;
    }
    dragEl = card;
    card.classList.add("dragging");
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", card.dataset.id || "");
    }
  });

  grid.addEventListener("dragover", (e) => {
    if (!dragEl) return;
    e.preventDefault();
    const target = e.target.closest?.(".do-fav-card");
    if (!target || target === dragEl) return;
    const rect = target.getBoundingClientRect();
    const before = e.clientX < rect.left + rect.width / 2;
    grid.insertBefore(dragEl, before ? target : target.nextSibling);
  });

  const cleanup = () => {
    if (dragEl) dragEl.classList.remove("dragging");
    dragEl = null;
  };

  grid.addEventListener("drop", async (e) => {
    e.preventDefault();
    if (!dragEl) return;
    dragEl.classList.remove("dragging");
    dragEl = null;
    const ids = [...grid.querySelectorAll(".do-fav-card")].map((c) => c.dataset.id);
    try { await saveFavorites(ids); }
    catch (err) { alert(err.message); }
  });

  grid.addEventListener("dragend", cleanup);
}

export async function mount(el, ctx) {
  ensureCss();
  const { h } = ctx;
  let tab = localStorage.getItem("ew-do-tab") || "favorites";
  let snapshot = null;
  let fetching = false;
  let poll = null;
  const cache = { all: null, favorites: null };

  const stopPoll = () => { if (poll) { clearInterval(poll); poll = null; } };

  /** refs fixos — filtro e abas so mexem no conteudo, sem bater na API */
  let $body = null;
  let $search = null;
  let $hint = null;
  let $stats = null;
  let $favBadge = null;
  let $allBadge = null;
  let $tabFav = null;
  let $tabAll = null;
  let $refreshBtn = null;
  let $fetchedAt = null;
  let $clearSearch = null;

  const load = async (refresh, scope) => {
    const q = new URLSearchParams();
    if (refresh) q.set("refresh", "1");
    if (scope === "favorites") q.set("scope", "favorites");
    const qs = q.toString();
    const data = await ctx.api(`/apps${qs ? `?${qs}` : ""}`);
    const st = await ctx.api("/status");
    return {
      ...data,
      scope: data.scope || scope,
      refresh_sec: st.refresh_sec,
      favorites: st.favorites || data.favorites,
      total: data.total ?? st.total,
      loaded_at: Date.now(),
    };
  };

  const saveFavorites = async (ids) => {
    const out = await ctx.api("/favorites", { method: "PUT", body: { ids } });
    return out.favorites || ids;
  };

  const syncFavFlags = () => {
    if (!snapshot) return;
    const fav = new Set(snapshot.favorites);
    for (const app of snapshot.apps || []) app.favorite = fav.has(app.id);
  };

  const filterText = () => ($search?.value || "").trim().toLowerCase();

  const visibleApps = () => {
    const favorites = snapshot.favorites || [];
    const q = filterText();
    const rows = (snapshot.apps || []).filter((a) => matchesFilter(a, q));
    const byId = new Map(rows.map((a) => [a.id, a]));
    return tab === "favorites"
      ? favorites.map((id) => byId.get(id)).filter(Boolean)
      : rows;
  };

  const setFavCount = (n) => { if ($favBadge) $favBadge.textContent = String(n); };

  const toggleFavorite = async (appId, btn) => {
    if (!snapshot) return;
    const prev = [...snapshot.favorites];
    const ids = [...prev];
    const i = ids.indexOf(appId);
    const adding = i < 0;
    if (adding) ids.push(appId);
    else ids.splice(i, 1);
    snapshot.favorites = ids;
    syncFavFlags();
    setFavCount(ids.length);

    if (tab === "favorites") paintBody();
    else if (btn) {
      btn.classList.toggle("on", adding);
      btn.title = adding ? "Remover favorito" : "Favoritar";
    }

    try {
      snapshot.favorites = await saveFavorites(ids);
      syncFavFlags();
      setFavCount(snapshot.favorites.length);
      cache.favorites = null;
      if (cache.all) cache.all = { ...cache.all, favorites: snapshot.favorites };
    } catch (e) {
      snapshot.favorites = prev;
      syncFavFlags();
      setFavCount(prev.length);
      if (tab === "favorites") paintBody();
      else if (btn) {
        btn.classList.toggle("on", prev.includes(appId));
        btn.title = prev.includes(appId) ? "Remover favorito" : "Favoritar";
      }
      alert(e.message);
    }
  };

  const favCard = (app) => {
    const cur = app.current || app.active;
    const commit = cur?.commit_sha;
    const msg = cur?.commit_message;
    return h("article", {
      class: `do-fav-card${app.building ? " building" : ""}${app.failed ? " failed" : ""}`,
      draggable: "true",
      "data-id": app.id,
    },
      h("div", { class: "do-fav-head" },
        h("button", {
          type: "button",
          class: "star on",
          title: "Remover favorito",
          onclick: (e) => toggleFavorite(app.id, e.currentTarget),
        }, "★"),
        h("div", { class: "do-fav-title" },
          h("div", { class: "name" }, app.name),
          h("div", { class: "sub" }, `${app.region || "?"} · ${app.tier || "?"}`)),
        phasePill(app.phase)),
      h("div", { class: "do-fav-body mono" }, progressLine(cur)),
      commit ? h("div", { class: "do-detail", title: msg || "" },
        `commit ${commit}`, msg ? ` · ${msg.slice(0, 72)}` : "") : null,
      h("div", { class: "links" },
        h("a", { href: app.console_url, target: "_blank", rel: "noopener" }, "Console DO"),
        app.live_url ? h("a", { href: app.live_url, target: "_blank", rel: "noopener" }, "App") : null),
      h("div", { class: "muted do-fav-when" },
        cur?.updated_at ? `${ago(cur.updated_at)} atras` : (app.updated_at ? `${ago(app.updated_at)} atras` : "—")));
  };

  const tableRow = (app, favSet) => {
    const cur = app.current || app.active;
    const commit = cur?.commit_sha;
    const msg = cur?.commit_message;
    const on = favSet.has(app.id);
    return h("tr", null,
      h("td", null, h("button", {
        type: "button",
        class: `star${on ? " on" : ""}`,
        title: on ? "Remover favorito" : "Favoritar",
        onclick: (e) => toggleFavorite(app.id, e.currentTarget),
      }, "★")),
      h("td", { class: "pr-col" },
        h("div", { class: "name" }, app.name),
        h("div", { class: "sub" }, `${app.region || "?"} · ${app.tier || "?"}`),
        h("div", { class: "links" },
          h("a", { href: app.console_url, target: "_blank", rel: "noopener" }, "Console DO"),
          app.live_url ? h("a", { href: app.live_url, target: "_blank", rel: "noopener" }, "App") : null),
        commit ? h("div", { class: "do-detail", title: msg || "" },
          `commit ${commit}`, msg ? ` · ${msg}` : "") : null,
      ),
      h("td", null, phasePill(app.phase)),
      h("td", { class: "mono changes-col" }, progressLine(cur)),
      h("td", { class: "muted when-col" },
        cur?.updated_at ? `${ago(cur.updated_at)} atras` : (app.updated_at ? `${ago(app.updated_at)} atras` : "—")),
      h("td", { class: "muted when-col" }, cur?.cause ? h("span", { title: cur.cause }, cur.cause.slice(0, 48)) : "—"),
    );
  };

  const buildBody = (visible, favSet) => {
    if (tab === "favorites") {
      if (!visible.length) {
        return h("div", { class: "muted" },
          filterText()
            ? "Nenhum favorito bate com o filtro."
            : "Nenhum favorito. Clique na estrela em Todos para acompanhar apps.");
      }
      const grid = h("div", { class: "do-fav-grid" }, ...visible.map(favCard));
      wireFavDrag(grid, async (ids) => {
        const prev = [...snapshot.favorites];
        snapshot.favorites = ids;
        try { snapshot.favorites = await saveFavorites(ids); }
        catch (err) {
          snapshot.favorites = prev;
          alert(err.message);
          paintBody();
        }
      });
      return h("div", null,
        h("p", { class: "muted do-fav-hint" }, "Arraste os cards para definir a ordem."),
        grid);
    }
    if (!visible.length) {
      return h("div", { class: "muted" }, filterText() ? "Nenhum app bate com o filtro." : "Nenhum app encontrado.");
    }
    return h("div", { class: "table-scroll" }, h("table", { class: "table table-reviews do-table" },
      h("thead", null, h("tr", null,
        h("th", null, ""),
        h("th", { class: "pr-col" }, "App"),
        h("th", null, "Estado"),
        h("th", null, "Build / deploy"),
        h("th", { class: "when-col" }, "Atualizado"),
        h("th", null, "Causa"))),
      h("tbody", null, visible.map((app) => tableRow(app, favSet)))));
  };

  const paintStats = (visible) => {
    if (!$stats) return;
    const building = visible.filter((a) => a.building).length;
    const q = filterText();
    const favTotal = snapshot?.favorites?.length || 0;
    let countLabel;
    if (tab === "favorites" && q && favTotal) {
      countLabel = `${visible.length} de ${favTotal} favoritos`;
    } else if (tab === "favorites") {
      countLabel = `${visible.length} favorito(s)`;
    } else if (q) {
      countLabel = `${visible.length} de ${snapshot?.apps?.length || 0} apps`;
    } else {
      countLabel = `${visible.length} app(s)`;
    }
    const items = [];
    if (building > 0) items.push(pill(`${building} build/deploy`, "accent"));
    const failed = Number(snapshot?.failed) || 0;
    if (failed > 0) items.push(pill(`${failed} com erro`, "bad"));
    items.push(h("span", { class: "do-stats-count" }, countLabel));
    fill($stats, ...items);
  };

  const setHint = () => {
    if (!$hint) return;
    const sec = Number(snapshot?.refresh_sec) || 0;
    const auto = sec > 0 ? ` Atualiza sozinha a cada ${sec}s (Configurar).` : " Auto desligado (0s em Configurar).";
    $hint.textContent = tab === "favorites"
      ? `Favoritos na DO; Todos carrega a lista completa.${auto} Atualizar e manual.`
      : `Lista completa.${auto} Filtro e local; Atualizar e manual.`;
  };

  const startPoll = () => {
    stopPoll();
    const sec = Number(snapshot?.refresh_sec) || 0;
    if (sec <= 0 || !el.isConnected) return;
    poll = setInterval(() => {
      if (fetching) return;
      if (document.querySelector(".do-fav-card.dragging")) return;
      if (!el.isConnected || document.visibilityState !== "visible") return;
      fetchFromDo(true, tab, { silent: true });
    }, Math.max(8, sec) * 1000);
  };

  const applyCache = (scope) => {
    const data = cache[scope];
    if (!data) return false;
    snapshot = { ...data, favorites: data.favorites || snapshot?.favorites || [] };
    syncFavFlags();
    paintBody();
    setFetchedLabel();
    startPoll();
    return true;
  };

  const setTab = async (next) => {
    if (next === tab) return;
    tab = next;
    localStorage.setItem("ew-do-tab", tab);
    if ($tabFav) $tabFav.classList.toggle("on", tab === "favorites");
    if ($tabAll) $tabAll.classList.toggle("on", tab === "all");
    setHint();
    if (applyCache(next)) return;
    $body.replaceChildren(h("div", { class: "skeleton" },
      next === "all" ? "Carregando todos os apps..." : "Carregando favoritos..."));
    await fetchFromDo(false, next);
  };

  const paintBody = () => {
    if (!snapshot || !$body) return;
    if ($clearSearch && $search) $clearSearch.hidden = !$search.value;
    const favorites = snapshot.favorites || [];
    const favSet = new Set(favorites);
    const visible = visibleApps();
    $body.replaceChildren(buildBody(visible, favSet));
    paintStats(visible);
    if ($allBadge) {
      const total = cache.all?.total ?? cache.all?.apps?.length;
      $allBadge.textContent = total != null ? String(total) : "…";
    }
    setFavCount(favorites.length);
  };

  const setFetchedLabel = () => {
    if (!$fetchedAt || !snapshot?.loaded_at) return;
    const kind = snapshot.scope === "favorites" ? "favoritos" : "todos";
    const sec = Number(snapshot.refresh_sec) || 0;
    const auto = sec > 0 ? ` · auto ${sec}s` : "";
    $fetchedAt.textContent = `${kind} ${ago(new Date(snapshot.loaded_at).toISOString())} atras${auto}`;
  };

  const fetchFromDo = async (refresh, scope = tab, { silent = false } = {}) => {
    if (fetching) return;
    fetching = true;
    if (!silent && $refreshBtn) {
      $refreshBtn.disabled = true;
      $refreshBtn.textContent = "Atualizando...";
    }
    try {
      const data = await load(refresh, scope);
      cache[scope] = data;
      snapshot = data;
      syncFavFlags();
      paintBody();
      setFetchedLabel();
      setHint();
      startPoll();
    } catch (err) {
      if (!snapshot && !silent) el.replaceChildren(ctx.errorView(err));
      else if (!silent) alert(err.message);
    } finally {
      fetching = false;
      if (!silent && $refreshBtn) {
        $refreshBtn.disabled = false;
        $refreshBtn.textContent = "Atualizar";
      }
    }
  };

  const buildShell = () => {
    $clearSearch = h("button", {
      type: "button",
      class: "do-search-clear",
      title: "Limpar filtro",
      hidden: true,
      onclick: () => {
        if ($search) $search.value = "";
        $clearSearch.hidden = true;
        paintBody();
        $search?.focus();
      },
    }, "×");

    $search = h("input", {
      type: "search",
      class: "do-search-input",
      placeholder: "Nome, regiao, URL, commit...",
      autocomplete: "off",
      spellcheck: false,
      oninput: () => {
        if ($clearSearch) $clearSearch.hidden = !$search.value;
        paintBody();
      },
    });

    $tabFav = h("button", {
      type: "button", class: `tab${tab === "favorites" ? " on" : ""}`,
      onclick: () => setTab("favorites"),
    }, "Favoritos", $favBadge = h("span", { class: "n" }, "0"));

    $tabAll = h("button", {
      type: "button", class: `tab${tab === "all" ? " on" : ""}`,
      onclick: () => setTab("all"),
    }, "Todos", $allBadge = h("span", { class: "n" }, "0"));

    $stats = h("span", { class: "do-stats" });
    $body = h("div", { class: "do-body" });

    $refreshBtn = h("button", { onclick: () => fetchFromDo(true, tab) }, "Atualizar");
    $fetchedAt = h("span", { class: "muted small" });

    $hint = h("div", { class: "muted" });
    setHint();

    el.replaceChildren(
      h("header", { class: "page-head" },
        h("div", { class: "crumb" }, "EasyWork / Deploy"),
        h("div", { class: "row" }, h("h1", null, "DigitalOcean Apps"),
          h("span", { class: "spacer" }),
          h("a", { href: "/modules/do-apps" }, "Configurar"),
          $refreshBtn),
        h("div", { class: "row" }, $hint, h("span", { class: "spacer" }), $fetchedAt)),
      h("section", { class: "card do-panel" },
        h("div", { class: "do-toolbar" },
          h("div", { class: "do-toolbar-top" },
            h("div", { class: "do-tabs" }, $tabFav, $tabAll),
            $stats),
          h("label", { class: "do-search" },
            h("span", { class: "do-search-ico", "aria-hidden": "true" }, "⌕"),
            $search,
            $clearSearch)),
        $body),
    );
  };

  el.addEventListener("ew-unmount", stopPoll, { once: true });

  buildShell();
  $body.replaceChildren(h("div", { class: "skeleton" },
    tab === "all" ? "Carregando todos os apps..." : "Carregando favoritos..."));
  await fetchFromDo(false, tab);
}