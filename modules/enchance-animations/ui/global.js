// EnchanceAnimations: ativa a camada de movimento quando a extensao esta ligada.
// A animacao em si e CSS escopado por `html.ew-motion`, para nao afetar temas/outros modulos.

const UNIT = "enchance-animations.animations";
const CSS_HREF = "/modules/enchance-animations/ui/animations.css";

let enabled = false;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="enchance-animations"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "enchance-animations";
  document.head.append(link);
}

function moduleIsOn(view) {
  const m = view && Array.isArray(view.modules) ? view.modules.find((x) => x.id === "enchance-animations") : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

function apply() {
  ensureCss();
  document.documentElement.classList.toggle("ew-motion", enabled);
}

export function initEnhanceAnimations() {
  if (typeof document === "undefined") return;
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    apply();
  });
  apply();
}

initEnhanceAnimations();
