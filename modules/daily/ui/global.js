// Daily no canvas: um editor compacto do dia de hoje.
//
// A extensao registra o bloco "daily" em window.__easyworkCanvasExt. O canvas
// desenha o cabecalho e a borda; daqui sai apenas o corpo. Cada secao e um
// textarea (uma linha da daily por linha de texto) e o autosave grava em
// /api/m/daily/day com debounce, sem autocomplete de @.

import { h, api as request } from "/web/ui.js";

const API = "/api/m/daily/day";
const CSS_HREF = "/modules/daily/ui/global.css";
const AUTOSAVE_MS = 600;
const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];

function ensureCss() {
  if (document.querySelector('link[data-ew-css="daily-widget"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "daily-widget";
  document.head.append(link);
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function shortDay(date) {
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}`;
}

function sectionDefsFor(date) {
  const monday = date.getDay() === 1;
  return [
    {
      id: "yesterday",
      title: monday ? "Sexta" : "Ontem",
      placeholder: monday ? "O que eu fiz na sexta…" : "O que eu fiz ontem…",
    },
    { id: "today", title: "Hoje", placeholder: "O que vou fazer hoje…" },
    { id: "blockers", title: "Impedimentos", placeholder: "Não" },
  ];
}

function normalizeSections(raw) {
  const out = {};
  for (const id of ["yesterday", "today", "blockers"]) {
    const items = raw && Array.isArray(raw[id]) ? raw[id] : [];
    out[id] = items.filter((item) => typeof item === "string");
  }
  return out;
}

function errorText(err) {
  return err && typeof err.message === "string" && err.message
    ? err.message
    : "Tente de novo em instantes.";
}

function clockHM(date) {
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
}

function build(element, api) {
  ensureCss();
  const today = new Date();
  const dateKey = dayKey(today);
  const sectionDefs = sectionDefsFor(today);

  let alive = true;
  let loadSeq = 0;
  let saveTimer = 0;
  let dirty = null;
  let saveChain = Promise.resolve();
  let areas = null;

  // --- cabecalho ------------------------------------------------------------

  const dateNode = h("span", {
    class: "dw-date",
    title: today.toLocaleDateString("pt-BR", {
      weekday: "long", day: "2-digit", month: "long", year: "numeric",
    }),
  }, `Hoje · ${WEEKDAYS[today.getDay()]}, ${shortDay(today)}`);

  const statusBtn = h("button", {
    type: "button",
    class: "dw-status",
    "aria-live": "polite",
    title: "",
  });

  const openLink = h("a", {
    class: "dw-open",
    href: "/daily",
    "data-link": "",
    title: "Abrir a daily completa",
  }, "Abrir Daily");

  const head = h("div", { class: "dw-head" }, dateNode, statusBtn, openLink);
  const body = h("div", { class: "dw-body" });
  const root = h("div", { class: "dw-root" }, head, body);

  // --- status ---------------------------------------------------------------

  function setStatus(kind, text, title = "") {
    statusBtn.className = `dw-status is-${kind}`;
    statusBtn.textContent = text;
    statusBtn.title = title;
    statusBtn.disabled = kind !== "error";
  }

  statusBtn.addEventListener("click", () => {
    if (!alive || statusBtn.disabled) return;
    if (dirty) flushSave();
  });

  // --- editor ---------------------------------------------------------------

  function readSections() {
    const out = {};
    for (const def of sectionDefs) {
      const value = areas && areas[def.id] ? areas[def.id].value : "";
      out[def.id] = value.split("\n").map((line) => line.trim()).filter(Boolean);
    }
    if (!out.blockers.length) out.blockers = ["Não"];
    return out;
  }

  function onInput() {
    if (!alive) return;
    scheduleSave();
  }

  function renderEditor(sections) {
    const nextAreas = {};
    const editor = h("div", { class: "dw-editor" });
    for (const def of sectionDefs) {
      const textarea = h("textarea", {
        class: "dw-input",
        "aria-label": def.title,
        placeholder: def.placeholder,
        autocomplete: "off",
        spellcheck: "false",
        value: (sections[def.id] || []).join("\n"),
        oninput: onInput,
      });
      nextAreas[def.id] = textarea;
      editor.append(h("label", { class: "dw-section" },
        h("span", { class: "dw-label" }, def.title),
        textarea));
    }
    areas = nextAreas;
    body.replaceChildren(editor);
  }

  function renderLoading() {
    areas = null;
    const skeleton = h("div", { class: "dw-skel", "aria-hidden": "true" },
      ...sectionDefs.map(() => h("div", { class: "dw-skel-section" },
        h("span", { class: "dw-skel-label" }),
        h("span", { class: "dw-skel-box" }))));
    body.replaceChildren(h("div", { class: "dw-loading", role: "status" },
      h("span", { class: "dw-sr" }, "Carregando daily…"),
      skeleton));
  }

  function renderError(err) {
    areas = null;
    body.replaceChildren(h("div", { class: "dw-state", role: "alert" },
      h("p", { class: "dw-state-title" }, "Não foi possível carregar a daily."),
      h("p", { class: "dw-state-detail" }, errorText(err)),
      h("button", {
        type: "button",
        class: "dw-retry",
        onclick: () => load(),
      }, "Tentar de novo")));
  }

  // --- carregar -------------------------------------------------------------

  async function load() {
    const seq = ++loadSeq;
    setStatus("loading", "carregando…", "Carregando a daily de hoje…");
    renderLoading();
    try {
      const data = await request(`${API}?date=${encodeURIComponent(dateKey)}`);
      if (!alive || seq !== loadSeq) return;
      renderEditor(normalizeSections(data && data.sections));
      setStatus("idle", "");
    } catch (err) {
      if (!alive || seq !== loadSeq) return;
      renderError(err);
      setStatus("idle", "");
    }
  }

  // --- salvar ---------------------------------------------------------------

  function scheduleSave() {
    if (!alive || !areas) return;
    dirty = { date: dateKey, sections: readSections() };
    setStatus("saving", "salvando…", "Salvando no servidor local…");
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = 0;
      flushSave();
    }, AUTOSAVE_MS);
  }

  function flushSave() {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    if (!dirty) return saveChain;
    const job = dirty;
    dirty = null;
    saveChain = saveChain.then(() => doSave(job)).catch(() => false);
    return saveChain;
  }

  async function doSave(job) {
    if (!alive) return;
    setStatus("saving", "salvando…", "Salvando no servidor local…");
    try {
      await request(API, {
        method: "PUT",
        body: { date: job.date, sections: job.sections },
      });
      if (!alive) return;
      if (!dirty) setStatus("saved", "salvo", `Salvo às ${clockHM(new Date())}`);
    } catch (err) {
      if (!alive) return;
      if (!dirty) dirty = job;
      setStatus("error", "erro · tentar de novo", errorText(err));
    }
  }

  // --- eventos do bloco -----------------------------------------------------

  // O corpo nao arrasta o canvas nem dispara os atalhos do palco; inputs,
  // botoes e o link continuam funcionando normalmente.
  root.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
  });
  root.addEventListener("keydown", (e) => e.stopPropagation());
  root.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  api.onCleanup(() => {
    if (saveTimer) {
      clearTimeout(saveTimer);
      saveTimer = 0;
    }
    // Ainda em voo ou pendente: encadeia a ultima versao para nao perde-la ao
    // reconstruir o bloco ou sair da rota.
    const job = dirty;
    dirty = null;
    if (job) {
      saveChain = saveChain
        .then(() => request(API, {
          method: "PUT",
          body: { date: job.date, sections: job.sections },
        }))
        .catch(() => false);
    }
    alive = false;
    areas = null;
  });

  load();
  return root;
}

function normalize() {
  return {};
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["daily"] = {
  label: "Daily",
  color: "#f2c94c",
  icon: "note",
  w: 460,
  h: 380,
  defaults: () => ({}),
  normalize,
  build,
  inspector: () => null,
  onRemove: () => {},
};
