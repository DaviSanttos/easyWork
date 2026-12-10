import { api, fill, h, pill, toggle, errorView, ApiErr } from "/web/ui.js";

const $side = document.getElementById("side");
const $main = document.getElementById("main");
let view = null; // /api/modules
const loadedGlobals = new Set();

// Extensoes podem declarar um script global (manifest "global"); so roda quando ligadas.
async function loadGlobals() {
  if (!view) return;
  for (const m of view.modules) {
    if (!m.enabled || !m.global || loadedGlobals.has(m.global)) continue;
    loadedGlobals.add(m.global);
    try { await import(m.global); } catch { /* extensao quebrou: nao derruba o app */ }
  }
  window.dispatchEvent(new CustomEvent("easywork:modules", { detail: view }));
}

// --- tema ------------------------------------------------------------------
// Sem a extensao Temas, o nucleo mantem o alternador claro/escuro original e
// le a escolha salva. O global do modulo Temas aplica a escolha dele por cima
// quando estiver ligado.
const THEME_KEY = "easywork.theme";
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  localStorage.setItem(THEME_KEY, t);
}
setTheme(localStorage.getItem(THEME_KEY) || "dark");

// --- roteamento ------------------------------------------------------------
export function navigate(path) {
  history.pushState({}, "", path);
  route();
}
window.addEventListener("popstate", route);
document.addEventListener("click", (e) => {
  const a = e.target.closest("a[data-link]");
  if (a && !e.metaKey && !e.ctrlKey) { e.preventDefault(); navigate(a.getAttribute("href")); }
});

const link = (href, label, extra) => h("a", { href, "data-link": "", class: `nav-link${location.pathname === href.split("?")[0] ? " on" : ""}` }, label, extra);

const isSetup = (path) => path === "/modules" || path.startsWith("/modules/") || path === "/conexoes";

// --- icones da sidebar (SVG no namespace correto) ---------------------------
const SVG_NS = "http://www.w3.org/2000/svg";
function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
  return el;
}

function sideIcon(href, title, shapes, extra) {
  const svg = svgEl("svg", {
    viewBox: "0 0 24 24",
    width: 18,
    height: 18,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.8,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  });
  for (const [tag, attrs] of shapes) svg.append(svgEl(tag, attrs));
  return h("a", { href, "data-link": "", class: "side-icon", title, "aria-label": title }, svg, extra || null);
}

// Peca de quebra-cabeca (Extensoes).
const ICON_PUZZLE = [
  ["path", { d: "M20.5 11H19V7a2 2 0 0 0-2-2h-4V3.5a2.5 2.5 0 0 0-5 0V5H4a2 2 0 0 0-2 2v3.8h1.7a2 2 0 0 1 0 4H2V19a2 2 0 0 0 2 2h3.8v-1.7a2 2 0 0 1 4 0V21H16a2 2 0 0 0 2-2v-4h1.5a2.5 2.5 0 0 0 0-5z" }],
];

// Plugue com cabo: dois pinos, corpo arredondado e cabo (Conexoes).
const ICON_PLUG = [
  ["path", { d: "M9 3v4" }],
  ["path", { d: "M15 3v4" }],
  ["path", { d: "M7 7h10v3a5 5 0 0 1-10 0V7z" }],
  ["path", { d: "M12 15v6" }],
];

// Paleta com tinta e pontos de cor (Temas).
const ICON_PALETTE = [
  ["path", { d: "M12 3a9 9 0 1 0 0 18h1.3a2.2 2.2 0 0 0 0-4.4H12a2.2 2.2 0 0 1 0-4.4h4.2A4.3 4.3 0 0 0 16.2 3H12z" }],
  ["circle", { cx: "7.4", cy: "11", r: "1.15", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "9.6", cy: "7", r: "1.15", fill: "currentColor", stroke: "none" }],
  ["circle", { cx: "14.2", cy: "6.8", r: "1.15", fill: "currentColor", stroke: "none" }],
];

function sideFoot(ghProblem) {
  const hasThemes = view.nav.some((n) => n.path === "/temas");
  if (hasThemes) {
    return h("div", { class: "side-foot" },
      h("div", { class: "side-icons" },
        sideIcon("/modules", "Extensoes", ICON_PUZZLE),
        sideIcon("/conexoes", "Conexoes", ICON_PLUG, ghProblem ? pill("!", "warn") : null),
        sideIcon("/temas", "Temas", ICON_PALETTE)),
      h("span", { class: "side-ver" }, `v${view.version}`));
  }
  // Sem Temas: rodape original com dropdown Integracoes e alternador claro/escuro.
  const panel = h("div", { class: "side-panel", hidden: true },
    link("/modules", "Extensoes"),
    link("/conexoes", "Conexoes", ghProblem ? pill("!", "warn") : null));
  const close = () => { panel.hidden = true; };
  const go = (path) => { close(); navigate(path); };
  panel.querySelectorAll("a[data-link]").forEach((a) => {
    a.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); go(a.getAttribute("href")); });
  });
  const onPath = isSetup(location.pathname);
  return h("div", { class: "side-foot" },
    panel,
    h("button", {
      class: `side-btn side-integrations${onPath ? " on" : ""}`,
      onclick: () => { panel.hidden = !panel.hidden; },
    }, "Integracoes", ghProblem ? pill("!", "warn") : null),
    h("button", {
      class: "side-btn side-theme",
      onclick: () => setTheme(document.documentElement.dataset.theme === "light" ? "dark" : "light"),
    }, "Alternar tema"),
    h("span", { class: "side-ver" }, `v${view.version}`));
}

let sideSignature = "";

function updateSideActive() {
  for (const a of $side.querySelectorAll("a[data-link]")) {
    const href = (a.getAttribute("href") || "").split("?")[0];
    const nested = a.classList.contains("side-icon") && location.pathname.startsWith(`${href}/`);
    a.classList.toggle("on", href === location.pathname || nested);
  }
  const setupBtn = $side.querySelector(".side-integrations");
  if (setupBtn) setupBtn.classList.toggle("on", isSetup(location.pathname));
}

function renderSide() {
  const ghProblem = !view.github.ok || view.modules.some((m) => m.enabled && m.gh_missing.length);
  const signature = JSON.stringify({
    nav: view.nav,
    ghProblem,
    version: view.version,
  });
  if ($side.firstChild && signature === sideSignature) {
    updateSideActive();
    return;
  }
  sideSignature = signature;
  const groups = new Map();
  for (const n of view.nav) {
    const g = n.group || "App";
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(n);
  }
  fill($side,
    h("div", { class: "brand" }, "Easy", h("span", null, "Work")),
    ...[...groups].flatMap(([g, items]) => [
      h("div", { class: "nav-group" }, g),
      ...items.map((n) => link(n.path, n.label)),
    ]),
    sideFoot(ghProblem));
  updateSideActive();
}

async function loadView() {
  view = await api("/api/modules");
}

async function route() {
  if (!view) await loadView();
  await loadGlobals();
  renderSide();
  const path = location.pathname;
  if (path === "/terminals") {
    // Rota legada: a aba Terminais virou Scripts. Substitui sem criar entrada.
    history.replaceState({}, "", "/scripts");
    return route();
  }
  window.dispatchEvent(new CustomEvent("easywork:route", { detail: { path } }));
  try {
    if (path === "/" ) {
      return navigate(view.nav[0] ? view.nav[0].path : "/modules");
    }
    if (path === "/modules") return pageModules();
    if (path === "/conexoes") return pageConexoes();
    const cfg = path.match(/^\/modules\/([a-z0-9-]+)$/);
    if (cfg) return pageModuleSettings(cfg[1]);
    const nav = view.nav.find((n) => n.path === path);
    if (nav) return await pageModuleUI(nav);
    $main.replaceChildren(h("div", { class: "notice" }, h("h3", null, "Pagina nao encontrada"),
      h("p", { class: "muted" }, "Pode ser de uma extensao desligada."), link("/modules", "Ver extensoes")));
  } catch (err) {
    $main.replaceChildren(errorView(err instanceof ApiErr ? err : new ApiErr(0, { error: { message: String(err) } }), navigate));
  }
}

const head = (crumb, title, sub) => h("header", { class: "page-head" },
  h("div", { class: "crumb" }, crumb), h("h1", null, title), sub ? h("div", { class: "muted" }, sub) : null);

// --- extensoes (integracoes) -----------------------------------------------
async function setUnit(unit, on) {
  view = await api(`/api/units/${unit}`, { method: "PUT", body: { on } });
  route();
}
async function setPower(id, on) {
  view = await api(`/api/modules/${id}/power`, { method: "PUT", body: { on } });
  route();
}

function aiStatePill(m) {
  const hasKey = m.config.some((f) => f.key === "api_key" && f.has_value);
  const model = m.config.find((f) => f.key === "model");
  const ready = hasKey && model && model.value;
  return pill(ready ? "configurado" : "falta chave", ready ? "ok" : "warn");
}

function moduleCard(m) {
  return h("section", { class: "card mod-card" },
    h("div", { class: "mod-head" },
      h("div", null,
        h("h2", null, m.name, " ", h("span", { class: "muted small" }, `v${m.version}`)),
        h("div", { class: "muted" }, m.description)),
      h("span", { class: "spacer" }),
      toggle(m.enabled, (on) => setPower(m.id, on))),
    h("div", { class: "chips" },
      !view.github.ok ? pill("gh: nao conectado", "bad") : pill("gh: conectado", "ok"),
      ...m.gh_missing.map((s) => pill(`falta ${s}`, "warn")),
      ...m.cli.map((c) => pill(`${c}: ${m.cli_missing.includes(c) ? "nao instalado" : "ok"}`, m.cli_missing.includes(c) ? "bad" : "ok")),
      ...m.permissions.map((p) => pill(p)),
      m.id === "ai-providers" ? aiStatePill(m) : null,
      m.gh_missing.length ? h("code", { class: "fix" }, m.gh_fix) : null,
      h("a", { href: `/modules/${m.id}`, "data-link": "", class: "small" }, "Configurar")),
    h("div", { class: "sub-list" }, m.submodules.map((s) => h("div", { class: "sub-row card sub" },
      toggle(s.enabled, (on) => setUnit(s.unit, on)),
      h("div", null, h("div", null, s.name),
        s.blocked_by.length ? h("div", { class: "muted small" }, `Liga junto: ${s.blocked_by.join(", ")}`) : null),
      h("span", { class: "spacer" }),
      ...s.sensitive.map((p) => pill(p, "bad"))))),
  );
}

// Modulos com "package" viram um unico cartao, na posicao do modulo raiz (o de
// mesmo id do pacote). Pacote sem modulo raiz na view nao agrupa nada.
function moduleGroups(mods) {
  const ids = new Set(mods.map((m) => m.id));
  const roots = new Set(mods.filter((m) => m.package && ids.has(m.package)).map((m) => m.package));
  const members = new Map([...roots].map((id) => [id, []]));
  for (const m of mods) {
    const owner = roots.has(m.id) ? m.id : (m.package && roots.has(m.package) ? m.package : null);
    if (!owner) continue;
    const list = members.get(owner);
    if (roots.has(m.id)) list.unshift(m); else list.push(m);
  }
  const groups = [];
  for (const m of mods) {
    if (roots.has(m.id)) { groups.push({ root: m, members: members.get(m.id) }); continue; }
    if (m.package && roots.has(m.package)) continue;
    groups.push({ module: m });
  }
  return groups;
}

function packageCard(root, members) {
  const units = members.flatMap((m) => m.submodules.map((s) => s.unit));
  const onCount = members.reduce((n, m) => n + m.submodules.filter((s) => s.enabled).length, 0);
  const master = h("button", { class: "primary" }, onCount ? "Desligar pacote" : "Ligar pacote");
  master.addEventListener("click", async () => {
    master.disabled = true;
    try {
      const on = onCount === 0;
      for (const unit of units) view = await api(`/api/units/${unit}`, { method: "PUT", body: { on } });
    } finally {
      await route();
    }
  });
  return h("section", { class: "card pkg-card" },
    h("div", { class: "pkg-head" },
      h("div", { class: "pkg-title" },
        h("h2", null, root.name, " ", h("span", { class: "muted small" }, `v${root.version}`)),
        h("div", { class: "muted" }, root.description)),
      h("span", { class: "spacer" }),
      h("div", { class: "pkg-actions" },
        pill(`${members.length} extensoes`, "accent"),
        master)),
    h("div", { class: "pkg-members" }, members.map((m) => moduleCard(m))),
  );
}

function pageModules() {
  const groups = moduleGroups(view.modules);
  $main.replaceChildren(
    head("EasyWork / Integracoes", "Extensoes", "Ligue so o que voce usa. Cada parte so liga se o que ela requer estiver ligado."),
    h("div", { class: "mod-grid" }, groups.map((g) => g.root ? packageCard(g.root, g.members) : moduleCard(g.module))),
  );
}

function pageModuleSettings(id) {
  const m = view.modules.find((x) => x.id === id);
  if (!m) throw new ApiErr(404, { error: { message: "Extensao inexistente" } });
  const inputs = m.config.map((f) => {
    const secret = f.secret === true || f.type === "password";
    const kind = f.type === "boolean" ? "boolean"
      : f.type === "color" ? "color"
        : f.type === "select" ? "select"
          : secret ? "secret"
            : f.type === "number" ? "number" : "text";
    let el;
    if (kind === "select") {
      el = h("select", null, (f.options || []).map((opt) => {
        const value = String(typeof opt === "object" ? opt.value : opt);
        const label = typeof opt === "object" ? (opt.label || value) : value;
        return h("option", { value, selected: String(f.value ?? "") === value }, label);
      }));
    } else {
      const attrs = {
        type: kind === "boolean" ? "checkbox" : kind === "color" ? "color" : kind === "secret" ? "password" : kind === "number" ? "number" : "text",
      };
      if (kind === "boolean") attrs.checked = f.value === true;
      else attrs.value = secret ? "" : f.value == null ? "" : String(f.value);
      if (secret) {
        attrs.autocomplete = "off";
        attrs.placeholder = f.env ? "chave via ambiente" : f.has_value ? "•••• (salvo)" : "";
      }
      el = h("input", attrs);
    }
    return { f, secret, kind, el };
  });
  const msg = h("span", { class: "muted small" });
  const save = async () => {
    try {
      const body = Object.fromEntries(inputs.map(({ f, kind, el }) => [f.key, kind === "boolean" ? !!el.checked : el.value]));
      await api(`/api/modules/${id}/config`, { method: "PUT", body });
      await loadView();
      const fresh = view.modules.find((x) => x.id === id);
      inputs.forEach(({ f, secret, el }) => {
        if (!secret) return;
        const cur = fresh && fresh.config.find((x) => x.key === f.key);
        el.value = "";
        el.placeholder = cur && cur.env ? "chave via ambiente" : cur && cur.has_value ? "•••• (salvo)" : "";
      });
      const applied = Object.fromEntries(((fresh && fresh.config) || []).filter((f) => !f.secret).map((f) => [f.key, f.value]));
      window.dispatchEvent(new CustomEvent("easywork:module-config", { detail: { id, config: applied } }));
      msg.textContent = "Salvo.";
    } catch (e) { msg.textContent = e.message; }
  };
  $main.replaceChildren(
    head("EasyWork / Integracoes", m.name, "Configuracao local. O login do GitHub fica no gh; segredos ficam em ~/.easywork."),
    h("section", { class: "card stack" },
      inputs.length ? inputs.map(({ f, kind, el }) => kind === "boolean"
        ? h("label", { class: "row" }, el, h("span", null, f.label))
        : h("label", { class: "field" }, f.label, el))
        : h("div", { class: "muted" }, "Esta extensao nao tem configuracao."),
      inputs.length ? h("div", { class: "row" }, h("button", { class: "primary", onclick: save }, "Salvar"), msg) : null,
      h("div", { class: "chips" }, ...m.permissions.map((p) => pill(p)))),
  );
}

// --- conexoes (gh) --------------------------------------------------------
async function pageConexoes() {
  const gh = view.github;
  const missing = [...new Set(view.modules.flatMap((m) => m.gh_missing))];
  const fix = missing.length ? `gh auth refresh -h github.com -s ${missing.join(",")}` : "";
  const test = async () => { await api("/api/github/status?refresh=1").then((r) => { view.github = r; }); route(); };
  const box = gh.ok
    ? h("section", { class: "card stack" },
        h("div", { class: "row" }, h("h2", null, "GitHub (gh)"), pill("conectado", "ok"),
          h("span", { class: "spacer" }), h("span", { class: "muted small" }, `Conta: ${gh.viewer.login}`)),
        h("div", { class: "muted" }, "O EasyWork usa o login do gh que ja existe nesta maquina. Nenhum token e guardado aqui."),
        h("div", { class: "chips" }, ...gh.scopes.map((s) => pill(s))),
        missing.length ? h("div", { class: "notice warn" }, h("h3", null, "Faltam permissoes para algumas extensoes"),
          h("p", { class: "muted" }, `Falta: ${missing.join(", ")}. Rode no terminal e confirme no navegador:`),
          h("code", { class: "fix" }, fix)) : null,
        h("div", { class: "row" }, h("button", { onclick: test }, "Testar de novo")))
    : h("section", { class: "card stack" },
        h("div", { class: "row" }, h("h2", null, "GitHub (gh)"), pill("nao conectado", "bad")),
        h("div", { class: "muted" }, gh.message),
        gh.fix ? h("code", { class: "fix" }, gh.fix) : null,
        h("div", { class: "row" }, h("button", { onclick: test }, "Testar de novo")));
  $main.replaceChildren(
    head("EasyWork / Integracoes", "Conexoes", "Credenciais ficam com o gh (gh auth login). Aqui so mostramos o estado."),
    h("div", { class: "stack" }, box),
  );
}

// --- UI dos modulos --------------------------------------------------------
async function pageModuleUI(nav) {
  const mod = await import(`/modules/${nav.module}/ui/main.js`);
  const el = h("div");
  $main.replaceChildren(el);
  await mod.mount(el, {
    sub: nav.sub, h, navigate, errorView: (e) => errorView(e, navigate),
    api: (p, o) => api(`/api/m/${nav.module}${p}`, o),
    core: api,
    reloadView: loadView,
    units: new Set(view.modules.flatMap((m) => m.submodules.filter((s) => s.enabled).map((s) => s.unit))),
    url: new URL(location.href),
  });
}

route();
