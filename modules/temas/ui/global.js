// Temas: aplica o tema salvo no boot, reage ao ligar/desligar do modulo e
// oferece o botao de recolher a sidebar. Os estilos neutros ficam em temas.css.

import {
  applyTheme, loadTheme, readCatalog, readHint, rememberHint, resetTheme,
} from "./theme.js";

const MODULE_ID = "temas";
const UNIT = "temas.themes";
const THEMES_CSS = "/modules/temas/ui/temas.css";
const SIDE_KEY = "easywork.side.collapsed";
const SIDE_CLASS = "ew-side-collapsed";
const SIDE_ANIM_CLASS = "ew-side-animate";
const SVG_NS = "http://www.w3.org/2000/svg";
const CHEVRON_LEFT = "M10 3 5 8l5 5";
const CHEVRON_RIGHT = "M6 3l5 5-5 5";

let enabled = false;
let state = null;
let loaded = false;
let started = false;
let sideCollapsed = readSideCollapsed();
let sideButton = null;

// Preferencia da navbar recolhida: "1"/"0" no localStorage, tolerante a
// navegacao privada ou armazenamento bloqueado.
function readSideCollapsed() {
  try {
    return window.localStorage.getItem(SIDE_KEY) === "1";
  } catch {
    return false;
  }
}

function saveSideCollapsed(collapsed) {
  try {
    window.localStorage.setItem(SIDE_KEY, collapsed ? "1" : "0");
  } catch {
    /* sem storage */
  }
}

function ensureThemesCss() {
  if (document.querySelector('link[data-ew-css="temas"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = THEMES_CSS;
  link.dataset.ewCss = "temas";
  document.head.append(link);
}

function removeThemesCss() {
  for (const link of document.querySelectorAll('link[data-ew-css="temas"]')) link.remove();
}

// Chevron desenhado via DOM (sem innerHTML); a direcao troca no path.
function sideChevron() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "2");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

function renderSideButton() {
  if (!sideButton) return;
  const label = sideCollapsed ? "Expandir navbar" : "Retrair navbar";
  sideButton.setAttribute("aria-expanded", String(!sideCollapsed));
  sideButton.setAttribute("aria-label", label);
  sideButton.title = label;
  const path = sideButton.querySelector("path");
  if (path) path.setAttribute("d", sideCollapsed ? CHEVRON_RIGHT : CHEVRON_LEFT);
}

function setSideCollapsed(collapsed, persist) {
  sideCollapsed = collapsed;
  document.documentElement.classList.toggle(SIDE_CLASS, collapsed);
  if (persist) saveSideCollapsed(collapsed);
  renderSideButton();
}

function ensureSideButton() {
  if (sideButton || !document.body) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "ew-side-toggle";
  // Referencia explicita ao <aside id="side"> para leitores de tela.
  button.setAttribute("aria-controls", "side");
  button.append(sideChevron());
  button.addEventListener("click", () => setSideCollapsed(!sideCollapsed, true));
  document.body.append(button);
  sideButton = button;
  renderSideButton();
}

function removeSideButton() {
  if (!sideButton) return;
  sideButton.remove();
  sideButton = null;
}

function applyEnabled() {
  if (!enabled) {
    resetTheme();
    document.documentElement.classList.remove(SIDE_CLASS);
    removeSideButton();
    removeThemesCss();
    return;
  }
  ensureThemesCss();
  // O hint e atualizado pela pagina /temas a cada mudanca, entao ele vence o
  // estado carregado no boot quando o usuario troca de tema e navega.
  const current = readHint() || state || { theme: "discord", accent: "" };
  applyTheme(current, readCatalog());
  document.documentElement.classList.toggle(SIDE_CLASS, sideCollapsed);
  ensureSideButton();
}

async function refreshTheme() {
  try {
    state = await loadTheme();
    rememberHint(state);
  } catch {
    // Sem servidor ou submodulo desligado: segue com o hint (ou o padrao).
    return;
  }
  if (enabled) applyTheme(state, readCatalog());
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules)
    ? view.modules.find((item) => item.id === MODULE_ID)
    : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

export function initTemas() {
  if (typeof document === "undefined" || started) return;
  started = true;
  // O script global so e importado quando o modulo esta ligado. Aplica o hint
  // antes de qualquer fetch para evitar o piscar do tema padrao do nucleo.
  state = readHint();
  enabled = true;
  applyEnabled();
  loaded = true;
  refreshTheme();

  window.addEventListener("easywork:modules", (event) => {
    const wasEnabled = enabled;
    enabled = moduleIsOn(event.detail);
    if (!enabled) {
      applyEnabled();
      return;
    }
    applyEnabled();
    if (!loaded || !wasEnabled) {
      loaded = true;
      refreshTheme();
    }
  });

  // Habilita as transicoes so depois do primeiro frame: restaurar o estado
  // salvo no boot nao deve deslizar a sidebar.
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => fn();
  raf(() => document.documentElement.classList.add(SIDE_ANIM_CLASS));
}

initTemas();
