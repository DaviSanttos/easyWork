// 4Speed: Ctrl+K abre uma busca rapida.
//
// - Digitou texto? lista ate 10 issues da organizacao/repo configurado enquanto pesquisa.
// - "Issue 2403", "#2403", "2403", "owner/repo#2403" ou URL da issue abrem a issue.
// - Com o Issue Viewer ligado (window.__ewIssueViewer), abre no painel lateral;
//   senao abre o GitHub em uma aba nova.

import { h } from "/web/ui.js";

const MODULE_ID = "perfectview";
const UNIT = "perfectview.search";
const CSS_HREF = "/modules/perfectview/ui/search.css";
const CONFIG_URL = `/api/modules/${MODULE_ID}/config`;
const GITHUB = "https://github.com";

let enabled = false;
let config = { org: "", repo: "", preferViewer: true };
let configReady = Promise.resolve();
let modal = null;
let input = null;
let statusEl = null;
let resultsEl = null;
let results = [];
let activeIndex = -1;
let searchSeq = 0;
let searchTimer = 0;
let closingModal = null;

function motionEnabled() {
  return document.documentElement.classList.contains("ew-motion")
    && !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const ORG_RE = /^[A-Za-z0-9-]{1,39}$/;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="perfectview-search"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "perfectview-search";
  document.head.append(link);
}

function validRepo(repo) {
  return typeof repo === "string" && REPO_RE.test(repo.trim());
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function loadConfig() {
  try {
    const data = await getJson(CONFIG_URL);
    config = {
      org: ORG_RE.test(String(data.org || "").trim()) ? String(data.org).trim() : "",
      repo: validRepo(data.repo) ? data.repo.trim() : "",
      preferViewer: data.preferViewer !== false,
    };
  } catch {
    config = { org: "", repo: "", preferViewer: true };
  }
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules) ? view.modules.find((x) => x.id === MODULE_ID) : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

function status(text, tone = "") {
  if (!statusEl) return;
  statusEl.textContent = text || "";
  statusEl.className = `fs-status ${tone}`;
}

function closeModal(restoreFocus = true) {
  if (!modal) return;
  const back = modal.back;
  modal = null;
  input = null;
  statusEl = null;
  resultsEl = null;
  results = [];
  activeIndex = -1;
  searchSeq += 1;
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
  if (closingModal) { closingModal.remove(); closingModal = null; }
  if (motionEnabled()) {
    back.classList.add("fs-closing");
    closingModal = back;
    setTimeout(() => {
      if (closingModal === back) closingModal = null;
      back.remove();
    }, 170);
  } else {
    back.remove();
  }
  if (restoreFocus) {
    try { document.body.focus(); } catch { /* sem foco */ }
  }
}

function openModal() {
  if (closingModal) { closingModal.remove(); closingModal = null; }
  if (modal) {
    try { input.focus(); input.select(); } catch { /* ignore */ }
    return;
  }
  ensureCss();
  const field = h("input", {
    class: "fs-input",
    type: "text",
    placeholder: "Busque issues pelo nome...",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Busca do 4Speed",
  });
  const msg = h("div", { class: "fs-status" });
  const list = h("div", { class: "fs-results", role: "listbox", "aria-label": "Issues encontradas" });
  const back = h("div", {
    class: "fs-backdrop",
    onclick: (e) => { if (e.target === back) closeModal(); },
  },
    h("div", { class: "fs-modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "fs-title" },
      h("div", { class: "fs-head" },
        h("h2", { id: "fs-title" }, "4Speed"),
        h("span", { class: "fs-kbd" }, "Ctrl K")),
      field,
      list,
      msg,
      h("div", { class: "fs-hint" },
        "Digite para listar ate 10 issues. ", h("code", null, "Issue 2403"), " abre direto; ",
        h("code", null, "owner/repo#2403"), " e URLs tambem funcionam.",
        h("div", { class: "fs-note" },
          h("span", null, "↑↓ navegam · Enter abre · Esc fecha")))));
  document.body.append(back);
  modal = { back };
  input = field;
  statusEl = msg;
  resultsEl = list;

  field.addEventListener("input", () => scheduleSearch());
  field.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submit();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      moveActive(1);
      return;
    }
    if (e.key === "ArrowUp") {
      e.preventDefault();
      moveActive(-1);
    }
  });
  setTimeout(() => { try { field.focus(); } catch { /* ignore */ } }, 0);
}

function renderResults() {
  if (!resultsEl) return;
  resultsEl.replaceChildren(...results.map((it, i) => h("button", {
    class: `fs-result${i === activeIndex ? " on" : ""}`,
    type: "button",
    role: "option",
    "aria-selected": i === activeIndex ? "true" : "false",
    onmouseenter: () => { activeIndex = i; renderResults(); },
    onclick: () => {
      if (!it.repo) return;
      closeModal();
      openIssue(it.repo, it.number);
    },
  },
    h("span", { class: "fs-result-top" },
      h("code", { class: "fs-result-ref" }, `${it.repo || "?"}#${it.number}`),
      h("span", { class: `fs-result-state ${it.state === "closed" ? "closed" : "open"}` },
        it.state === "closed" ? "Fechada" : "Aberta")),
    h("span", { class: "fs-result-title" }, it.title || "(sem titulo)"))));
}

function renderSearchLoading() {
  results = [];
  activeIndex = -1;
  if (!resultsEl) return;
  resultsEl.replaceChildren(...[0, 1, 2].map(() => h("div", { class: "fs-result fs-skel" },
    h("div", { class: "ew-skel-line w50" }),
    h("div", { class: "ew-skel-line" }))));
  resultsEl.hidden = false;
}

function moveActive(delta) {
  if (!results.length) return;
  activeIndex = (activeIndex + delta + results.length) % results.length;
  renderResults();
}

async function liveSearch(text) {
  const seq = ++searchSeq;
  renderSearchLoading();
  status("Buscando issues...", "muted");
  try {
    const qs = new URLSearchParams({ q: text, limit: "10" });
    const data = await getJson(`/api/m/${MODULE_ID}/search?${qs}`);
    if (seq !== searchSeq || !input) return;
    results = Array.isArray(data.items) ? data.items : [];
    activeIndex = results.length ? 0 : -1;
    renderResults();
    status(results.length ? `${results.length} issue(s) encontrada(s).` : "Nenhuma issue encontrada.", results.length ? "muted" : "muted");
  } catch {
    if (seq !== searchSeq || !input) return;
    results = [];
    activeIndex = -1;
    renderResults();
    status("Falha ao buscar. Enter abre a busca no GitHub.", "bad");
  }
}

function scheduleSearch() {
  if (!input) return;
  const text = input.value.trim();
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = 0; }
  if (!text || text.length < 2 || parseIssue(text)) {
    searchSeq += 1;
    results = [];
    activeIndex = -1;
    renderResults();
    status("");
    return;
  }
  searchTimer = setTimeout(() => { searchTimer = 0; liveSearch(text); }, 250);
}

function parseIssue(text) {
  const t = String(text || "").trim();
  let m = t.match(/^https?:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\b/i);
  if (m) return { repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  m = t.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/);
  if (m) return { repo: m[1], number: Number(m[2]) };
  m = t.match(/^(?:issue\s*#?|#)\s*(\d+)$/i);
  if (m) return { number: Number(m[1]) };
  m = t.match(/^(\d+)$/);
  if (m) return { number: Number(m[1]) };
  return null;
}

async function boardRepoFor(number) {
  try {
    const cfg = await getJson("/api/modules/github-projects/config");
    if (!cfg || !cfg.project) return "";
    const project = await getJson("/api/m/github-projects/project");
    let view = Number(new URLSearchParams(location.search).get("view"))
      || (project.views && project.views[0] && project.views[0].number);
    if (!view) return "";
    let after = null;
    for (let page = 0; page < 20; page += 1) {
      const qs = new URLSearchParams({ view: String(view) });
      if (after) qs.set("after", after);
      const data = await getJson(`/api/m/github-projects/items?${qs}`);
      const hit = (data.items || []).find((it) => it.number === number && it.type === "Issue");
      if (hit && hit.repo) return hit.repo;
      after = data.next;
      if (!after) break;
    }
  } catch { /* sem board/config: cai no fallback */ }
  const link = document.querySelector('a[href*="github.com/"][href*="/issues/"]');
  if (link) {
    const m = link.href.match(/^https?:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/\d+/);
    if (m) return `${m[1]}/${m[2]}`;
  }
  return "";
}

function openIssue(repo, number) {
  const url = `${GITHUB}/${repo}/issues/${number}`;
  const viewer = window.__ewIssueViewer;
  if (config.preferViewer && viewer && typeof viewer.open === "function") {
    viewer.open(repo, number);
    return;
  }
  window.open(url, "_blank", "noopener");
}

function search(text) {
  const query = encodeURIComponent(config.org ? `org:${config.org} ${text}` : text);
  const url = config.repo
    ? `${GITHUB}/${config.repo}/issues?q=${query}`
    : `${GITHUB}/search?q=${query}&type=issues`;
  window.open(url, "_blank", "noopener");
}

async function submit() {
  if (!input) return;
  await configReady;
  const text = input.value.trim();
  if (!text) return;
  const target = parseIssue(text);
  if (!target) {
    if (results.length) {
      const chosen = results[activeIndex >= 0 ? activeIndex : 0];
      if (chosen && chosen.repo) {
        closeModal();
        openIssue(chosen.repo, chosen.number);
        return;
      }
    }
    closeModal();
    search(text);
    return;
  }
  status("Procurando a issue...", "muted");
  let repo = target.repo || (validRepo(config.repo) ? config.repo : "");
  if (!repo) repo = await boardRepoFor(target.number);
  if (!repo) {
    status("Nao encontrei o repositorio. Use owner/repo#123 ou configure o repositorio no 4Speed.", "bad");
    return;
  }
  closeModal();
  openIssue(repo, target.number);
}

export function initFourSpeed() {
  if (typeof document === "undefined") return;
  ensureCss();
  configReady = loadConfig();

  document.addEventListener("keydown", (e) => {
    if (!enabled) return;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && String(e.key).toLowerCase() === "k") {
      e.preventDefault();
      openModal();
      return;
    }
    if (e.key === "Escape" && modal) {
      e.preventDefault();
      closeModal();
    }
  });

  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    if (!enabled) closeModal(false);
    else configReady = loadConfig();
  });
  window.addEventListener("easywork:module-config", (event) => {
    const detail = event.detail || {};
    if (detail.id !== MODULE_ID) return;
    config = {
      org: ORG_RE.test(String(detail.config.org || "").trim()) ? String(detail.config.org).trim() : "",
      repo: validRepo(detail.config.repo) ? String(detail.config.repo).trim() : "",
      preferViewer: detail.config.preferViewer !== false,
    };
  });
}

initFourSpeed();
