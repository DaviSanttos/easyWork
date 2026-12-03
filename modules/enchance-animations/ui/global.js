// EnchanceAnimations: ativa a camada de movimento quando a extensao esta ligada.
// A animacao e CSS escopado por `html.ew-motion`; o indicador da aba ativa precisa
// de JS para acompanhar a posicao do item selecionado no menu lateral.

const UNIT = "enchance-animations.animations";
const CSS_HREF = "/modules/enchance-animations/ui/animations.css";

let enabled = false;
let navIndicator = null;
let lastNavRect = null;
let navRaf = 0;
let navScheduled = false;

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

function setIndicatorRect(rect) {
  if (!navIndicator || !rect) return;
  navIndicator.style.width = `${rect.width}px`;
  navIndicator.style.height = `${rect.height}px`;
  navIndicator.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
}

function positionNav() {
  navScheduled = false;
  const side = document.getElementById("side");
  if (!side) return;
  const link = side.querySelector(".nav-link.on");
  if (!link) {
    if (navIndicator) navIndicator.remove();
    navIndicator = null;
    lastNavRect = null;
    return;
  }
  const sideRect = side.getBoundingClientRect();
  const linkRect = link.getBoundingClientRect();
  const rect = {
    left: linkRect.left - sideRect.left,
    top: linkRect.top - sideRect.top,
    width: linkRect.width,
    height: linkRect.height,
  };
  const fresh = !navIndicator || !navIndicator.isConnected;
  if (fresh) {
    navIndicator = document.createElement("span");
    navIndicator.className = "ew-nav-indicator";
    navIndicator.setAttribute("aria-hidden", "true");
    side.append(navIndicator);
    navIndicator.style.transition = "none";
    setIndicatorRect(lastNavRect || rect);
    navIndicator.style.opacity = "1";
    requestAnimationFrame(() => {
      if (!navIndicator) return;
      navIndicator.style.transition = "";
      setIndicatorRect(rect);
    });
  } else {
    setIndicatorRect(rect);
    navIndicator.style.opacity = "1";
  }
  lastNavRect = rect;
}

function scheduleNav() {
  if (!enabled || navScheduled) return;
  navScheduled = true;
  cancelAnimationFrame(navRaf);
  navRaf = requestAnimationFrame(positionNav);
}

function apply() {
  ensureCss();
  document.documentElement.classList.toggle("ew-motion", enabled);
  if (!enabled) {
    if (navIndicator) navIndicator.remove();
    navIndicator = null;
    lastNavRect = null;
    navScheduled = false;
    cancelAnimationFrame(navRaf);
    return;
  }
  scheduleNav();
}

export function initEnhanceAnimations() {
  if (typeof document === "undefined") return;
  const side = document.getElementById("side");
  if (side) {
    new MutationObserver(() => scheduleNav()).observe(side, { childList: true, subtree: true });
  }
  window.addEventListener("resize", () => scheduleNav());
  window.addEventListener("easywork:route", () => scheduleNav());
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    apply();
  });
  apply();
}

initEnhanceAnimations();
