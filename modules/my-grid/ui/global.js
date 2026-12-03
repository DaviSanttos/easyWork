// MyGrid: ativa/desativa a edicao da ordem da navbar esquerda.
// A ordem salva fica na config `order` do modulo (paths separados por virgula).

const MODULE_ID = "my-grid";
const UNIT = "my-grid.nav-order";
const CSS_HREF = "/modules/my-grid/ui/main.css";
const CONFIG_URL = `/api/modules/${MODULE_ID}/config`;

let enabled = false;
let editing = false;
let savedOrder = [];
let dragEl = null;
let applying = false;
let scheduled = false;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="my-grid"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "my-grid";
  document.head.append(link);
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules) ? view.modules.find((x) => x.id === MODULE_ID) : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

async function getJson(url) {
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function parseOrder(value) {
  return String(value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function loadConfig() {
  try {
    const data = await getJson(CONFIG_URL);
    savedOrder = parseOrder(data.order);
  } catch {
    savedOrder = [];
  }
  schedule();
}

function side() {
  return document.getElementById("side");
}

function navLinks() {
  const root = side();
  if (!root) return [];
  return [...root.querySelectorAll(".nav-link")]
    .filter((a) => !a.closest(".side-panel") && !a.closest(".side-foot"));
}

function ensureContainer(root) {
  let box = root.querySelector(".ew-mygrid-nav");
  if (box) return box;
  box = document.createElement("div");
  box.className = "ew-mygrid-nav";
  const brand = root.querySelector(".brand");
  if (brand) brand.after(box);
  else root.prepend(box);
  box.addEventListener("dragstart", onDragStart);
  box.addEventListener("dragover", onDragOver);
  box.addEventListener("drop", (e) => { e.preventDefault(); cleanupDrag(); });
  box.addEventListener("dragend", cleanupDrag);
  box.addEventListener("click", (e) => {
    if (!editing) return;
    e.preventDefault();
    e.stopPropagation();
  }, true);
  return box;
}

function orderedLinks() {
  const links = navLinks();
  if (editing || !savedOrder.length) return links;
  const byHref = new Map(links.map((a) => [a.getAttribute("href"), a]));
  const ordered = [];
  for (const href of savedOrder) {
    const link = byHref.get(href);
    if (link) {
      ordered.push(link);
      byHref.delete(href);
    }
  }
  for (const link of links) {
    if (byHref.has(link.getAttribute("href"))) ordered.push(link);
  }
  return ordered;
}

function setDraggable(on) {
  for (const link of navLinks()) {
    if (on) link.setAttribute("draggable", "true");
    else link.removeAttribute("draggable");
  }
}

function ensureToggle(root) {
  let btn = root.querySelector(".ew-mygrid-toggle");
  if (!btn) {
    btn = document.createElement("button");
    btn.type = "button";
    btn.className = "side-btn ew-mygrid-toggle";
    btn.textContent = "Editar ordem";
    btn.addEventListener("click", () => enterEdit());
    const foot = root.querySelector(".side-foot");
    if (foot) foot.prepend(btn);
    else root.append(btn);
  }
  btn.hidden = editing;
  return btn;
}

function ensurePanel(root) {
  let panel = root.querySelector(".ew-mygrid-panel");
  if (panel) return panel;
  panel = document.createElement("div");
  panel.className = "ew-mygrid-panel";
  const text = document.createElement("div");
  text.className = "muted small";
  text.textContent = "Arraste os links para ordenar.";
  const actions = document.createElement("div");
  actions.className = "row";
  const save = document.createElement("button");
  save.type = "button";
  save.className = "primary";
  save.textContent = "Salvar";
  save.addEventListener("click", () => exitEdit(true));
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "Cancelar";
  cancel.addEventListener("click", () => exitEdit(false));
  actions.append(save, cancel);
  panel.append(text, actions);
  const foot = root.querySelector(".side-foot");
  if (foot) root.insertBefore(panel, foot);
  else root.append(panel);
  return panel;
}

function onExtensionsPage() {
  return location.pathname === "/modules";
}

function applyLayout() {
  const root = side();
  if (!root || !enabled) return;
  ensureCss();
  if (onExtensionsPage()) {
    ensureToggle(root);
  } else {
    if (editing) {
      editing = false;
      cleanupDrag();
    }
    root.querySelector(".ew-mygrid-toggle")?.remove();
    root.querySelector(".ew-mygrid-panel")?.remove();
  }

  const shouldFlatten = editing || savedOrder.length > 0;
  root.classList.toggle("ew-mygrid-flat", shouldFlatten);
  root.classList.toggle("ew-mygrid-editing", editing);

  const panel = root.querySelector(".ew-mygrid-panel");
  if (panel) panel.hidden = !editing;

  if (!shouldFlatten) {
    setDraggable(false);
    return;
  }

  const box = ensureContainer(root);
  const links = orderedLinks();
  applying = true;
  for (const link of links) box.append(link);
  setDraggable(editing);
  requestAnimationFrame(() => { applying = false; });
}

function enterEdit() {
  if (!enabled || !onExtensionsPage()) return;
  editing = true;
  const root = side();
  if (!root) return;
  ensurePanel(root);
  applyLayout();
}

async function exitEdit(save) {
  const root = side();
  if (save) {
    const order = navLinks().map((a) => a.getAttribute("href"));
    try {
      await fetch(CONFIG_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "X-EasyWork": "1" },
        body: JSON.stringify({ order: order.join(",") }),
      });
      savedOrder = order;
    } catch { /* mantem a ordem anterior */ }
  }
  editing = false;
  cleanupDrag();
  if (root) {
    const panel = root.querySelector(".ew-mygrid-panel");
    if (panel) panel.remove();
  }
  if (!save && !savedOrder.length) {
    // Sem ordem salva, recarrega para restaurar os grupos originais da navbar.
    location.reload();
    return;
  }
  applyLayout();
}

function cleanupDrag() {
  if (dragEl) dragEl.classList.remove("ew-dragging");
  dragEl = null;
}

function onDragStart(e) {
  if (!editing) return;
  const link = e.target.closest ? e.target.closest(".nav-link") : null;
  if (!link) return;
  dragEl = link;
  link.classList.add("ew-dragging");
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", link.getAttribute("href") || "");
  }
}

function onDragOver(e) {
  if (!editing || !dragEl) return;
  e.preventDefault();
  const target = e.target.closest ? e.target.closest(".nav-link") : null;
  if (!target || target === dragEl) return;
  const box = ensureContainer(side());
  const rect = target.getBoundingClientRect();
  const before = e.clientY < rect.top + rect.height / 2;
  box.insertBefore(dragEl, before ? target : target.nextSibling);
}

function schedule() {
  if (scheduled || applying) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    if (enabled) applyLayout();
  });
}

export function initMyGrid() {
  if (typeof document === "undefined") return;
  const root = side();
  if (root) {
    new MutationObserver(() => {
      if (applying || !enabled || editing) return;
      schedule();
    }).observe(root, { childList: true, subtree: true });
  }
  window.addEventListener("easywork:route", () => applyLayout());
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    if (!enabled) {
      editing = false;
      cleanupDrag();
      const old = side()?.querySelector(".ew-mygrid-nav");
      if (old) old.remove();
      side()?.classList.remove("ew-mygrid-flat", "ew-mygrid-editing");
      side()?.querySelectorAll(".ew-mygrid-toggle, .ew-mygrid-panel").forEach((el) => el.remove());
      return;
    }
    loadConfig();
    applyLayout();
  });
  loadConfig();
  applyLayout();
}

initMyGrid();
