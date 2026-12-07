// Helper compartilhado do modulo Temas: aplica o tema no <html>, guarda um
// hint no localStorage (para nao piscar no boot) e fala com /api/m/temas.
// O backend continua sendo a fonte de verdade.

const THEME_BASE = "/modules/temas/ui/themes/";
const LINK_ATTR = "data-ew-theme";
const HINT_KEY = "easywork.temas.hint";
const CATALOG_KEY = "easywork.temas.catalog";
const ACCENT_RE = /^#[0-9a-f]{6}$/;

// A familia Discord compartilha o CSS base; o atributo de variante escolhe a paleta.
const DISCORD_VARIANTS = {
  "discord": "default",
  "discord-dracula": "dracula",
  "discord-light": "light",
  "discord-high-contrast": "high-contrast",
};
const BUILTIN = new Set(["dark", "light"]);
const LIGHT = new Set(["light", "discord-light"]);

export function normalizeAccent(value) {
  const accent = String(value == null ? "" : value).trim().toLowerCase();
  return ACCENT_RE.test(accent) ? accent : "";
}

function accentSoft(accent) {
  const r = parseInt(accent.slice(1, 3), 16);
  const g = parseInt(accent.slice(3, 5), 16);
  const b = parseInt(accent.slice(5, 7), 16);
  return `rgba(${r}, ${g}, ${b}, 0.18)`;
}

function themeLink() {
  return document.querySelector(`link[${LINK_ATTR}]`);
}

function removeThemeLink() {
  for (const link of document.querySelectorAll(`link[${LINK_ATTR}]`)) link.remove();
}

function setThemeLink(file) {
  let link = themeLink();
  if (!link) {
    link = document.createElement("link");
    link.rel = "stylesheet";
    link.setAttribute(LINK_ATTR, "");
    document.head.append(link);
  }
  const href = `${THEME_BASE}${file}`;
  if (link.getAttribute("href") !== href) link.setAttribute("href", href);
}

function setAccent(accent) {
  const root = document.documentElement;
  if (!accent) {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--accent-soft");
    return;
  }
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--accent-soft", accentSoft(accent));
}

function modeFor(theme, catalog) {
  const entry = (catalog || []).find((item) => item && item.id === theme);
  if (entry && (entry.mode === "dark" || entry.mode === "light")) return entry.mode;
  return LIGHT.has(theme) ? "light" : "dark";
}

/** Aplica um estado { theme, accent } no documento. catalog e opcional. */
export function applyTheme(state, catalog) {
  if (typeof document === "undefined") return;
  const theme = String((state && state.theme) || "discord");
  const accent = normalizeAccent(state && state.accent);
  const root = document.documentElement;
  const variant = DISCORD_VARIANTS[theme];

  if (variant) {
    root.dataset.theme = "discord";
    root.setAttribute("data-discord", "");
    if (variant === "default") root.removeAttribute("data-discord-variant");
    else root.setAttribute("data-discord-variant", variant);
    setThemeLink(`${theme}.css`);
  } else {
    root.dataset.theme = theme;
    root.removeAttribute("data-discord");
    root.removeAttribute("data-discord-variant");
    if (BUILTIN.has(theme)) removeThemeLink();
    else setThemeLink(`${theme}.css`);
  }

  setAccent(accent);
  root.style.colorScheme = modeFor(theme, catalog);
}

/** Volta ao estado neutro do nucleo (tema escuro), sem CSS de extensao. */
export function resetTheme() {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.removeAttribute("data-theme");
  root.removeAttribute("data-discord");
  root.removeAttribute("data-discord-variant");
  root.style.removeProperty("--accent");
  root.style.removeProperty("--accent-soft");
  root.style.removeProperty("color-scheme");
  removeThemeLink();
}

export function readHint() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(HINT_KEY) || "null");
    if (!raw || typeof raw !== "object" || typeof raw.theme !== "string") return null;
    return { theme: raw.theme, accent: normalizeAccent(raw.accent) };
  } catch {
    return null;
  }
}

export function rememberHint(state) {
  try {
    window.localStorage.setItem(HINT_KEY, JSON.stringify({
      theme: String(state.theme || "discord"),
      accent: normalizeAccent(state.accent),
    }));
  } catch {
    /* storage bloqueado: segue sem hint */
  }
}

/** Guarda so o necessario para o boot (id + mode), sem dados privados. */
export function cacheCatalog(themes) {
  try {
    const slim = (themes || [])
      .filter((item) => item && typeof item.id === "string")
      .map((item) => ({ id: item.id, mode: item.mode === "light" ? "light" : "dark" }));
    window.localStorage.setItem(CATALOG_KEY, JSON.stringify(slim));
  } catch {
    /* storage bloqueado */
  }
}

export function readCatalog() {
  try {
    const raw = JSON.parse(window.localStorage.getItem(CATALOG_KEY) || "[]");
    return Array.isArray(raw) ? raw.filter((item) => item && typeof item.id === "string") : [];
  } catch {
    return [];
  }
}

async function request(method, path, body) {
  const headers = { Accept: "application/json" };
  if (method !== "GET") {
    headers["X-EasyWork"] = "1";
    headers["Content-Type"] = "application/json";
  }
  let res;
  try {
    res = await fetch(`/api/m/temas${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new Error("Servidor local fora do ar.");
  }
  let data = null;
  try { data = await res.json(); } catch { /* corpo vazio */ }
  if (!res.ok) {
    const message = data && data.error && data.error.message;
    throw new Error(message || `Erro ${res.status}`);
  }
  return data;
}

/** Le o tema salvo no backend (fonte de verdade). */
export async function loadTheme() {
  const data = await request("GET", "/theme");
  return {
    theme: String((data && data.theme) || "discord"),
    accent: normalizeAccent(data && data.accent),
  };
}

/** Salva { theme, accent } e devolve o estado salvo pelo backend. */
export async function saveTheme(state) {
  const data = await request("PUT", "/theme", {
    theme: String(state.theme || "discord"),
    accent: normalizeAccent(state.accent),
  });
  return {
    theme: String((data && data.theme) || "discord"),
    accent: normalizeAccent(data && data.accent),
    updated_at: data && data.updated_at,
  };
}

/** Catalogo completo + estado salvo (usado pela pagina /temas). */
export async function loadThemes() {
  return request("GET", "/themes");
}
