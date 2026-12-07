// Orquestrator: bloco de terminal dentro do canvas.
//
// O canvas desenha o cabecalho e a borda. Este script entrega apenas o corpo do
// bloco, com cwd/comando, botoes de executar/parar, status e log ao vivo.
// A sessao em si vive no backend (/api/m/orquestrator); o payload guarda so o id.

import { h, api as request } from "/web/ui.js";

const API = "/api/m/orquestrator";
const CSS_HREF = "/modules/orquestrator/ui/global.css";
const POLL_MS = 900;
const CACHE_LIMIT = 2000;
const SVG_NS = "http://www.w3.org/2000/svg";
const nextFrame = typeof requestAnimationFrame === "function"
  ? requestAnimationFrame
  : (fn) => setTimeout(fn, 0);

// Texto ja visto por sessao, para reabrir/reconstruir o bloco com continuidade.
const sessionMemory = new Map();

function ensureCss() {
  if (document.querySelector('link[data-ew-css="orquestrator"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "orquestrator";
  document.head.append(link);
}

function payloadOf(element) {
  const data = element && element.data;
  if (data && data.payload && typeof data.payload === "object") return data.payload;
  return {};
}

function normalize(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return {
    cwd: String(p.cwd == null ? "" : p.cwd).slice(0, 4000),
    command: String(p.command == null ? "" : p.command).slice(0, 20000),
    session: typeof p.session === "string" && p.session ? p.session : null,
  };
}

function icon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute(
    "d",
    kind === "stop" ? "M7 7h10v10H7z" : "M9 6.5v11l9-5.5z",
  );
  svg.append(path);
  return svg;
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Nao foi possivel falar com o servidor.";
}

function remember(sid, memory) {
  sessionMemory.delete(sid);
  sessionMemory.set(sid, memory);
  while (sessionMemory.size > 8) {
    const oldest = sessionMemory.keys().next().value;
    if (oldest === undefined) break;
    sessionMemory.delete(oldest);
  }
}

function build(element, api) {
  ensureCss();

  const payload = normalize(payloadOf(element));
  let sessionId = payload.session;
  let cursor = 0;
  let lines = [];
  let timer = 0;
  let alive = true;
  let busy = false;
  let stopping = false;
  let currentStatus = payload.session ? "running" : "idle";

  // -- corpo ------------------------------------------------------------

  const cwdInput = h("input", {
    class: "orc-in orc-cwd",
    type: "text",
    value: payload.cwd,
    placeholder: "pasta (vazio = home)",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Pasta de trabalho",
  });

  const commandInput = h("input", {
    class: "orc-in orc-cmd",
    type: "text",
    value: payload.command,
    placeholder: "comando",
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": "Comando",
  });

  const runBtn = h("button", {
    class: "orc-btn orc-run",
    type: "button",
    title: "Executar",
    "aria-label": "Executar",
  }, icon("play"));

  const stopBtn = h("button", {
    class: "orc-btn orc-stop",
    type: "button",
    title: "Parar",
    "aria-label": "Parar",
  }, icon("stop"));

  const statusText = h("span", { class: "orc-status-text" }, "parado");
  const statusPill = h("span", {
    class: "orc-pill is-idle",
    role: "status",
    "aria-live": "polite",
  }, h("i", { class: "orc-dot", "aria-hidden": "true" }), statusText);

  const log = h("pre", { class: "orc-log", "aria-label": "Saida do comando" });

  const root = h("div", { class: "cv-ext-terminal orc-term" },
    h("div", { class: "orc-bar" }, cwdInput, commandInput, runBtn, stopBtn, statusPill),
    log);

  // -- status -----------------------------------------------------------

  const STATUS = {
    idle: { cls: "is-idle", label: "parado" },
    running: { cls: "is-running", label: "rodando" },
    success: { cls: "is-success", label: "saiu" },
    failed: { cls: "is-failed", label: "falhou" },
    stopped: { cls: "is-idle", label: "parado" },
  };

  function setStatus(status, exitCode) {
    currentStatus = status;
    const item = STATUS[status] || STATUS.idle;
    statusPill.classList.remove("is-idle", "is-running", "is-success", "is-failed");
    statusPill.classList.add(item.cls);
    statusText.textContent = item.label;
    statusPill.title = exitCode == null
      ? item.label
      : `${item.label} (codigo ${exitCode})`;
    updateButtons();
  }

  function isRunning() {
    return currentStatus === "running";
  }

  function updateButtons() {
    runBtn.disabled = busy || stopping || isRunning();
    stopBtn.disabled = busy || stopping || !sessionId || !isRunning();
  }

  // -- log --------------------------------------------------------------

  function nearBottom() {
    return log.scrollHeight - log.scrollTop - log.clientHeight < 28;
  }

  function scrollToBottom() {
    log.scrollTop = log.scrollHeight;
  }

  function appendLines(incoming) {
    if (!incoming.length) return;
    const stick = nearBottom();
    const prefix = lines.length ? "\n" : "";
    log.append(document.createTextNode(prefix + incoming.join("\n")));
    lines.push(...incoming);
    if (lines.length > CACHE_LIMIT) {
      lines = lines.slice(-CACHE_LIMIT);
      log.textContent = lines.join("\n");
    }
    if (stick) scrollToBottom();
  }

  function replaceLog(nextLines) {
    lines = nextLines.slice(-CACHE_LIMIT);
    log.textContent = lines.join("\n");
    if (lines.length) nextFrame(scrollToBottom);
  }

  // -- poll -------------------------------------------------------------

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = 0;
    }
  }

  function schedulePoll(delay = POLL_MS) {
    if (!alive || !sessionId) return;
    clearTimer();
    timer = setTimeout(poll, delay);
  }

  function memoryFor(sid) {
    return sessionMemory.get(sid) || { lines: [], cursor: 0, status: "running", exitCode: null };
  }

  function loseSession(sid) {
    const memory = sessionMemory.get(sid);
    if (memory) sessionMemory.delete(sid);
    clearTimer();
    sessionId = null;
    cursor = 0;
    replaceLog(["sessão encerrada"]);
    setStatus("idle");
    api.update({ session: null }, { rerender: false });
    api.toast("Sessão encerrada (o servidor pode ter reiniciado).");
  }

  async function poll() {
    timer = 0;
    if (!alive || !sessionId) return;
    const sid = sessionId;
    try {
      const query = `?id=${encodeURIComponent(sid)}&after=${cursor}`;
      const data = await request(`${API}/logs${query}`);
      if (sid !== sessionId) return;

      const incoming = Array.isArray(data.lines) ? data.lines.map(String) : [];
      const memory = memoryFor(sid);
      if (Number.isFinite(data.next)) cursor = data.next;
      if (data.truncated && data.first > memory.cursor && incoming.length) {
        // O buffer do servidor girou; recomeca o texto visivel sem buracos.
        memory.lines = [];
        if (alive) replaceLog(incoming);
      } else if (alive) {
        appendLines(incoming);
      }
      memory.cursor = cursor;
      memory.status = data.status || memory.status;
      memory.exitCode = data.exit_code == null ? null : data.exit_code;
      if (alive) {
        memory.lines = lines.slice();
        setStatus(memory.status, memory.exitCode);
        if (data.running) schedulePoll();
        else clearTimer();
      }
      remember(sid, memory);
    } catch (err) {
      if (sid !== sessionId) return;
      if (err && err.status === 404) {
        if (alive) loseSession(sid);
        return;
      }
      if (alive) {
        api.toast(errorText(err));
        schedulePoll();
      }
    }
  }

  // -- acoes ------------------------------------------------------------

  async function run() {
    if (busy || stopping || isRunning()) return;
    const cwd = cwdInput.value.trim();
    const command = commandInput.value.trim();
    if (!command) {
      api.toast("Digite um comando para executar.");
      commandInput.focus();
      return;
    }
    busy = true;
    updateButtons();
    api.history();
    try {
      const data = await request(`${API}/run`, {
        method: "POST",
        body: { cwd, command },
      });
      const session = data && data.session;
      if (!session || typeof session.id !== "string") throw new Error("Resposta invalida do servidor.");
      sessionId = session.id;
      cursor = 0;
      replaceLog([]);
      remember(sessionId, {
        lines: [],
        cursor: 0,
        status: session.status || "running",
        exitCode: null,
      });
      api.update({ session: sessionId }, { rerender: false });
      if (!alive) return;
      setStatus(session.status || "running");
      schedulePoll();
    } catch (err) {
      if (alive) {
        setStatus("idle");
        api.toast(errorText(err));
      }
    } finally {
      busy = false;
      if (alive) updateButtons();
    }
  }

  async function stop() {
    if (!sessionId || stopping || !isRunning()) return;
    const sid = sessionId;
    stopping = true;
    updateButtons();
    try {
      const data = await request(`${API}/stop`, {
        method: "POST",
        body: { id: sid },
      });
      if (sid === sessionId && alive) {
        setStatus((data && data.session && data.session.status) || "stopped",
          data && data.session ? data.session.exit_code : null);
      }
    } catch (err) {
      if (sid === sessionId && alive) {
        if (err && err.status === 404) loseSession(sid);
        else api.toast(errorText(err));
      }
    } finally {
      stopping = false;
      if (alive) {
        updateButtons();
        if (sid === sessionId) schedulePoll(120);
      }
    }
  }

  // -- eventos ----------------------------------------------------------

  cwdInput.addEventListener("input", () => {
    payload.cwd = cwdInput.value.slice(0, 4000);
    api.update({ cwd: payload.cwd }, { rerender: false });
  });

  commandInput.addEventListener("input", () => {
    payload.command = commandInput.value.slice(0, 20000);
    api.update({ command: payload.command }, { rerender: false });
  });

  commandInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      run();
    }
  });

  runBtn.addEventListener("click", run);
  stopBtn.addEventListener("click", stop);

  // O corpo nao arrasta o canvas; o arraste continua pelo cabecalho do bloco.
  root.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
  });

  api.onCleanup(() => {
    alive = false;
    clearTimer();
  });

  // Reconstrucao: mostra os logs ja vistos e retoma o poll.
  const memory = sessionId ? sessionMemory.get(sessionId) : null;
  if (memory) {
    lines = memory.lines.slice();
    cursor = memory.cursor;
    log.textContent = lines.join("\n");
    if (lines.length) nextFrame(scrollToBottom);
    setStatus(memory.status || "running", memory.exitCode);
    if (sessionId) schedulePoll();
  } else {
    setStatus(sessionId ? "running" : "idle");
    if (sessionId) {
      remember(sessionId, { lines: [], cursor: 0, status: "running", exitCode: null });
      schedulePoll();
    }
  }

  updateButtons();
  return root;
}

function onRemove(element) {
  const payload = normalize(payloadOf(element));
  const sid = payload.session;
  if (!sid) return;
  sessionMemory.delete(sid);
  // Sem esperar: o bloco pode ser excluido com o request ainda em voo.
  request(`${API}/stop`, { method: "POST", body: { id: sid } }).catch(() => {});
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["terminal"] = {
  label: "Terminal",
  color: "#3ccf91",
  icon: "terminal",
  w: 440,
  h: 340,
  defaults: () => ({ cwd: "", command: "", session: null }),
  normalize,
  build,
  inspector: () => null,
  onRemove,
};
