// Helpers compartilhados (nucleo e modulos). Nunca usa innerHTML: dados do GitHub sao texto.

export class ApiErr extends Error {
  constructor(status, body) {
    const e = (body && body.error) || {};
    super(e.message || `Erro ${status}`);
    this.status = status;
    this.code = e.code || "error";
    this.extra = e;
  }
}

export async function api(path, { method = "GET", body } = {}) {
  const headers = {};
  if (method !== "GET") headers["X-EasyWork"] = "1";
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  } catch {
    throw new ApiErr(0, { error: { code: "offline", message: "Servidor local fora do ar." } });
  }
  let data = null;
  try { data = await res.json(); } catch { /* corpo vazio */ }
  if (!res.ok) throw new ApiErr(res.status, data);
  return data;
}

export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "value" || k === "checked" || k === "disabled" || k === "selected") el[k] = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

/** replaceChildren sem virar texto "null" (o DOM nativo nao ignora null/false). */
export function fill(el, ...kids) {
  el.replaceChildren(...kids.flat().filter((k) => k != null && k !== false));
}

export const pill = (text, tone = "") => h("span", { class: `pill ${tone}` }, text);

/** Label do GitHub com a cor real (hex de 6 digitos, com ou sem #). */
export function labelChip(name, color) {
  const el = h("span", { class: "label" }, name);
  const hex = String(color || "").replace(/^#/, "");
  if (/^[0-9a-f]{6}$/i.test(hex)) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    el.classList.add("label-color");
    el.style.setProperty("--label-bg", `#${hex}`);
    el.style.setProperty("--label-fg", lum > 0.55 ? "#111214" : "#ffffff");
  }
  return el;
}

export function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min`;
  if (s < 86400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86400)} d`;
}

export function toggle(checked, onChange, disabled = false) {
  return h("label", { class: "switch" },
    h("input", { type: "checkbox", checked, disabled, onchange: (e) => onChange(e.target.checked) }),
    h("i"));
}

// Mostra o erro do jeito certo para o usuario (gh faltando, escopo faltando, etc.).
export function errorView(err, navigate) {
  const go = (e) => { e.preventDefault(); navigate("/conexoes"); };
  const link = h("a", { href: "/conexoes", onclick: go }, "Ver conexoes");
  if (err.code === "missing_scope") {
    return h("div", { class: "notice warn" },
      h("h3", null, "Falta permissao no gh"),
      h("p", { class: "muted" }, err.message, " Rode no terminal e confirme no navegador:"),
      h("code", { class: "fix" }, err.extra.fix || "gh auth refresh -h github.com"), h("p", null, link));
  }
  if (err.code === "not_logged_in" || err.code === "gh_missing") {
    return h("div", { class: "notice warn" },
      h("h3", null, err.code === "gh_missing" ? "gh nao instalado" : "gh nao esta logado"),
      h("p", { class: "muted" }, err.message),
      h("code", { class: "fix" }, err.extra.fix || "gh auth login"), h("p", null, link));
  }
  return h("div", { class: "notice bad" }, h("h3", null, "Nao deu certo"), h("p", { class: "muted" }, err.message));
}

// --- modal de confirmacao (sempre pede o ok do usuario antes de algo sensivel) ---
export function modal({ title, content, actions }) {
  const close = () => back.remove();
  const back = h("div", { class: "modal-back", onclick: (e) => { if (e.target === back) close(); } },
    h("div", { class: "modal", role: "dialog", "aria-modal": "true" },
      h("h2", null, title), h("div", { class: "modal-body" }, content),
      h("div", { class: "row modal-actions" }, h("span", { class: "spacer" }),
        ...actions.map((a) => h("button", {
          class: a.primary ? "primary" : a.danger ? "danger" : "",
          onclick: async () => { if (a.onClick) { const keep = await a.onClick(); if (keep === false) return; } close(); },
        }, a.label)))));
  document.body.append(back);
  return close;
}

export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch { return false; }
}

// --- menu ⋯ de acoes de linha (botoes ocultos + menu flutuante) ----------
let actMenuEl = null;
let actOpenCell = null;
let actTimer = null;

function ensureActMenu() {
  if (actMenuEl) return actMenuEl;
  actMenuEl = h("div", { class: "act-menu", role: "menu" });
  actMenuEl.addEventListener("mouseenter", () => clearTimeout(actTimer));
  actMenuEl.addEventListener("mouseleave", scheduleCloseActMenu);
  document.body.append(actMenuEl);
  return actMenuEl;
}

function closeActMenu() {
  clearTimeout(actTimer);
  if (actMenuEl) actMenuEl.classList.remove("open");
  if (actOpenCell) actOpenCell.closest("tr")?.classList.remove("act-open");
  actOpenCell = null;
}

function scheduleCloseActMenu() {
  clearTimeout(actTimer);
  actTimer = setTimeout(closeActMenu, 220);
}

function visibleActionButtons(btns) {
  return [...btns.querySelectorAll("button")].filter((b) => !b.disabled);
}

function openActMenu(cell, headText) {
  clearTimeout(actTimer);
  if (actOpenCell === cell) return;
  closeActMenu();
  const src = cell.querySelector(".btns");
  const trig = cell.querySelector(".act-trigger");
  if (!src || !trig) return;
  const btns = visibleActionButtons(src);
  if (!btns.length) return;

  const menu = ensureActMenu();
  fill(menu);
  if (headText) menu.append(h("div", { class: "act-head" }, headText));
  for (const b of btns) {
    menu.append(h("button", {
      type: "button",
      class: `act-item${b.classList.contains("primary") ? " is-primary" : ""}`,
      role: "menuitem",
      onclick: () => { closeActMenu(); b.click(); },
    }, h("span", null, b.textContent.trim()), h("span", { class: "act-via" }, b.dataset.via || "")));
  }

  menu.style.visibility = "hidden";
  menu.classList.add("open");
  const r = trig.getBoundingClientRect();
  const w = menu.offsetWidth;
  const hgt = menu.offsetHeight;
  let left = r.right - w;
  if (left < 8) left = r.left;
  left = Math.max(8, Math.min(left, window.innerWidth - w - 8));
  let top = r.bottom + 4;
  if (top + hgt > window.innerHeight - 8) top = Math.max(8, r.top - hgt - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.visibility = "";
  actOpenCell = cell;
  cell.closest("tr")?.classList.add("act-open");
}

function wireActCell(cell, headText) {
  const btns = cell.querySelector(".btns");
  const trig = cell.querySelector(".act-trigger");
  if (!btns || !trig) return;

  const refresh = () => {
    const n = visibleActionButtons(btns).length;
    trig.disabled = n === 0;
    trig.classList.toggle("empty", n === 0);
    trig.replaceChildren(
      n ? h("span", { class: "act-dots" }, "⋯") : h("span", { class: "act-dots" }, "—"),
      n ? h("span", { class: "act-count" }, String(n)) : null,
    );
    trig.title = n
      ? `${n} ${n === 1 ? "acao disponivel" : "acoes disponiveis"}`
      : "Nenhuma acao disponivel";
  };
  refresh();
  new MutationObserver(refresh).observe(btns, { childList: true, subtree: true, attributes: true, attributeFilter: ["disabled", "class"] });

  cell.addEventListener("mouseenter", () => openActMenu(cell, headText));
  cell.addEventListener("mouseleave", scheduleCloseActMenu);
  trig.addEventListener("click", (e) => {
    e.stopPropagation();
    if (actOpenCell === cell) closeActMenu();
    else openActMenu(cell, headText);
  });
}

if (typeof document !== "undefined") {
  document.addEventListener("click", (e) => {
    if (actMenuEl && !actMenuEl.contains(e.target) && !e.target.closest(".act-cell")) closeActMenu();
  });
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeActMenu(); });
  window.addEventListener("scroll", closeActMenu, true);
}

/** Celula com gatilho ⋯ e menu de acoes. actions: { label, via, primary?, onClick, disabled? } */
export function actMenuCell(actions, { head } = {}) {
  const btns = h("div", { class: "btns act-hidden" }, ...actions.filter(Boolean).map((a) =>
    h("button", {
      type: "button",
      class: a.primary ? "primary" : "",
      disabled: a.disabled,
      "data-via": a.via || "",
      onclick: a.onClick,
    }, a.label),
  ));
  const cell = h("td", { class: "act-cell" },
    btns,
    h("button", { type: "button", class: "act-trigger", "aria-haspopup": "menu" }),
  );
  wireActCell(cell, head);
  return cell;
}

// --- markdown minimo e SEGURO (so DOM, nunca innerHTML) ---
function imageAllowed(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "github.com" || host === "githubusercontent.com" || host.endsWith(".githubusercontent.com");
  } catch {
    return false;
  }
}

function imageToken(tok) {
  const m = tok.match(/^!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)$/);
  if (!m) return null;
  const [, alt, url] = m;
  if (imageAllowed(url)) {
    return h("img", { src: url, alt, loading: "eager", referrerpolicy: "no-referrer" });
  }
  // Imagem fora da allowlist vira link (https) ou texto; nunca vira <img>.
  return url.startsWith("https:")
    ? h("a", { href: url, target: "_blank", rel: "noopener" }, alt || url)
    : (alt || url);
}

function htmlAttr(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const m = tag.match(re);
  if (!m) return "";
  return String(m[1] ?? m[2] ?? m[3] ?? "").replace(/&amp;/g, "&");
}

/** <img ...> cru vindo do GitHub: extrai apenas src/alt e valida o host. */
function htmlImageToken(tag) {
  const src = htmlAttr(tag, "src");
  if (!src) return null;
  const alt = htmlAttr(tag, "alt");
  if (imageAllowed(src)) {
    return h("img", { src, alt, loading: "eager", referrerpolicy: "no-referrer" });
  }
  return src.startsWith("https:")
    ? h("a", { href: src, target: "_blank", rel: "noopener" }, alt || src)
    : (alt || src);
}

function inline(text) {
  const out = [];
  const re = /(<img\b[^>]*>|!\[[^\]]*\]\((?:https?:\/\/)[^)\s]+\)|\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/gi;
  let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (/^<img\b/i.test(tok)) { const img = htmlImageToken(tok); if (img != null) out.push(img); }
    else if (tok.startsWith("![")) { const img = imageToken(tok); if (img != null) out.push(img); }
    else if (tok.startsWith("**")) out.push(h("strong", null, tok.slice(2, -2)));
    else if (tok.startsWith("`")) out.push(h("code", null, tok.slice(1, -1)));
    else { const mm = tok.match(/^\[([^\]]+)\]\((.+)\)$/); out.push(h("a", { href: mm[2], target: "_blank", rel: "noopener" }, mm[1])); }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function md(src) {
  const root = h("div", { class: "md" });
  let list = null, tasks = null, fence = null;
  for (const line of String(src || "").split("\n")) {
    if (line.trim().startsWith("```")) {
      if (fence) { root.append(h("pre", null, h("code", null, fence.join("\n")))); fence = null; }
      else fence = [];
      continue;
    }
    if (fence) { fence.push(line); continue; }
    const task = line.match(/^\s*(?:[-*]\s+)?\[([ xX])\]\s+(.*)$/);
    if (task) {
      if (!tasks) { tasks = h("ul", { class: "md-tasks" }); root.append(tasks); }
      const done = task[1].toLowerCase() === "x";
      tasks.append(h("li", { class: `md-task${done ? " done" : ""}` },
        h("input", { type: "checkbox", checked: done, disabled: true, "aria-label": done ? "concluido" : "pendente" }),
        h("span", null, ...inline(task[2]))));
      list = null;
      continue;
    }
    const li = line.match(/^\s*[-*]\s+(.*)$/);
    if (li) { tasks = null; if (!list) { list = h("ul"); root.append(list); } list.append(h("li", null, ...inline(li[1]))); continue; }
    list = null;
    tasks = null;
    const hd = line.match(/^(#{1,4})\s+(.*)$/);
    if (hd) root.append(h(`h${Math.min(hd[1].length + 2, 5)}`, null, ...inline(hd[2])));
    else if (line.trim()) root.append(h("p", null, ...inline(line)));
  }
  if (fence) root.append(h("pre", null, h("code", null, fence.join("\n"))));
  return root;
}
