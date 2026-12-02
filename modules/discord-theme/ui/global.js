// Discord Theme: aplica/remove a classe do tema quando a extensao esta ligada.

const UNIT = "discord-theme.theme";
const CSS_HREF = "/modules/discord-theme/ui/theme.css";
const ROOT_CLASS = "ew-discord";

let enabled = true;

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
  document.documentElement.classList.toggle(ROOT_CLASS, enabled);
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules) ? view.modules.find((x) => x.id === "discord-theme") : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

export function initDiscordTheme() {
  if (typeof document === "undefined") return;
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    apply();
  });
  apply();
}

initDiscordTheme();
