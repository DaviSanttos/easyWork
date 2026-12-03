// Terminais: lista de scripts locais e formulario de criar/editar.
// O modal de logs e global: aqui apenas disparamos "easywork:terminal-log".

import { errorView, fill, h, pill } from "/web/ui.js";

const CSS = "/modules/terminals/ui/main.css";
const POLL_MS = 3000;
// Acima do Issue Viewer (60/61). O modal global de logs usa um z-index proprio.
const Z_BASE = 120;
const MAX_NAME = 80;
const MAX_COMMAND = 20000;
const MONO = 'ui-monospace, "SF Mono", Menlo, monospace';

let activeStop = null;
let dialogStack = [];
let dialogSeq = 0;
let formSeq = 0;

function ensureCss() {
  if (document.querySelector('link[data-ew-css="terminals"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS;
  link.dataset.ewCss = "terminals";
  document.head.append(link);
}

// Aspa um caminho para colar com seguranca em /bin/sh.
function shellQuote(value) {
  const path = String(value == null ? "" : value);
  if (!path) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

function statusInfo(script) {
  if (script && (script.running || script.status === "running")) {
    return { tone: "ok", label: "rodando" };
  }
  if (script && script.status === "exited") {
    const code = script.exit_code;
    if (typeof code === "number") {
      return { tone: code === 0 ? "warn" : "bad", label: `encerrado (${code})` };
    }
    return { tone: "warn", label: "encerrado" };
  }
  return { tone: "", label: "parado" };
}

function relTime(epochSeconds) {
  if (!epochSeconds) return "";
  const secs = Math.max(0, Date.now() / 1000 - Number(epochSeconds));
  if (secs < 60) return "agora";
  if (secs < 3600) return `há ${Math.floor(secs / 60)} min`;
  if (secs < 86400) return `há ${Math.floor(secs / 3600)} h`;
  return `há ${Math.floor(secs / 86400)} d`;
}

function clock(date) {
  return date.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function closeAllDialogs() {
  while (dialogStack.length) dialogStack[dialogStack.length - 1].close();
}

/**
 * Modal da propria pagina (nao usa o modal do tema).
 * actions: [{ label, primary?, danger?, disabled?, busyLabel?, ref?(btn), onClick? }]
 * onClick pode devolver false para manter o modal aberto.
 */
function openDialog({ title, body, actions = [], className = "", focus = null, hint = "", onClose = null }) {
  const prevFocus = document.activeElement;
  const titleId = `ewt-dialog-title-${++dialogSeq}`;
  const controls = [];
  let closed = false;

  const modal = h("div", {
    class: `ewt-modal${className ? ` ${className}` : ""}`,
    role: "dialog",
    "aria-modal": "true",
    "aria-labelledby": titleId,
  });
  const back = h("div", { class: "ewt-back" });

  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener("keydown", onKey, true);
    back.remove();
    dialogStack = dialogStack.filter((entry) => entry.close !== close);
    if (typeof onClose === "function") {
      try { onClose(); } catch { /* o modal fecha de qualquer forma */ }
    }
    if (prevFocus && document.contains(prevFocus) && typeof prevFocus.focus === "function") {
      prevFocus.focus();
    }
  }

  function onKey(event) {
    if (event.key !== "Escape") return;
    const top = dialogStack[dialogStack.length - 1];
    if (!top || top.close !== close) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  for (const action of actions) {
    const btn = h("button", {
      type: "button",
      class: action.primary ? "primary" : action.danger ? "danger" : "",
      disabled: action.disabled,
      onclick: async () => {
        controls.forEach((ctl) => { ctl.btn.disabled = true; });
        const label = btn.textContent;
        if (action.busyLabel) btn.textContent = action.busyLabel;
        try {
          const keep = action.onClick ? await action.onClick() : undefined;
          if (keep === false) {
            controls.forEach((ctl) => { ctl.btn.disabled = !!ctl.action.disabled; });
            if (action.busyLabel) btn.textContent = label;
            return;
          }
          close();
        } catch (err) {
          console.error(err);
          controls.forEach((ctl) => { ctl.btn.disabled = !!ctl.action.disabled; });
          if (action.busyLabel) btn.textContent = label;
        }
      },
    }, action.label);
    controls.push({ action, btn });
    if (typeof action.ref === "function") action.ref(btn);
  }

  fill(modal,
    h("header", { class: "ewt-modal-head" },
      h("h2", { id: titleId }, title),
      h("button", { type: "button", class: "ewt-x", "aria-label": "Fechar", title: "Fechar", onclick: close }, "×")),
    h("div", { class: "ewt-modal-body" }, body),
    actions.length || hint
      ? h("div", { class: "ewt-modal-foot" },
          hint ? h("span", { class: "ewt-foot-hint muted small" }, hint) : null,
          h("span", { class: "ewt-foot-spacer" }),
          ...controls.map((ctl) => ctl.btn))
      : null);

  back.append(modal);
  back.addEventListener("mousedown", (event) => {
    back.dataset.down = event.target === back ? "1" : "";
  });
  back.addEventListener("click", (event) => {
    if (back.dataset.down === "1" && event.target === back) close();
    back.dataset.down = "";
  });
  back.style.zIndex = String(Z_BASE + dialogStack.length * 2);

  document.body.append(back);
  dialogStack.push({ close });
  document.addEventListener("keydown", onKey, true);

  const target = focus || modal.querySelector("input, textarea, select, button.primary, button");
  if (target && typeof target.focus === "function") target.focus();
  return close;
}

function skeleton() {
  return h("div", { class: "ewt-skel" },
    ...Array.from({ length: 3 }, () => h("div", { class: "ewt-skel-node" },
      h("div", { class: "ewt-skel-icon", "aria-hidden": "true" }),
      h("div", { class: "ewt-skel-card" },
        h("div", { class: "ewt-skel-line w40" }),
        h("div", { class: "ewt-skel-line w80" }),
        h("div", { class: "ewt-skel-line w60" })))),
    h("div", { class: "ewt-loading muted small" }, "Carregando scripts…"));
}

export async function mount(el, ctx) {
  if (activeStop) {
    try { activeStop(); } catch { /* limpeza da montagem anterior */ }
    activeStop = null;
  }
  ensureCss();

  let scripts = [];
  let loaded = false;
  let loadError = null;
  let lastUpdated = null;
  let signature = "";
  let inFlight = false;
  let timer = null;
  let flashTimer = null;
  const busy = new Map(); // id -> "start" | "stop"

  const summaryEl = h("div", { class: "ewt-summary" });
  const flashEl = h("span", { class: "ewt-flash", hidden: true, role: "status" });
  const updatedEl = h("span", { class: "ewt-updated muted small" });
  const connEl = h("div", { class: "ewt-conn", hidden: true, role: "status" });
  const listEl = h("div", { class: "ewt-timeline" });

  function flash(message, tone = "") {
    clearTimeout(flashTimer);
    flashEl.textContent = message;
    flashEl.className = `ewt-flash${tone ? ` ${tone}` : ""}`;
    flashEl.hidden = false;
    flashTimer = setTimeout(() => { flashEl.hidden = true; }, 5000);
  }

  function setConnError(err) {
    connEl.hidden = !err;
    if (err) connEl.textContent = `Não foi possível atualizar agora (${err.message}). Tentando de novo…`;
  }

  function updateSummary() {
    if (!loaded) {
      fill(summaryEl, h("span", { class: "muted small" }, loadError ? "Sem conexão com o servidor." : "Carregando…"));
      return;
    }
    const running = scripts.filter((s) => s.running || s.status === "running").length;
    const exited = scripts.filter((s) => !s.running && s.status === "exited").length;
    fill(summaryEl,
      pill(`${scripts.length} ${scripts.length === 1 ? "script" : "scripts"}`),
      running ? pill(`${running} rodando`, "ok") : null,
      exited ? pill(`${exited} ${exited === 1 ? "encerrado" : "encerrados"}`, "warn") : null);
  }

  function updateUpdated() {
    updatedEl.textContent = lastUpdated ? `Atualizado às ${clock(lastUpdated)}` : "";
  }

  function signatureOf() {
    return JSON.stringify({
      loaded,
      error: loaded ? null : (loadError ? `${loadError.status || 0}:${loadError.message || ""}` : null),
      scripts: scripts.map((s) => [s.id, s.name, s.cwd, s.command, s.status, s.running, s.pid, s.exit_code, s.started_at]),
      busy: [...busy.entries()],
    });
  }

  function statusBadge(info, running) {
    return h("span", {
      class: `ewt-status ${info.tone || "idle"}${running ? " is-running" : ""}`,
      title: `Status: ${info.label}`,
    },
    h("span", { class: "ewt-status-dot", "aria-hidden": "true" }),
    info.label);
  }

  function item(script) {
    const st = statusInfo(script);
    const running = !!(script.running || script.status === "running");
    const stopped = !running && script.status !== "exited";
    const failed = script.status === "exited" && typeof script.exit_code === "number" && script.exit_code !== 0;
    const isBusy = busy.has(script.id);
    const busyAction = busy.get(script.id);
    const meta = [];
    if (running && script.pid) meta.push(`pid ${script.pid}`);
    if (running && script.started_at) meta.push(relTime(script.started_at));

    const openLogs = () => {
      window.dispatchEvent(new CustomEvent("easywork:terminal-log", {
        detail: { id: script.id, name: script.name },
      }));
    };

    return h("article", {
      class: `ewt-node${running ? " running" : ""}${script.status === "exited" ? " exited" : ""}${failed ? " failed" : ""}${stopped ? " stopped" : ""}`,
      role: "button",
      tabindex: "0",
      title: "Clique para abrir os logs",
      "aria-label": `${script.name} — abrir logs`,
      onclick: (event) => {
        if (event.target.closest("button, a, input, textarea, select, label")) return;
        openLogs();
      },
      onkeydown: (event) => {
        if (event.target !== event.currentTarget) return;
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        openLogs();
      },
    },
    h("div", { class: "ewt-node-rail", "aria-hidden": "true" },
      h("span", { class: "ewt-node-icon" }, ">_")),
    h("div", { class: "ewt-node-card" },
      h("div", { class: "ewt-node-head" },
        h("div", { class: "ewt-node-title" },
          h("span", { class: "ewt-node-kind" }, "script local"),
          h("span", { class: "ewt-node-name", title: script.name }, script.name),
          meta.length ? h("span", { class: "ewt-node-meta muted small" }, meta.join(" · ")) : null),
        statusBadge(st, running)),
      h("div", { class: "ewt-node-body" },
        h("div", { class: "ewt-line ewt-cmd", title: script.command || "" },
          h("span", { class: "ewt-prompt", "aria-hidden": "true" }, "$"),
          h("span", { class: "ewt-line-text" }, script.command || "(sem comando)")),
        h("div", { class: "ewt-line ewt-cwd", title: script.cwd || "" },
          h("span", { class: "ewt-folder", "aria-hidden": "true" }, "▸"),
          h("span", { class: "ewt-line-text" }, script.cwd || "(sem pasta)"))),
      h("div", { class: "ewt-node-foot" },
        h("span", { class: "ewt-node-hint muted small" }, "ver logs"),
        h("div", { class: "ewt-actions" },
          h("button", {
            type: "button",
            class: running ? "" : "primary",
            disabled: isBusy || running,
            onclick: () => runAction(script, "start"),
          }, busyAction === "start" ? "Iniciando…" : "Iniciar"),
          h("button", {
            type: "button",
            class: "danger",
            disabled: isBusy || !running,
            onclick: () => runAction(script, "stop"),
          }, busyAction === "stop" ? "Parando…" : "Parar"),
          h("button", {
            type: "button",
            disabled: isBusy,
            onclick: () => openForm(script),
          }, "Editar"),
          h("button", {
            type: "button",
            class: "danger",
            disabled: isBusy,
            onclick: () => confirmDelete(script),
          }, "Excluir")))));
  }

  function addNode() {
    return h("button", {
      type: "button",
      class: "ewt-node ewt-add-node",
      onclick: () => openForm(),
    },
    h("span", { class: "ewt-node-rail", "aria-hidden": "true" },
      h("span", { class: "ewt-node-icon ewt-add-icon" }, "+")),
    h("span", { class: "ewt-add-card" },
      h("span", { class: "ewt-add-title" }, "Adicionar script"),
      h("span", { class: "ewt-add-sub muted" }, "Criar um novo node de comando")));
  }

  function emptyNode() {
    return h("div", { class: "ewt-node ewt-empty-node" },
      h("div", { class: "ewt-node-rail", "aria-hidden": "true" },
        h("span", { class: "ewt-node-icon ewt-empty-icon" }, ">_")),
      h("div", { class: "ewt-node-card ewt-empty-card" },
        h("h2", null, "Nenhum script ainda"),
        h("p", { class: "muted" }, "Crie um script para rodar comandos locais e acompanhar a saída aqui. Use o node abaixo para começar.")));
  }

  function paint() {
    updateSummary();
    updateUpdated();
    const sig = signatureOf();
    if (sig === signature) return;
    signature = sig;
    if (!loaded) {
      if (loadError) {
        fill(listEl, h("div", { class: "ewt-state-error" },
          errorView(loadError, ctx.navigate),
          h("div", { class: "ewt-state-actions" },
            h("button", {
              type: "button",
              onclick: () => { loadError = null; paint(); loadScripts(); },
            }, "Tentar de novo"))));
      } else {
        fill(listEl, skeleton());
      }
      return;
    }
    if (!scripts.length) {
      fill(listEl, emptyNode(), addNode());
      return;
    }
    fill(listEl, ...scripts.map(item), addNode());
  }

  async function loadScripts() {
    if (inFlight) return;
    inFlight = true;
    try {
      const data = await ctx.api("/scripts");
      scripts = Array.isArray(data && data.scripts) ? data.scripts : [];
      loaded = true;
      loadError = null;
      lastUpdated = new Date();
      setConnError(null);
    } catch (err) {
      loadError = err;
      setConnError(loaded ? err : null);
    } finally {
      inFlight = false;
      paint();
    }
  }

  function replaceScript(script) {
    if (!script || !script.id) return;
    const index = scripts.findIndex((s) => s.id === script.id);
    if (index >= 0) scripts[index] = script;
    else scripts.push(script);
    loaded = true;
    paint();
  }

  async function runAction(script, action) {
    if (busy.has(script.id)) return;
    busy.set(script.id, action);
    paint();
    try {
      const out = await ctx.api(action === "start" ? "/start" : "/stop", {
        method: "POST",
        body: { id: script.id },
      });
      if (out && out.script) replaceScript(out.script);
      if (action === "start") flash(`"${script.name}" iniciado.`, "ok");
      else flash(out && out.stopped === false ? `"${script.name}" já estava parado.` : `"${script.name}" parado.`, "ok");
      if (!out || !out.script) loadScripts();
    } catch (err) {
      if (err.status === 409) flash("Esse script já está rodando.", "warn");
      else if (err.status === 404) flash("Script não encontrado. Atualizando a lista…", "warn");
      else flash(err.message || "Não foi possível executar a ação.", "bad");
      loadScripts();
    } finally {
      busy.delete(script.id);
      paint();
    }
  }

  function confirmDelete(script) {
    openDialog({
      title: "Excluir script?",
      body: [
        h("p", null, "Excluir ", h("strong", null, script.name), "?"),
        h("p", { class: "muted" }, "Se estiver rodando, o processo será encerrado. Essa ação não pode ser desfeita."),
      ],
      hint: script.cwd || "",
      actions: [
        { label: "Cancelar" },
        {
          label: "Excluir",
          danger: true,
          busyLabel: "Excluindo…",
          onClick: async () => {
            try {
              const out = await ctx.api(`/scripts?id=${encodeURIComponent(script.id)}`, { method: "DELETE" });
              if (out && Array.isArray(out.scripts)) scripts = out.scripts;
              else scripts = scripts.filter((s) => s.id !== script.id);
              flash(`"${script.name}" excluído.`, "ok");
              paint();
              return true;
            } catch (err) {
              flash(err.message || "Não foi possível excluir o script.", "bad");
              return false;
            }
          },
        },
      ],
    });
  }

  function openForm(script) {
    const editing = !!script;
    const uid = `ewt-script-${++formSeq}`;

    const nameInput = h("input", {
      id: `${uid}-name`,
      type: "text",
      maxlength: String(MAX_NAME),
      value: script ? script.name : "",
      placeholder: "Ex.: Frontend",
      autocomplete: "off",
    });
    const cwdInput = h("input", {
      id: `${uid}-cwd`,
      type: "text",
      class: "mono",
      value: script ? script.cwd : "",
      placeholder: "/home/usuario/projeto",
      autocomplete: "off",
      spellcheck: "false",
    });
    const cmdInput = h("textarea", {
      id: `${uid}-cmd`,
      class: "ewt-code mono",
      rows: "8",
      maxlength: String(MAX_COMMAND),
      placeholder: "npm run dev",
      spellcheck: "false",
    });
    cmdInput.value = script ? script.command : "";

    const errEl = h("div", { class: "ewt-form-err", role: "alert", hidden: true });
    const showErr = (message) => {
      errEl.textContent = message;
      errEl.hidden = false;
    };
    const clearErr = () => {
      errEl.hidden = true;
      errEl.textContent = "";
    };
    nameInput.addEventListener("input", clearErr);
    cwdInput.addEventListener("input", clearErr);
    cmdInput.addEventListener("input", clearErr);

    let selection = { start: cmdInput.value.length, end: cmdInput.value.length };
    let selectionReady = false;
    const rememberSelection = () => {
      if (!selectionReady) return;
      const len = cmdInput.value.length;
      const start = cmdInput.selectionStart == null ? len : Math.min(cmdInput.selectionStart, len);
      const end = cmdInput.selectionEnd == null ? start : Math.min(cmdInput.selectionEnd, len);
      selection = { start, end: Math.max(start, end) };
    };
    cmdInput.addEventListener("focus", () => { selectionReady = true; rememberSelection(); });
    ["select", "keyup", "click", "blur"].forEach((ev) => cmdInput.addEventListener(ev, rememberSelection));

    const insertPath = (path, isFolder) => {
      let value = String(path || "");
      if (isFolder && value !== "/" && !value.endsWith("/")) value += "/";
      const quoted = shellQuote(value);
      const text = cmdInput.value;
      const start = Math.min(selection.start, text.length);
      const end = Math.min(Math.max(start, selection.end), text.length);
      const before = text.slice(0, start);
      const after = text.slice(end);
      const pre = before && !/\s$/.test(before) ? " " : "";
      const post = after && !/^\s/.test(after) ? " " : "";
      const inserted = pre + quoted + post;
      cmdInput.value = before + inserted + after;
      const pos = start + inserted.length;
      cmdInput.focus();
      cmdInput.setSelectionRange(pos, pos);
      selection = { start: pos, end: pos };
      clearErr();
    };

    const addFileBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      title: "Inserir o caminho de um arquivo no comando",
      onclick: () => {
        rememberSelection();
        openBrowse({
          mode: "file",
          title: "Inserir arquivo no comando",
          startPath: cwdInput.value.trim(),
          onPick: (path) => insertPath(path, false),
        });
      },
    }, "add file");

    const addFolderBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      title: "Inserir o caminho de uma pasta no comando",
      onclick: () => {
        rememberSelection();
        openBrowse({
          mode: "folder",
          title: "Inserir pasta no comando",
          startPath: cwdInput.value.trim(),
          onPick: (path) => insertPath(path, true),
        });
      },
    }, "add folder");

    const chooseCwdBtn = h("button", {
      type: "button",
      class: "ewt-choose",
      onclick: () => {
        openBrowse({
          mode: "folder",
          title: "Escolher pasta de trabalho",
          startPath: cwdInput.value.trim(),
          onPick: (path) => {
            cwdInput.value = path;
            clearErr();
            cwdInput.focus();
          },
        });
      },
    }, "Escolher pasta");

    const body = h("div", { class: "ewt-form" },
      h("div", { class: "ewt-field" },
        h("label", { class: "ewt-field-label", for: `${uid}-name` }, "Nome"),
        nameInput),
      h("div", { class: "ewt-field" },
        h("label", { class: "ewt-field-label", for: `${uid}-cwd` }, "Pasta de trabalho (cwd)"),
        h("div", { class: "ewt-row" }, cwdInput, chooseCwdBtn)),
      h("div", { class: "ewt-field" },
        h("div", { class: "ewt-field-head" },
          h("label", { class: "ewt-field-label", for: `${uid}-cmd` }, "Comando"),
          h("div", { class: "ewt-code-tools" }, addFileBtn, addFolderBtn)),
        cmdInput),
      errEl);

    openDialog({
      title: editing ? "Editar script" : "Novo script",
      className: "ewt-form-modal",
      body,
      focus: nameInput,
      hint: editing ? "As alterações valem no próximo início do script." : "",
      actions: [
        { label: "Cancelar" },
        {
          label: "Salvar",
          primary: true,
          busyLabel: "Salvando…",
          onClick: async () => {
            clearErr();
            const name = nameInput.value.trim();
            const cwd = cwdInput.value.trim();
            const command = cmdInput.value;
            if (!name) { showErr("Informe um nome para o script."); nameInput.focus(); return false; }
            if (name.length > MAX_NAME) { showErr(`O nome pode ter no máximo ${MAX_NAME} caracteres.`); nameInput.focus(); return false; }
            if (!cwd) { showErr("Informe a pasta de trabalho (cwd)."); cwdInput.focus(); return false; }
            if (!cwd.startsWith("/")) { showErr("A pasta de trabalho precisa ser um caminho absoluto (começa com /)."); cwdInput.focus(); return false; }
            if (!command.trim()) { showErr("Escreva o comando que deve ser executado."); cmdInput.focus(); return false; }
            if (command.length > MAX_COMMAND) { showErr(`O comando pode ter no máximo ${MAX_COMMAND} caracteres.`); cmdInput.focus(); return false; }

            const payload = { name, cwd, command };
            if (editing) payload.id = script.id;
            try {
              const out = await ctx.api("/scripts", { method: "POST", body: payload });
              if (out && out.script) replaceScript(out.script);
              else loadScripts();
              flash(editing ? `"${name}" atualizado.` : `"${name}" criado.`, "ok");
              return true;
            } catch (err) {
              showErr(err.message || "Não foi possível salvar o script.");
              return false;
            }
          },
        },
      ],
    });
  }

  function openBrowse({ mode = "folder", title = "Escolher pasta", startPath = "", onPick }) {
    const fileMode = mode === "file";
    let current = null;
    let requestId = 0;
    let close = null;
    let useBtn = null;

    const pathEl = h("code", { class: "ewt-path", title: "" }, "…");
    const listElBrowse = h("div", { class: "ewt-browse-list" });
    const msgEl = h("div", { class: "ewt-browse-msg", hidden: true, role: "alert" });

    const upBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      disabled: true,
      onclick: () => { if (current && current.parent) go(current.parent); },
    }, "↑ Acima");

    const homeBtn = h("button", {
      type: "button",
      class: "ewt-ghost",
      onclick: () => go(null),
    }, "Início");

    function renderEntries(entries) {
      const visible = fileMode ? entries : entries.filter((entry) => entry.type === "dir");
      if (!visible.length) {
        fill(listElBrowse, h("div", { class: "ewt-loading" },
          fileMode ? "Nenhum arquivo ou pasta aqui." : "Nenhuma subpasta aqui."));
        return;
      }
      fill(listElBrowse, ...visible.map((entry) => {
        if (entry.type === "dir") {
          return h("button", {
            type: "button",
            class: "ewt-entry is-dir",
            title: `Abrir ${entry.path}`,
            onclick: () => go(entry.path),
          },
          h("span", { class: "ewt-entry-ico", "aria-hidden": "true" }, "📁"),
          h("span", { class: "ewt-entry-name" }, entry.name));
        }
        return h("button", {
          type: "button",
          class: "ewt-entry is-file",
          title: `Inserir ${entry.path}`,
          onclick: () => {
            const picked = entry.path;
            close?.();
            if (typeof onPick === "function") onPick(picked);
          },
        },
        h("span", { class: "ewt-entry-ico", "aria-hidden": "true" }, "📄"),
        h("span", { class: "ewt-entry-name" }, entry.name));
      }));
    }

    async function go(path) {
      const rid = ++requestId;
      current = null;
      upBtn.disabled = true;
      if (useBtn) useBtn.disabled = true;
      msgEl.hidden = true;
      pathEl.textContent = path || "Carregando…";
      pathEl.title = path || "";
      fill(listElBrowse, h("div", { class: "ewt-loading" }, "Carregando…"));
      try {
        const data = await ctx.api(`/browse${path ? `?path=${encodeURIComponent(path)}` : ""}`);
        if (rid !== requestId) return;
        current = data || null;
        if (!current) {
          fill(listElBrowse, h("div", { class: "ewt-loading" }, "Pasta vazia."));
          return;
        }
        pathEl.textContent = current.path || path || "/";
        pathEl.title = current.path || "";
        upBtn.disabled = !current.parent;
        if (useBtn) useBtn.disabled = false;
        renderEntries(Array.isArray(current.entries) ? current.entries : []);
      } catch (err) {
        if (rid !== requestId) return;
        current = null;
        if (useBtn) useBtn.disabled = true;
        msgEl.textContent = (err && err.message) || "Não foi possível abrir esta pasta.";
        msgEl.hidden = false;
        fill(listElBrowse, h("div", { class: "ewt-browse-actions" },
          h("button", { type: "button", onclick: () => go(path) }, "Tentar de novo"),
          h("button", { type: "button", onclick: () => go(null) }, "Ir para o início")));
      }
    }

    const actions = [{ label: "Cancelar" }];
    if (!fileMode) {
      actions.push({
        label: "Usar esta pasta",
        primary: true,
        disabled: true,
        ref: (btn) => { useBtn = btn; },
        onClick: () => {
          if (!current) return false;
          const picked = current.path;
          close?.();
          if (typeof onPick === "function") onPick(picked);
          return true;
        },
      });
    }

    close = openDialog({
      title,
      className: "ewt-wide",
      body: h("div", { class: "ewt-browse" },
        h("div", { class: "ewt-browse-bar" }, upBtn, homeBtn, pathEl),
        msgEl,
        listElBrowse),
      focus: homeBtn,
      hint: fileMode
        ? "Clique em uma pasta para navegar e em um arquivo para inserir o caminho."
        : "Navegue até a pasta desejada e clique em “Usar esta pasta”.",
      actions,
      onClose: () => { requestId += 1; },
    });

    go(startPath || null);
  }

  function buildShell() {
    el.replaceChildren(
      h("header", { class: "page-head" },
        h("div", { class: "crumb" }, "EasyWork / Ferramentas"),
        h("div", { class: "row" },
          h("h1", null, "Terminais"),
          h("span", { class: "spacer" }),
          h("button", { type: "button", class: "primary", onclick: () => openForm() }, "Adicionar script")),
        h("div", { class: "muted" }, "Rode scripts locais e acompanhe a saída. Clique em um script para abrir os logs.")),
      h("section", { class: "card ewt-panel" },
        h("div", { class: "ewt-toolbar" },
          summaryEl,
          flashEl,
          h("span", { class: "ewt-toolbar-spacer" }),
          updatedEl),
        connEl,
        listEl));
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    clearTimeout(flashTimer);
    window.removeEventListener("easywork:route", onRoute);
    window.removeEventListener("pagehide", stop);
    document.removeEventListener("visibilitychange", onVisibility);
    closeAllDialogs();
    if (activeStop === stop) activeStop = null;
  }

  function onRoute(event) {
    const path = event && event.detail ? event.detail.path : "";
    if (path !== "/terminals") stop();
  }

  function onVisibility() {
    if (!document.hidden) loadScripts();
  }

  buildShell();
  paint();

  activeStop = stop;
  window.addEventListener("easywork:route", onRoute);
  window.addEventListener("pagehide", stop);
  document.addEventListener("visibilitychange", onVisibility);

  await loadScripts();
  if (activeStop !== stop) return;
  timer = setInterval(() => {
    if (!document.hidden) loadScripts();
  }, POLL_MS);
}
