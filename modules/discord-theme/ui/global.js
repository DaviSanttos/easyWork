// Discord Theme: aplica/remove a classe do tema e a variante de cores escolhida.

const UNIT = "discord-theme.theme";
const CSS_HREF = "/modules/discord-theme/ui/theme.css";
const CONFIG_URL = "/api/modules/discord-theme/config";
const ROOT_CLASS = "ew-discord";
const VARIANTS = new Set(["default", "dracula", "light", "high-contrast"]);

let enabled = true;
let variant = "default";
let configLoaded = false;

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
  if (variant === "default") root.removeAttribute("data-discord-variant");
  else root.setAttribute("data-discord-variant", variant);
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
    if (enabled && !configLoaded) loadConfig();
    else apply();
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
}

initDiscordTheme();
