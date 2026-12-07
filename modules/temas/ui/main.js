// Pagina Temas: escolhe o tema, personaliza o acento e salva no backend.
// O preview aplica na hora; o PUT e debounced para nao salvar a cada tecla.

import { fill, h } from "/web/ui.js";
import {
  applyTheme, cacheCatalog, loadThemes, normalizeAccent, rememberHint, saveTheme,
} from "./theme.js";

const CSS_HREF = "/modules/temas/ui/main.css";
const SAVE_DELAY = 350;
const DEFAULT_STATE = { theme: "discord", accent: "" };
const HEX_RE = /^#[0-9a-f]{6}$/;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="temas-main"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "temas-main";
  document.head.append(link);
}

function clock() {
  return new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function rgb(hex) {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function channel(value) {
  const v = value / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  const [r, g, b] = rgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

function contrastRatio(a, b) {
  const l1 = luminance(a);
  const l2 = luminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function bestTextOn(accent) {
  const light = contrastRatio(accent, "#ffffff");
  const dark = contrastRatio(accent, "#000000");
  return light >= dark ? "#ffffff" : "#000000";
}

function accentOf(theme) {
  const accent = String((theme && theme.colors && theme.colors[3]) || "").toLowerCase();
  return HEX_RE.test(accent) ? accent : "#7c93ff";
}

function swatch(color) {
  const el = h("span", { class: "tm-swatch", "aria-hidden": "true" });
  el.style.setProperty("background-color", color);
  return el;
}

function themePreview(theme) {
  const [bg, panel, text, accent] = theme.colors;
  const preview = h("div", { class: "tm-preview", "aria-hidden": "true" },
    h("div", { class: "tm-swatches" }, theme.colors.map(swatch)),
    h("div", { class: "tm-sample" },
      h("span", { class: "tm-sample-dot" }),
      h("span", { class: "tm-sample-line" }),
      h("span", { class: "tm-sample-pill" })));
  preview.style.setProperty("--tm-bg", bg);
  preview.style.setProperty("--tm-panel", panel);
  preview.style.setProperty("--tm-text", text);
  preview.style.setProperty("--tm-accent", accent);
  return preview;
}

export async function mount(el, ctx) {
  ensureCss();

  let data;
  try {
    data = await loadThemes();
  } catch (err) {
    el.replaceChildren(ctx.errorView(err));
    return;
  }

  const themes = Array.isArray(data.themes) ? data.themes : [];
  const byId = new Map(themes.map((theme) => [theme.id, theme]));
  let state = {
    theme: byId.has(data.selected && data.selected.theme)
      ? data.selected.theme
      : (themes[0] ? themes[0].id : DEFAULT_STATE.theme),
    accent: normalizeAccent(data.selected && data.selected.accent),
  };
  cacheCatalog(themes);

  const status = h("span", {
    class: "tm-status small", role: "status", "aria-live": "polite",
  });
  const retry = h("button", { type: "button", class: "tm-retry", hidden: true }, "Tentar de novo");
  const cards = new Map();
  let saveTimer = 0;
  let saveSeq = 0;

  const currentTheme = () => byId.get(state.theme) || themes[0] || {
    id: "discord", colors: ["#313338", "#2b2d31", "#f2f3f5", "#5865f2"],
  };

  function setStatus(text, tone, retryable = tone === "bad") {
    status.textContent = text;
    if (tone) status.dataset.tone = tone;
    else delete status.dataset.tone;
    retry.hidden = !retryable;
  }

  function applyNow() {
    applyTheme(state, themes);
    rememberHint(state);
  }

  async function flush() {
    clearTimeout(saveTimer);
    saveTimer = 0;
    const token = ++saveSeq;
    const sent = { theme: state.theme, accent: state.accent };
    setStatus("Salvando…", "");
    try {
      const saved = await saveTheme(sent);
      if (token !== saveSeq) return;
      // O usuario pode ter mudado de tema enquanto o PUT anterior voava.
      if (sent.theme !== state.theme || sent.accent !== state.accent) return;
      state = { theme: saved.theme, accent: normalizeAccent(saved.accent) };
      rememberHint(state);
      syncSelection();
      syncAccent();
      setStatus(`Salvo ${clock()}`, "ok");
    } catch {
      if (token !== saveSeq) return;
      if (sent.theme !== state.theme || sent.accent !== state.accent) return;
      setStatus("Erro — tentar de novo", "bad");
    }
  }

  function scheduleSave(delay = SAVE_DELAY) {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(flush, delay);
  }

  function choose(themeId) {
    if (!byId.has(themeId) || state.theme === themeId) return;
    state.theme = themeId;
    syncSelection();
    syncAccent();
    applyNow();
    scheduleSave();
  }

  function setAccent(value) {
    state.accent = normalizeAccent(value);
    syncAccent();
    applyNow();
    scheduleSave();
  }

  function syncSelection() {
    for (const [id, entry] of cards) {
      const active = id === state.theme;
      entry.card.classList.toggle("on", active);
      entry.card.setAttribute("aria-checked", active ? "true" : "false");
      entry.badge.hidden = !active;
    }
  }

  const colorInput = h("input", {
    type: "color", class: "tm-color", "aria-label": "Cor de acento",
  });
  const hexInput = h("input", {
    type: "text", class: "tm-hex", maxlength: 7, spellcheck: "false",
    autocomplete: "off", placeholder: "#rrggbb", "aria-label": "Cor de acento em hexadecimal",
  });
  const restoreColor = h("button", {
    type: "button",
    onclick: () => setAccent(""),
  }, "Restaurar cor do tema");
  const contrastSample = h("span", { class: "tm-contrast-sample" }, "Aa");
  const contrastLabel = h("span", { class: "tm-contrast small" });

  function syncAccent() {
    const theme = currentTheme();
    const fallback = accentOf(theme);
    const accent = state.accent || fallback;
    colorInput.value = accent;
    hexInput.value = state.accent;
    hexInput.placeholder = `${fallback} (padrao do tema)`;
    restoreColor.disabled = !state.accent;
    contrastSample.style.setProperty("background-color", accent);
    contrastSample.style.setProperty("color", bestTextOn(accent));
    const ratio = contrastRatio(accent, bestTextOn(accent));
    contrastLabel.textContent = `Texto sobre o acento: ${ratio.toFixed(1)}:1`;
    contrastLabel.dataset.tone = ratio >= 4.5 ? "ok" : ratio >= 3 ? "warn" : "bad";
  }

  colorInput.addEventListener("input", () => setAccent(colorInput.value));

  function applyHex() {
    const value = hexInput.value.trim().toLowerCase();
    if (!value) {
      setAccent("");
      return;
    }
    if (!HEX_RE.test(value)) {
      setStatus("Cor invalida. Use #rrggbb.", "bad", false);
      return;
    }
    setAccent(value);
  }

  hexInput.addEventListener("change", applyHex);
  hexInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      applyHex();
    }
  });

  const grid = h("div", {
    class: "tm-grid", role: "radiogroup", "aria-label": "Temas disponiveis",
  });
  for (const theme of themes) {
    const badge = h("span", { class: "pill accent tm-badge" }, "Ativo");
    const card = h("button", {
      type: "button", class: "tm-card", role: "radio",
      "aria-checked": "false", onclick: () => choose(theme.id),
    },
      themePreview(theme),
      h("span", { class: "tm-card-head" },
        h("strong", null, theme.label),
        theme.builtin ? h("span", { class: "pill" }, "nucleo") : null,
        badge),
      h("span", { class: "tm-card-desc muted small" }, theme.description));
    cards.set(theme.id, { card, badge });
    grid.append(card);
  }

  const restoreDefault = h("button", {
    type: "button",
    onclick: () => {
      state = { ...DEFAULT_STATE };
      syncSelection();
      syncAccent();
      applyNow();
      scheduleSave(0);
    },
  }, "Restaurar padrão (Discord)");

  retry.addEventListener("click", () => flush());

  fill(el,
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Aparencia"),
      h("h1", null, "Temas"),
      h("div", { class: "muted" }, "Escolha o tema do aplicativo e personalize a cor de acento. A escolha fica salva nesta maquina.")),
    h("section", { class: "card stack" },
      h("div", { class: "row" },
        h("h2", null, "Tema"),
        h("span", { class: "spacer" }),
        status,
        retry,
        restoreDefault),
      grid),
    h("section", { class: "card stack" },
      h("div", { class: "row" },
        h("h2", null, "Cor de acento"),
        h("span", { class: "muted small" }, "Opcional: sobrescreve a cor do tema escolhido.")),
      h("div", { class: "tm-accent-row" },
        colorInput,
        h("label", { class: "tm-hex-field" },
          h("span", { class: "muted small" }, "Hexadecimal"),
          hexInput),
        restoreColor,
        h("span", { class: "spacer" }),
        contrastSample,
        contrastLabel)));

  syncSelection();
  syncAccent();
  applyNow();
}
