import { api, copyText, fill, h, modal } from "/web/ui.js";

const CSS_HREF = "/modules/daily/ui/main.css";
const STORAGE_PREFIX = "easywork.daily.";
const AUTOSAVE_MS = 600;
const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"];
const MONTHS = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

const SECTION_META = [
  {
    id: "yesterday",
    title: (monday) => (monday ? "O que eu fiz na sexta?" : "O que eu fiz ontem?"),
    placeholder: "O que eu fiz...",
  },
  { id: "today", title: () => "O que vou fazer hoje?", placeholder: "O que vou fazer..." },
  { id: "blockers", title: () => "Algum impedimento?", placeholder: "Não" },
];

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

function parseDayKey(key) {
  const [year, month, day] = String(key).split("-").map(Number);
  return new Date(year, month - 1, day);
}

function shiftDayKey(key, delta) {
  const date = parseDayKey(key);
  date.setDate(date.getDate() + delta);
  return dayKey(date);
}

function shortDay(key) {
  const date = parseDayKey(key);
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
}

function cleanQuery(raw) {
  return String(raw || "").replace(/^issue\s*#?\s*/i, "").replace(/^#/, "").trim();
}

function escapeLinkText(text) {
  let depth = 0;
  let balanced = true;
  for (const ch of text) {
    if (ch === "[") depth += 1;
    else if (ch === "]") {
      if (depth === 0) { balanced = false; break; }
      depth -= 1;
    }
  }
  if (depth !== 0) balanced = false;
  return balanced ? text : text.replace(/([\[\]])/g, "\\$1");
}

export async function mount(el, ctx) {
  ensureCss();
  const todayKey = dayKey(new Date());
  let currentDate = todayKey;
  let days = [];
  let saveTimer = 0;
  let dirty = null;
  let saveChain = Promise.resolve();
  let switching = false;

  const rowsBySection = new Map();
  const wrap = h("div", { class: "stack" });
  const status = h("span", { class: "muted small", role: "status" });
  const mondayNotice = h("div", { class: "notice" },
    "Segunda-feira: a secao de ontem vira “O que eu fiz na sexta?”.");
  const prevNotice = h("div", { class: "notice daily-copy-prev", hidden: true });
  const dateLabel = h("span", { class: "daily-date-label" });
  const prevBtn = h("button", {
    type: "button",
    class: "daily-nav-btn",
    title: "Dia anterior",
    "aria-label": "Dia anterior",
    onclick: () => shiftDate(-1),
  }, "‹");
  const nextBtn = h("button", {
    type: "button",
    class: "daily-nav-btn",
    title: "Próximo dia",
    "aria-label": "Próximo dia",
    onclick: () => shiftDate(1),
  }, "›");
  const todayBtn = h("button", {
    type: "button",
    class: "linkbtn daily-today-btn",
    onclick: () => goToDate(todayKey),
  }, "Hoje");
  const history = h("select", {
    class: "daily-history",
    "aria-label": "Histórico de dailies",
    onchange: async (e) => {
      const value = e.target.value;
      if (!value) return;
      await goToDate(value);
      e.target.value = "";
    },
  });

  function sectionDefs() {
    const monday = parseDayKey(currentDate).getDay() === 1;
    return SECTION_META.map((meta) => ({
      id: meta.id,
      title: meta.title(monday),
      placeholder: meta.placeholder,
    }));
  }

  function defaultSections() {
    return { yesterday: [""], today: [""], blockers: ["Não"] };
  }

  function normalizeSections(raw) {
    const out = {};
    for (const meta of SECTION_META) {
      const items = raw && Array.isArray(raw[meta.id]) ? raw[meta.id] : [];
      out[meta.id] = items.map((value) => (typeof value === "string" ? value : ""));
    }
    return out;
  }

  function hasContent(data) {
    for (const meta of SECTION_META) {
      const items = Array.isArray(data && data[meta.id]) ? data[meta.id] : [];
      for (const value of items) {
        const text = String(value || "").trim();
        if (!text) continue;
        if (meta.id === "blockers" && text.toLowerCase() === "não") continue;
        return true;
      }
    }
    return false;
  }

  function readLocal(day) {
    try {
      const raw = JSON.parse(localStorage.getItem(`${STORAGE_PREFIX}${day}`) || "null");
      return raw && typeof raw === "object" ? raw : null;
    } catch {
      return null;
    }
  }

  function writeLocal(day, data) {
    try { localStorage.setItem(`${STORAGE_PREFIX}${day}`, JSON.stringify(data)); } catch { /* quota/private */ }
  }

  function currentData() {
    const data = {};
    for (const meta of SECTION_META) {
      data[meta.id] = (rowsBySection.get(meta.id) || []).map((row) => row.input.value);
    }
    return data;
  }

  function hideSuggest(row) {
    row.suggest.hidden = true;
    row.suggest.classList.remove("up");
    row.suggest.replaceChildren();
    row.items = [];
    row.active = -1;
    row.seq += 1;
    if (row.timer) { clearTimeout(row.timer); row.timer = 0; }
  }

  // Mostra um painel so com texto (hint/loading/vazio), sem deixar o DOM vazio.
  function showSuggestText(row, text, className) {
    row.items = [];
    row.active = -1;
    row.suggest.hidden = false;
    fill(row.suggest, h("div", { class: className, role: "status" }, text));
    placeSuggest(row);
  }

  // Abre para cima quando nao ha espaco suficiente embaixo (nao corta o painel).
  function placeSuggest(row) {
    row.suggest.classList.remove("up");
    const rect = row.input.getBoundingClientRect();
    const need = Math.min(260, row.suggest.scrollHeight || 260);
    const below = window.innerHeight - rect.bottom - 8;
    const above = rect.top - 8;
    if (need + 4 > below && above > below) row.suggest.classList.add("up");
  }

  // "@" so vale como mention no inicio do campo ou depois de espaco/abertura.
  function mentionBeforeCaret(input) {
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const at = before.lastIndexOf("@");
    if (at < 0) return null;
    if (at > 0 && !/[\s([{>]/.test(before[at - 1])) return null;
    return { pos, at, raw: before.slice(at + 1) };
  }

  function insertIssue(row, item) {
    const input = row.input;
    const pos = input.selectionStart ?? input.value.length;
    const before = input.value.slice(0, pos);
    const at = before.lastIndexOf("@");
    if (at < 0) return;
    const after = input.value.slice(pos);
    const title = String(item.title || "").replace(/\s+/g, " ").trim() || `Issue ${item.number}`;
    const text = escapeLinkText(title);
    const url = String(item.url || "").replace(/\)/g, "%29").replace(/\s/g, "%20");
    const label = `[${text}](${url})`;
    input.value = before.slice(0, at) + label + after;
    const caret = at + label.length;
    try { input.setSelectionRange(caret, caret); } catch { /* ignore */ }
    input.focus();
    hideSuggest(row);
    scheduleSave();
  }

  function scrollActive(row) {
    const active = row.suggest.querySelector(".daily-sug.on");
    if (!active) return;
    const top = active.offsetTop;
    const bottom = top + active.offsetHeight;
    if (top < row.suggest.scrollTop) row.suggest.scrollTop = top;
    else if (bottom > row.suggest.scrollTop + row.suggest.clientHeight) {
      row.suggest.scrollTop = bottom - row.suggest.clientHeight;
    }
  }

  // Troca o item ativo sem recriar os botoes (evita perder o click no meio).
  function setActive(row, i) {
    row.active = i;
    const buttons = row.suggest.querySelectorAll(".daily-sug");
    buttons.forEach((button, idx) => button.classList.toggle("on", idx === i));
    scrollActive(row);
  }

  function renderSuggest(row, items) {
    row.items = items;
    row.active = items.length ? 0 : -1;
    if (!items.length) {
      showSuggestText(row, "Nenhuma issue encontrada. Tente outro termo.", "daily-sug-empty");
      return;
    }
    const scroll = row.suggest.scrollTop;
    row.suggest.hidden = false;
    fill(row.suggest, ...items.map((item, i) => h("button", {
      type: "button",
      class: `daily-sug${i === row.active ? " on" : ""}`,
      onmousedown: (e) => { e.preventDefault(); insertIssue(row, item); },
      onmouseenter: () => { if (row.active !== i) setActive(row, i); },
    },
      h("span", { class: "daily-sug-top" },
        h("code", null, `${item.repo || "?"}#${item.number}`),
        h("span", { class: `daily-sug-state ${item.state === "closed" ? "closed" : "open"}` },
          item.state === "closed" ? "Fechada" : "Aberta")),
      h("span", { class: "daily-sug-title" }, item.title || "(sem titulo)"))));
    row.suggest.scrollTop = scroll;
    scrollActive(row);
    placeSuggest(row);
  }

  async function search(row, q) {
    const seq = ++row.seq;
    row.suggest.hidden = false;
    fill(row.suggest, h("div", { class: "daily-sug-loading" }, "Buscando issues..."));
    placeSuggest(row);
    try {
      const res = await fetch(`/api/m/daily/search?q=${encodeURIComponent(q)}`, { headers: { Accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (seq !== row.seq) return;
      renderSuggest(row, Array.isArray(data.items) ? data.items : []);
    } catch {
      if (seq !== row.seq) return;
      showSuggestText(row, "Nao consegui buscar issues agora. Tente de novo.", "daily-sug-empty");
    }
  }

  function onInput(row) {
    scheduleSave();
    const input = row.input;
    const mention = mentionBeforeCaret(input);
    if (!mention) { hideSuggest(row); return; }
    if (mention.raw.length > 80) { hideSuggest(row); return; }
    const q = cleanQuery(mention.raw);
    if (q.length < 2) {
      if (row.timer) { clearTimeout(row.timer); row.timer = 0; }
      row.seq += 1; // descarta busca em voo que ficou pra tras
      showSuggestText(
        row,
        q.length
          ? "Continue digitando... (minimo 2 caracteres)"
          : "Digite o nome ou numero da issue...",
        "daily-sug-hint",
      );
      return;
    }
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
        scheduleSave();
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
        setActive(row, (row.active + 1) % row.items.length);
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setActive(row, (row.active - 1 + row.items.length) % row.items.length);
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

  function renderDay(raw) {
    const data = normalizeSections(raw);
    rowsBySection.clear();
    fill(wrap);
    for (const section of sectionDefs()) {
      const values = data[section.id].length ? data[section.id] : [""];
      const rows = [];
      rowsBySection.set(section.id, rows);
      const rowsBox = h("div", { class: "daily-rows" });
      const addRow = (value = "") => {
        const row = makeRow(section, value);
        rows.push(row);
        rowsBox.append(row.el);
        return row;
      };
      values.forEach((value) => addRow(value));

      wrap.append(h("section", { class: "card stack daily-section" },
        h("div", { class: "row" }, h("h2", null, section.title), h("span", { class: "spacer" }),
          h("button", {
            type: "button",
            class: "linkbtn",
            onclick: () => { const row = addRow(""); row.input.focus(); scheduleSave(); },
          }, "+ Adicionar linha")),
        rowsBox));
    }
    updateMondayNotice();
    updatePrevNotice();
  }

  function updateMondayNotice() {
    mondayNotice.hidden = parseDayKey(currentDate).getDay() !== 1;
  }

  function updateHeader() {
    const date = parseDayKey(currentDate);
    const isToday = currentDate === todayKey;
    let label = `${WEEKDAYS[date.getDay()]}, ${pad(date.getDate())} de ${MONTHS[date.getMonth()]}`;
    if (date.getFullYear() !== new Date().getFullYear()) label += ` de ${date.getFullYear()}`;
    dateLabel.textContent = isToday ? `Hoje · ${label}` : label;
    todayBtn.hidden = isToday;
    nextBtn.disabled = currentDate >= todayKey;
  }

  function previousSavedDay() {
    return days
      .filter((item) => item && item.date < currentDate)
      .sort((a, b) => String(b.date).localeCompare(String(a.date)))[0] || null;
  }

  function updatePrevNotice() {
    const prev = previousSavedDay();
    if (!prev || hasContent(currentData())) {
      prevNotice.hidden = true;
      fill(prevNotice);
      return;
    }
    prevNotice.hidden = false;
    fill(prevNotice,
      h("div", { class: "row daily-copy-prev-row" },
        h("span", null,
          `Dia vazio. ${shortDay(prev.date)}${prev.preview ? ` · ${prev.preview}` : ""}`),
        h("span", { class: "spacer" }),
        h("button", {
          type: "button",
          onclick: () => copyPrevious(prev.date),
        }, "Copiar do dia anterior")));
  }

  async function refreshDays() {
    try {
      const data = await api("/api/m/daily/days");
      days = Array.isArray(data.days) ? data.days : [];
    } catch {
      return;
    }
    fill(history,
      h("option", { value: "" }, "Histórico"),
      ...days.map((item) => h("option", { value: item.date },
        `${shortDay(item.date)}${item.preview ? ` · ${item.preview}` : ""}`)));
    history.value = "";
    updatePrevNotice();
  }

  function scheduleSave() {
    const data = currentData();
    dirty = { day: currentDate, data };
    writeLocal(currentDate, data);
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { saveTimer = 0; flushSave(); }, AUTOSAVE_MS);
    updatePrevNotice();
  }

  function flushSave() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
    if (!dirty) return saveChain;
    const job = dirty;
    dirty = null;
    saveChain = saveChain.then(async () => {
      try {
        await api("/api/m/daily/day", {
          method: "PUT",
          body: { date: job.day, sections: job.data },
        });
        if (job.day === currentDate && status.textContent.startsWith("Sem conexao")) {
          status.textContent = "";
        }
        refreshDays();
      } catch {
        if (job.day === currentDate) status.textContent = "Sem conexao: salvo localmente";
      }
    });
    return saveChain;
  }

  async function loadDay(day) {
    let data = null;
    let offline = false;
    try {
      const res = await api(`/api/m/daily/day?date=${encodeURIComponent(day)}`);
      if (res && res.exists) {
        data = normalizeSections(res.sections);
      } else {
        const local = readLocal(day);
        if (local && hasContent(normalizeSections(local))) {
          try {
            const saved = await api("/api/m/daily/day", {
              method: "PUT",
              body: { date: day, sections: normalizeSections(local) },
            });
            data = normalizeSections(saved.sections);
            status.textContent = day === todayKey
              ? "Daily de hoje restaurada do navegador."
              : `Daily de ${shortDay(day)} restaurada do navegador.`;
          } catch {
            data = normalizeSections(local);
            offline = true;
          }
        } else {
          data = defaultSections();
        }
      }
    } catch {
      const local = readLocal(day);
      data = local ? normalizeSections(local) : defaultSections();
      offline = true;
    }
    renderDay(data);
    writeLocal(day, currentData());
    updateHeader();
    if (offline) status.textContent = "Sem conexao: salvo localmente";
  }

  async function goToDate(day) {
    if (!day || day === currentDate || switching) return;
    switching = true;
    try {
      status.textContent = "";
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = 0; }
      await flushSave();
      currentDate = day;
      await loadDay(day);
      history.value = "";
    } finally {
      switching = false;
    }
  }

  function shiftDate(delta) {
    const next = shiftDayKey(currentDate, delta);
    if (next > todayKey) return;
    goToDate(next);
  }

  async function copyPrevious(prevDate) {
    const apply = async () => {
      status.textContent = "";
      try {
        const res = await api(`/api/m/daily/day?date=${encodeURIComponent(prevDate)}`);
        const items = res && res.exists && Array.isArray(res.sections && res.sections.today)
          ? res.sections.today.map((value) => String(value || "").trim()).filter(Boolean)
          : [];
        const data = currentData();
        data.yesterday = items.length ? items : [""];
        data.today = [""];
        renderDay(normalizeSections(data));
        scheduleSave();
        status.textContent = `Copiado de ${shortDay(prevDate)}.`;
      } catch {
        status.textContent = "Sem conexao: nao consegui copiar agora.";
      }
    };

    if (hasContent(currentData())) {
      modal({
        title: "Copiar do dia anterior?",
        content: h("p", { class: "muted" },
          `A daily selecionada ja tem texto. Copiar de ${shortDay(prevDate)} vai substituir os itens de ontem e de hoje.`),
        actions: [
          { label: "Cancelar" },
          { label: "Copiar", primary: true, onClick: apply },
        ],
      });
    } else {
      await apply();
    }
  }

  async function copyDaily() {
    const lines = [];
    for (const section of sectionDefs()) {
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

  async function clearDay() {
    const apply = async () => {
      renderDay(defaultSections());
      scheduleSave();
      status.textContent = "Daily limpa.";
    };
    if (hasContent(currentData())) {
      modal({
        title: "Limpar daily?",
        content: h("p", { class: "muted" }, `Isso apaga o conteudo de ${shortDay(currentDate)}.`),
        actions: [
          { label: "Cancelar" },
          { label: "Limpar", danger: true, onClick: apply },
        ],
      });
    } else {
      await apply();
    }
  }

  fill(el,
    h("header", { class: "page-head" },
      h("div", { class: "crumb" }, "EasyWork / Dia a dia"),
      h("div", { class: "row" },
        h("h1", null, "Daily"),
        h("span", { class: "spacer" }),
        h("button", { class: "primary", onclick: copyDaily }, "Copiar daily")),
      h("div", { class: "row daily-datebar" },
        prevBtn,
        dateLabel,
        nextBtn,
        h("span", { class: "spacer" }),
        todayBtn,
        history)),
    mondayNotice,
    prevNotice,
    wrap,
    h("div", { class: "row daily-foot" }, status, h("span", { class: "spacer" }),
      h("button", { class: "danger", onclick: clearDay }, "Limpar daily")),
  );

  await loadDay(currentDate);
  await refreshDays();
}
