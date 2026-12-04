// Discord Theme: aplica/remove a classe do tema e a variante de cores escolhida.

const UNIT = "discord-theme.theme";
const CSS_HREF = "/modules/discord-theme/ui/theme.css";
const CONFIG_URL = "/api/modules/discord-theme/config";
const ROOT_CLASS = "ew-discord";
const VARIANTS = new Set(["default", "dracula", "light", "high-contrast"]);
const SIDE_KEY = "easywork.side.collapsed";
const SIDE_CLASS = "ew-side-collapsed";
const SIDE_ANIM_CLASS = "ew-side-animate";
const SVG_NS = "http://www.w3.org/2000/svg";
const CHEVRON_LEFT = "M10 3 5 8l5 5";
const CHEVRON_RIGHT = "M6 3l5 5-5 5";

let enabled = true;
let variant = "default";
let configLoaded = false;
let sideCollapsed = readSideCollapsed();
let sideButton = null;

// Preferencia da navbar recolhida: "1"/"0" em localStorage, sem quebrar em
// navegacao privada/armazenamento bloqueado.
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

// Chevron desenhado via DOM (sem innerHTML); a direcao e trocada no path.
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

function ensureCss() {
  if (document.querySelector('link[data-ew-css="discord-theme"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "discord-theme";
  document.head.append(link);
}

function apply() {
  ensureCss();
  const root = document.documentElement;
  root.classList.toggle(ROOT_CLASS, enabled);
  // A retracao so vale para o tema Discord: fora dele a classe e removida,
  // mas a preferencia continua guardada para quando o tema voltar.
  root.classList.toggle(SIDE_CLASS, enabled && sideCollapsed);
  if (variant === "default") root.removeAttribute("data-discord-variant");
  else root.setAttribute("data-discord-variant", variant);
  // O botao nasce/morre junto com o tema, e nao interfere em outros temas.
  if (enabled) ensureSideButton();
  else removeSideButton();
}

async function loadConfig() {
  try {
    const res = await fetch(CONFIG_URL, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    variant = VARIANTS.has(data.variant) ? data.variant : "default";
    configLoaded = true;
  } catch {
    variant = "default";
  }
  apply();
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules) ? view.modules.find((x) => x.id === "discord-theme") : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

export function initDiscordTheme() {
  if (typeof document === "undefined") return;
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    // Aplica ja no toggle (o botao acompanha o tema na hora) e, se preciso,
    // busca a variante de cores em seguida.
    apply();
    if (enabled && !configLoaded) loadConfig();
  });
  window.addEventListener("easywork:module-config", (event) => {
    const detail = event.detail || {};
    if (detail.id !== "discord-theme") return;
    variant = VARIANTS.has(detail.config.variant) ? detail.config.variant : "default";
    configLoaded = true;
    apply();
  });
  apply();
  loadConfig();
  // Habilita as transicoes so depois do primeiro frame: restaurar o estado
  // persistido no boot nao deve deslizar a sidebar.
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : (fn) => fn();
  raf(() => document.documentElement.classList.add(SIDE_ANIM_CLASS));
}

initDiscordTheme();
