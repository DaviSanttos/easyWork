import { copyText, h } from "/web/ui.js";

const CSS_HREF = "/modules/daily/ui/main.css";
const STORAGE_PREFIX = "easywork.daily.";

function ensureCss() {
  if (document.querySelector('link[data-ew-css="daily"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "daily";
  document.head.append(link);
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function dayKey(date = new Date()) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function cleanQuery(raw) {
  return String(raw || "").replace(/^issue\s*#?\s*/i, "").replace(/^#/, "").trim();
}

export async function mount(el, ctx) {
  ensureCss();
  const today = new Date();
  const monday = today.getDay() === 1;
  const storageKey = `${STORAGE_PREFIX}${dayKey(today)}`;

  const sections = [
    { id: "yesterday", title: monday ? "O que eu fiz na sexta?" : "O que eu fiz ontem?", placeholder: "O que eu fiz..." },
    { id: "today", title: "O que vou fazer hoje?", placeholder: "O que vou fazer..." },
    { id: "blockers", title: "Algum impedimento?", placeholder: "Não" },
  ];

  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(storageKey) || "{}") || {}; } catch { saved = {}; }

  const rowsBySection = new Map();
  const save = () => {
    const data = {};
    for (const section of sections) {
      data[section.id] = (rowsBySection.get(section.id) || []).map((row) => row.input.value);
    }
    try { localStorage.setItem(storageKey, JSON.stringify(data)); } catch { /* quota/private */ }
  };

  const wrap = h("div", { class: "stack" });
  const status = h("span", { class: "muted small" });

  function hideSuggest(row) {
    row.suggest.hidden = true;
    row.suggest.replaceChildren();
    row.items = [];
    row.active = -1;
    row.seq += 1;
    if (row.timer) { clearTimeout(row.timer); row.timer = 0; }
  }

  function insertIssue(row, item) {
    const input = row.input;
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    const after = input.value.slice(pos);
    const label = `[Issue ${item.number}](${item.url})`;
    input.value = before.slice(0, at) + label + after;
    const caret = at + label.length;
    try { input.setSelectionRange(caret, caret); } catch { /* ignore */ }
    input.focus();
    hideSuggest(row);
    save();
  }

  function renderSuggest(row, items) {
    row.items = items;
    row.active = items.length ? 0 : -1;
    if (!items.length) {
      hideSuggest(row);
      return;
    }
    row.suggest.replaceChildren(...items.map((item, i) => h("button", {
      type: "button",
      class: `daily-sug${i === row.active ? " on" : ""}`,
      onmousedown: (e) => { e.preventDefault(); insertIssue(row, item); },
      onmouseenter: () => { row.active = i; renderSuggest(row, row.items); },
    },
      h("span", { class: "daily-sug-top" },
        h("code", null, `${item.repo || "?"}#${item.number}`),
        h("span", { class: `daily-sug-state ${item.state === "closed" ? "closed" : "open"}` },
          item.state === "closed" ? "Fechada" : "Aberta")),
      h("span", { class: "daily-sug-title" }, item.title || "(sem titulo)"))));
    row.suggest.hidden = false;
  }

  async function search(row, q) {
    const seq = ++row.seq;
    row.suggest.hidden = false;
    row.suggest.replaceChildren(h("div", { class: "daily-sug-loading" }, "Buscando issues..."));
    try {
      const res = await fetch(`/api/m/daily/search?q=${encodeURIComponent(q)}`, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== row.seq) return;
      renderSuggest(row, Array.isArray(data.items) ? data.items : []);
    } catch {
      if (seq !== row.seq) return;
      hideSuggest(row);
    }
  }

  function onInput(row) {
    save();
    const input = row.input;
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const at = before.lastIndexOf("@");
    if (at < 0) { hideSuggest(row); return; }
    const raw = before.slice(at + 1);
    if (raw.length > 80) { hideSuggest(row); return; }
    const q = cleanQuery(raw);
    if (q.length < 2) { hideSuggest(row); return; }
    if (row.timer) clearTimeout(row.timer);
    row.timer = setTimeout(() => { row.timer = 0; search(row, q); }, 250);
  }

  function makeRow(section, value) {
    const input = h("input", {
      type: "text",
      class: "daily-input",
      value: value || "",
      placeholder: section.placeholder,
      autocomplete: "off",
    });
    const suggest = h("div", { class: "daily-suggest", hidden: true });
    const row = { input, suggest, items: [], active: -1, seq: 0, timer: 0 };

    const remove = h("button", {
      type: "button",
      class: "linkbtn daily-remove",
      title: "Remover linha",
      onclick: () => {
        const rows = rowsBySection.get(section.id) || [];
        const i = rows.indexOf(row);
        if (i >= 0) rows.splice(i, 1);
        row.el.remove();
        save();
      },
    }, "remover");

    row.el = h("div", { class: "daily-row" },
      h("span", { class: "daily-bullet", "aria-hidden": "true" }, "•"),
      h("div", { class: "daily-input-wrap" }, input, suggest),
      remove);

    input.addEventListener("input", () => onInput(row));
    input.addEventListener("blur", () => setTimeout(() => hideSuggest(row), 120));
    input.addEventListener("keydown", (e) => {
      if (row.suggest.hidden || !row.items.length) return;
      if (e.key === "ArrowDown") {
        e.preventDefault();
        row.active = (row.active + 1) % row.items.length;
        renderSuggest(row, row.items);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        row.active = (row.active - 1 + row.items.length) % row.items.length;
        renderSuggest(row, row.items);
      } else if (e.key === "Enter") {
        e.preventDefault();
        const item = row.items[row.active];
        if (item) insertIssue(row, item);
      } else if (e.key === "Escape") {
        e.preventDefault();
        hideSuggest(row);
      }
    });
    return row;
  }

  for (const section of sections) {
    const initial = Array.isArray(saved[section.id])
      ? saved[section.id]
      : (section.id === "blockers" ? ["Não"] : [""]);
    const rows = [];
    rowsBySection.set(section.id, rows);
    const rowsBox = h("div", { class: "daily-rows" });
    const addRow = (value = "") => {
      const row = makeRow(section, value);
      rows.push(row);
      rowsBox.append(row.el);
      return row;
    };
    initial.forEach((value) => addRow(typeof value === "string" ? value : ""));

    wrap.append(h("section", { class: "card stack daily-section" },
      h("div", { class: "row" }, h("h2", null, section.title), h("span", { class: "spacer" }),
        h("button", { type: "button", class: "linkbtn", onclick: () => { const row = addRow(""); row.input.focus(); save(); } }, "+ Adicionar linha")),
      rowsBox));
  }

  async function copyDaily() {
    const lines = [];
    for (const section of sections) {
      const rows = (rowsBySection.get(section.id) || [])
        .map((row) => row.input.value.trim())
        .filter(Boolean);
      if (section.id === "blockers" && !rows.length) rows.push("Não");
      lines.push(`* ${section.title}`);
      for (const value of rows) lines.push(`  * ${value}`);
      lines.push("");
    }
    const text = lines.join("\n").trimEnd();
    const ok = await copyText(text);
    status.textContent = ok ? "Daily copiada!" : "Nao consegui copiar. Selecione e copie manualmente.";
  }

  const dateLabel = today.toLocaleDateString("pt-BR", { weekday: "long", day: "2-digit", month: "long" });
  el.replaceChildren(
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Dia a dia"),
      h("div", { class: "row" },
        h("h1", null, "Daily"),
        h("span", { class: "muted small" }, dateLabel),
        h("span", { class: "spacer" }),
        h("button", { class: "primary", onclick: copyDaily }, "Copiar daily"))),
    monday ? h("div", { class: "notice" }, "Segunda-feira: a secao de ontem vira “O que eu fiz na sexta?”.") : null,
    wrap,
    h("div", { class: "row daily-foot" }, status, h("span", { class: "spacer" }),
      h("button", {
        class: "danger",
        onclick: () => {
          localStorage.removeItem(storageKey);
          status.textContent = "";
          mount(el, ctx);
        },
      }, "Limpar daily")),
  );
}
