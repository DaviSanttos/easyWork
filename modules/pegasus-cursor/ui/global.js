// Pegasus Cursor: cursor global do site, controlado pela extensao pegasus-cursor.
//
// A arte fica em /modules/pegasus-cursor/ui/pegasus-cursor.png (64x64, transparente).
// Desenhamos num canvas 32x32 (50% do tamanho original) e aplicamos a cor com
// globalCompositeOperation = "source-in".
// Configuracao: /api/modules/pegasus-cursor/config (on, color, rainbow).

const MODULE_ID = "pegasus-cursor";
const UNIT = "pegasus-cursor.cursor";
const ART_URL = "/modules/pegasus-cursor/ui/pegasus-cursor.png";
const CSS_HREF = "/modules/pegasus-cursor/ui/cursor.css";
const CONFIG_URL = `/api/modules/${MODULE_ID}/config`;
const SIZE = 32;
const HOTSPOT = "3 3";
const STEP_MS = 150;
const DEG_PER_SEC = 30;
const DEFAULTS = { on: true, color: "#e6edf3", rainbow: true };

let enabled = true;
let config = null;
let img = null;
let artReady = false;
let canvas = null;
let ctx = null;
let raf = 0;
let lastTick = 0;
let hue = 0;
let currentColor = DEFAULTS.color;
let lastValue = "";

const root = () => document.documentElement;
const reducedMotion = () => !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);

function ensureCss() {
  if (document.querySelector('link[data-ew-css="pegasus-cursor"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "pegasus-cursor";
  document.head.append(link);
}

function normalizeHex(value) {
  if (typeof value !== "string") return null;
  let v = value.trim().toLowerCase();
  if (!v.startsWith("#")) v = `#${v}`;
  if (!/^#[0-9a-f]{3}$/.test(v) && !/^#[0-9a-f]{6}$/.test(v)) return null;
  if (v.length === 4) v = `#${v[1]}${v[1]}${v[2]}${v[2]}${v[3]}${v[3]}`;
  return v;
}

function hslToHex(h, sPercent = 90, lPercent = 62) {
  const s = sPercent / 100;
  const l = lPercent / 100;
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0, g = 0, b = 0;
  if (hp < 1) [r, g, b] = [c, x, 0];
  else if (hp < 2) [r, g, b] = [x, c, 0];
  else if (hp < 3) [r, g, b] = [0, c, x];
  else if (hp < 4) [r, g, b] = [0, x, c];
  else if (hp < 5) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const m = l - c / 2;
  const hex = (v) => Math.round((v + m) * 255).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function setupArt() {
  if (canvas) return;
  canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  ctx = canvas.getContext ? canvas.getContext("2d") : null;
  if (!ctx) return;
  img = new Image();
  img.onload = () => { artReady = true; apply(); };
  img.onerror = () => { artReady = false; };
  img.src = ART_URL;
}

/** PNG colorida e espelhada; fallback: sem cursor enquanto a arte nao carrega. */
function renderArt(color) {
  if (!artReady || !ctx || !img) return null;
  try {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.clearRect(0, 0, SIZE, SIZE);
    ctx.drawImage(img, 0, 0, SIZE, SIZE);
    ctx.globalCompositeOperation = "source-in";
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, SIZE, SIZE);
    ctx.globalCompositeOperation = "source-over";
    return canvas.toDataURL("image/png");
  } catch {
    return null;
  }
}

function setCursor(color) {
  const png = renderArt(color);
  if (!png) return;
  const value = `url("${png}") ${HOTSPOT}`;
  if (value === lastValue) return;
  lastValue = value;
  currentColor = color;
  root().style.setProperty("--ew-cursor", value);
}

function stop() {
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  lastTick = 0;
}

function animate(ts) {
  raf = 0;
  if (!enabled || !config || !config.rainbow || reducedMotion()) return;
  if (document.visibilityState !== "visible") return;
  if (!lastTick) lastTick = ts;
  const dt = ts - lastTick;
  if (dt >= STEP_MS) {
    hue = (hue + (dt / 1000) * DEG_PER_SEC) % 360;
    lastTick = ts;
    setCursor(hslToHex(hue));
  }
  raf = requestAnimationFrame(animate);
}

function start() {
  if (raf) return;
  if (!enabled || !config || !config.rainbow || reducedMotion()) return;
  if (document.visibilityState !== "visible") return;
  lastTick = 0;
  raf = requestAnimationFrame(animate);
}

function deactivate() {
  stop();
  root().classList.add("ew-cursor-off");
  root().style.setProperty("--ew-cursor", "auto");
  lastValue = "auto";
}

function apply() {
  ensureCss();
  if (!enabled || !config || !config.on) {
    deactivate();
    return;
  }
  root().classList.remove("ew-cursor-off");
  if (config.rainbow && !reducedMotion()) {
    setCursor(hslToHex(hue));
    start();
  } else {
    stop();
    setCursor(normalizeHex(config.color) || DEFAULTS.color);
  }
}

async function loadConfig() {
  try {
    const res = await fetch(CONFIG_URL, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    config = {
      on: data.on !== false,
      color: normalizeHex(data.color) || DEFAULTS.color,
      rainbow: data.rainbow !== false,
    };
    apply();
  } catch {
    config = null;
    deactivate();
  }
}

function moduleIsOn(v) {
  const m = v && Array.isArray(v.modules) ? v.modules.find((x) => x.id === MODULE_ID) : null;
  return !!(m && m.enabled && m.submodules.some((s) => s.unit === UNIT && s.enabled));
}

function init() {
  if (typeof document === "undefined") return;
  ensureCss();
  setupArt();
  window.addEventListener("easywork:modules", (event) => {
    enabled = moduleIsOn(event.detail);
    if (enabled && !config) loadConfig();
    else apply();
  });
  window.addEventListener("easywork:module-config", (event) => {
    const detail = event.detail || {};
    if (detail.id !== MODULE_ID) return;
    config = {
      on: detail.config.on !== false,
      color: normalizeHex(detail.config.color) || DEFAULTS.color,
      rainbow: detail.config.rainbow !== false,
    };
    apply();
  });
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") apply();
    else stop();
  });
  const mq = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  if (mq) {
    if (mq.addEventListener) mq.addEventListener("change", apply);
    else if (mq.addListener) mq.addListener(apply);
  }
  loadConfig();
}

export { apply, loadConfig, MODULE_ID, UNIT };
init();
