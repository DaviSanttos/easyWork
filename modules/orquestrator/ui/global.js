// Orquestrator: terminal interativo dentro do canvas.
//
// O canvas desenha o cabecalho e a borda; este script entrega apenas o corpo do
// bloco. A sessao (shell, PTY, buffer) vive no backend em /api/m/orquestrator;
// o payload guarda somente o id da sessao. O xterm.js e vendorizado e carregado
// uma unica vez, sem CDN em runtime (a CSP da aplicacao e 'self').

import { h, api as request } from "/web/ui.js";

const API = "/api/m/orquestrator";
const CSS_HREF = "/modules/orquestrator/ui/global.css";
const VENDOR = "/modules/orquestrator/ui/vendor/";
const XTERM_JS = `${VENDOR}xterm.js`;
const XTERM_CSS = `${VENDOR}xterm.css`;
const FIT_JS = `${VENDOR}xterm-addon-fit.js`;
const FIT_DEBOUNCE = 150;
const POLL_RETRY = 900;
const SVG_NS = "http://www.w3.org/2000/svg";
const nextFrame = typeof requestAnimationFrame === "function"
  ? requestAnimationFrame
  : (fn) => setTimeout(fn, 0);
const cancelFrame = typeof cancelAnimationFrame === "function"
  ? cancelAnimationFrame
  : clearTimeout;

const TERM_THEME = {
  background: "#111318",
  foreground: "#e6edf3",
  cursor: "#6fcf97",
  cursorAccent: "#111318",
  selectionBackground: "#6fcf9747",
  black: "#2f343d",
  red: "#f06a6a",
  green: "#6fcf97",
  yellow: "#e5c07b",
  blue: "#61afef",
  magenta: "#c678dd",
  cyan: "#56b6c2",
  white: "#d7dae0",
  brightBlack: "#5c6370",
  brightRed: "#ff8b8b",
  brightGreen: "#89e0b3",
  brightYellow: "#f2d49b",
  brightBlue: "#8cc4f5",
  brightMagenta: "#dba4e8",
  brightCyan: "#7fd4de",
  brightWhite: "#f4f6fa",
};

let vendorPromise = null;

// --- assets ---------------------------------------------------------------

function ensureGlobalCss() {
  if (document.querySelector('link[data-ew-css="orquestrator"]')) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = CSS_HREF;
  link.dataset.ewCss = "orquestrator";
  document.head.append(link);
}

function ensureVendorCss() {
  const existing = document.querySelector(
    `link[data-ew-vendor="orquestrator"][href="${XTERM_CSS}"]`,
  );
  if (existing) return Promise.resolve();
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = XTERM_CSS;
    link.dataset.ewVendor = "orquestrator";
    // CSS que falha nao impede o terminal de funcionar; apenas fica sem o
    // posicionamento fino do xterm.css.
    link.addEventListener("load", resolve, { once: true });
    link.addEventListener("error", resolve, { once: true });
    document.head.append(link);
  });
}

function loadScript(url, isReady) {
  if (isReady()) return Promise.resolve();
  const existing = [...document.querySelectorAll('script[data-ew-vendor="orquestrator"]')]
    .find((node) => node.getAttribute("src") === url);
  if (existing) {
    if (existing.dataset.ewLoaded === "1") return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        existing.removeEventListener("load", done);
        existing.removeEventListener("error", fail);
        resolve();
      };
      const fail = () => {
        existing.removeEventListener("load", done);
        existing.removeEventListener("error", fail);
        reject(new Error(`Falha ao carregar ${url}`));
      };
      existing.addEventListener("load", done);
      existing.addEventListener("error", fail);
    });
  }
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = true;
    script.dataset.ewVendor = "orquestrator";
    script.addEventListener("load", () => {
      script.dataset.ewLoaded = "1";
      resolve();
    });
    script.addEventListener("error", () => reject(new Error(`Falha ao carregar ${url}`)));
    document.head.append(script);
  });
}

function ensureVendor() {
  ensureGlobalCss();
  if (window.Terminal && window.FitAddon && window.FitAddon.FitAddon) {
    // Bibliotecas ja carregadas (outro bloco da mesma pagina). Ainda garante o
    // CSS, sem segurar a criacao do Terminal.
    ensureVendorCss();
    return Promise.resolve();
  }
  if (vendorPromise) return vendorPromise;
  const cssReady = ensureVendorCss();
  vendorPromise = Promise.all([cssReady, loadScript(XTERM_JS, () => !!window.Terminal)])
    .then(() => loadScript(FIT_JS, () => !!(window.FitAddon && window.FitAddon.FitAddon)))
    .then(() => {
      if (!window.Terminal) throw new Error("xterm.js nao carregou.");
      if (!window.FitAddon || !window.FitAddon.FitAddon) throw new Error("addon-fit nao carregou.");
    })
    .catch((err) => {
      vendorPromise = null;
      throw err;
    });
  return vendorPromise;
}

// --- helpers --------------------------------------------------------------

function payloadOf(element) {
  const data = element && element.data;
  if (data && data.payload && typeof data.payload === "object") return data.payload;
  return {};
}

function normalize(payload) {
  const p = payload && typeof payload === "object" ? payload : {};
  return {
    cwd: String(p.cwd == null ? "" : p.cwd).slice(0, 4000),
    session: typeof p.session === "string" && p.session ? p.session : null,
  };
}

function icon(kind) {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "15");
  svg.setAttribute("height", "15");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute(
    "d",
    kind === "restart"
      ? "M17.65 6.35A7.96 7.96 0 0 0 12 4a8 8 0 1 0 7.73 10h-2.08A6 6 0 1 1 12 6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z"
      : "M15.5 3.5l5 5L11 18H6v-5L15.5 3.5zm0 2.83L7.33 14.5 9.5 16.67 17.67 8.5 15.5 6.33zM4 20h16v1.5H4z",
  );
  svg.append(path);
  return svg;
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Nao foi possivel falar com o servidor.";
}

function clampInt(value, min, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

function build(element, api) {
  const payload = normalize(payloadOf(element));

  let sessionId = payload.session;
  let cursor = 0;
  let mode = "pty";
  let running = !!sessionId;
  let exitCode = null;
  let alive = true;
  let busy = false;
  let ready = false;
  let term = null;
  let fitAddon = null;
  let resizeObserver = null;
  let pollTimer = 0;
  let resizeTimer = 0;
  let fitFrame = 0;
  let lastSent = null;
  let lastToast = "";

  // -- corpo ---------------------------------------------------------------

  const cwdInput = h("input", {
    class: "orc-in orc-cwd",
    type: "text",
    value: payload.cwd,
    placeholder: "pasta inicial (vazio = home)",
    autocomplete: "off",
    autocapitalize: "off",
    spellcheck: "false",
    "aria-label": "Pasta inicial do terminal",
  });

  const restartBtn = h("button", {
    class: "orc-btn orc-restart",
    type: "button",
    title: "Reiniciar terminal",
    "aria-label": "Reiniciar terminal",
  }, icon("restart"));

  const clearBtn = h("button", {
    class: "orc-btn orc-clear",
    type: "button",
    title: "Limpar a tela (a sessao continua)",
    "aria-label": "Limpar a tela",
  }, icon("clear"));

  const statusText = h("span", { class: "orc-status-text" }, "parado");
  const statusPill = h("span", {
    class: "orc-pill is-idle",
    role: "status",
    "aria-live": "polite",
  }, h("i", { class: "orc-dot", "aria-hidden": "true" }), statusText);

  const bar = h("div", { class: "orc-bar" },
    statusPill,
    cwdInput,
    h("span", { class: "orc-spacer", "aria-hidden": "true" }),
    restartBtn,
    clearBtn);

  const xtermMount = h("div", { class: "orc-xterm-mount" });
  const xtermHost = h("div", { class: "orc-xterm-host" }, xtermMount);
  const overlayMsg = h("p", { class: "orc-overlay-text", hidden: true }, "");
  const openBtn = h("button", {
    class: "orc-open",
    type: "button",
    disabled: true,
  }, "Abrir terminal");
  const overlay = h("div", { class: "orc-overlay" }, overlayMsg, openBtn);
  const xtermBox = h("div", { class: "orc-xterm" }, xtermHost, overlay);
  const root = h("div", { class: "cv-ext-terminal orc-term" }, bar, xtermBox);

  // -- status --------------------------------------------------------------

  function setStatusIdle() {
    running = false;
    exitCode = null;
    statusPill.classList.remove("is-running", "is-exited", "is-failed");
    statusPill.classList.add("is-idle");
    statusText.textContent = "parado";
    statusPill.title = "Terminal parado";
  }

  function setStatusRunning() {
    running = true;
    exitCode = null;
    statusPill.classList.remove("is-idle", "is-exited", "is-failed");
    statusPill.classList.add("is-running");
    statusText.textContent = "rodando";
    statusPill.title = "Shell em execucao";
  }

  function setStatusExited(code) {
    running = false;
    exitCode = code == null ? null : Number(code);
    const failed = Number.isFinite(exitCode) && exitCode !== 0;
    statusPill.classList.remove("is-idle", "is-running");
    statusPill.classList.toggle("is-failed", failed);
    statusPill.classList.toggle("is-exited", !failed);
    statusText.textContent = exitCode == null ? "encerrado" : `encerrado ${exitCode}`;
    statusPill.title = exitCode == null ? "Sessao encerrada" : `Sessao encerrada (codigo ${exitCode})`;
  }

  function applySession(session) {
    if (!session || typeof session !== "object") return;
    const isRunning = session.running === true
      || (session.running == null && session.status === "running");
    if (isRunning) setStatusRunning();
    else setStatusExited(session.exit_code);
  }

  function updateButtons() {
    const hasSession = !!sessionId;
    restartBtn.disabled = busy || !ready;
    clearBtn.disabled = !term;
    openBtn.disabled = busy || !ready;
    cwdInput.disabled = busy || hasSession;
    cwdInput.hidden = hasSession;
  }

  function toastOnce(message) {
    if (!message || message === lastToast) return;
    lastToast = message;
    api.toast(message);
  }

  function showOverlay(message) {
    overlayMsg.textContent = message || "";
    overlayMsg.hidden = !message;
    overlay.hidden = false;
    cwdInput.hidden = false;
    cwdInput.disabled = busy;
  }

  function hideOverlay() {
    overlay.hidden = true;
    overlayMsg.hidden = true;
    cwdInput.hidden = true;
    cwdInput.disabled = true;
  }

  // -- xterm ---------------------------------------------------------------

  function termCols() {
    return clampInt(term && term.cols, 2, 80);
  }

  function termRows() {
    return clampInt(term && term.rows, 1, 24);
  }

  function scheduleFit() {
    if (!alive || !term || fitFrame) return;
    fitFrame = nextFrame(() => {
      fitFrame = 0;
      fit();
    });
  }

  function approximateFit() {
    const rect = xtermBox.getBoundingClientRect ? xtermBox.getBoundingClientRect() : null;
    const width = rect ? rect.width - 18 : 0;
    const height = rect ? rect.height - 16 : 0;
    if (width < 60 || height < 40) return;
    const cols = Math.max(20, Math.floor(width / 7.3));
    const rows = Math.max(5, Math.floor(height / 15.8));
    if (cols !== term.cols || rows !== term.rows) term.resize(cols, rows);
  }

  function fit() {
    if (!alive || !term) return;
    try {
      if (fitAddon && typeof fitAddon.fit === "function") fitAddon.fit();
      else approximateFit();
    } catch {
      /* o bloco pode estar oculto ou com dimensao zero */
    }
    scheduleResize();
  }

  function scheduleResize() {
    if (!alive || !term || !sessionId || !running) return;
    const cols = termCols();
    const rows = termRows();
    if (lastSent && lastSent.cols === cols && lastSent.rows === rows) return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(sendResize, FIT_DEBOUNCE);
  }

  async function sendResize() {
    resizeTimer = 0;
    if (!alive || !term || !sessionId || !running) return;
    const cols = termCols();
    const rows = termRows();
    if (lastSent && lastSent.cols === cols && lastSent.rows === rows) return;
    const sid = sessionId;
    lastSent = { cols, rows };
    try {
      const data = await request(`${API}/resize`, {
        method: "POST",
        body: { id: sid, cols, rows },
      });
      if (sid !== sessionId) return;
      if (data && Number.isFinite(data.cols) && Number.isFinite(data.rows)) {
        lastSent = { cols: data.cols, rows: data.rows };
      }
    } catch (err) {
      if (sid !== sessionId) return;
      lastSent = null;
      if (err && err.status === 404) loseSession(sid);
      else if (alive) toastOnce(errorText(err));
    }
  }

  function echoPipe(data) {
    // O modo pipe (Windows sem PTY) nao ecoa; o eco local mantem a digitacao
    // visivel. Sequencias de controle/escape nao sao impressas.
    if (!data || data.includes("\x1b")) return;
    let out = "";
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") out += "\r\n";
      else if (ch === "\x7f" || ch === "\b") out += "\b \b";
      else if (ch === "\x03") out += "^C\r\n";
      else if (ch === "\x04") out += "^D\r\n";
      else if (ch >= " " && ch !== "\x7f") out += ch;
    }
    if (out) term.write(out);
  }

  function sendInput(data) {
    if (!alive || !sessionId || !running || !data) return;
    if (mode === "pipe") echoPipe(data);
    const sid = sessionId;
    request(`${API}/input`, { method: "POST", body: { id: sid, data } })
      .catch((err) => {
        if (!alive || sid !== sessionId) return;
        if (err && err.status === 404) loseSession(sid);
        else toastOnce(errorText(err));
      });
  }

  function wireTerminal() {
    term.onData(sendInput);

    if (typeof ResizeObserver === "function") {
      resizeObserver = new ResizeObserver(() => scheduleFit());
      resizeObserver.observe(xtermBox);
    }
    scheduleFit();
  }

  // -- poll / replay -------------------------------------------------------

  function clearPoll() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = 0;
    }
  }

  function schedulePoll(delay = 0) {
    if (!alive || !sessionId) return;
    clearPoll();
    pollTimer = setTimeout(pollOnce, delay);
  }

  function applyChunk(data) {
    if (!data || typeof data !== "object") return;
    const chunk = typeof data.data === "string" ? data.data : "";
    if (chunk && term && alive) term.write(chunk);
    const next = Number(data.next);
    if (Number.isFinite(next)) cursor = next;
    const isRunning = typeof data.running === "boolean"
      ? data.running
      : data.status === "running";
    if (isRunning) setStatusRunning();
    else setStatusExited(data.exit_code);
  }

  async function pollOnce() {
    pollTimer = 0;
    if (!alive || !sessionId) return;
    const sid = sessionId;
    try {
      const data = await request(
        `${API}/terminal?id=${encodeURIComponent(sid)}&after=${cursor}&wait=1`,
      );
      if (!alive || sid !== sessionId) return;
      applyChunk(data);
      if (alive && sid === sessionId && running) schedulePoll(0);
    } catch (err) {
      if (!alive || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else {
        toastOnce(errorText(err));
        if (running) schedulePoll(POLL_RETRY);
      }
    }
  }

  async function hydrate() {
    if (!alive || !sessionId) return;
    const sid = sessionId;
    try {
      const data = await request(
        `${API}/terminal?id=${encodeURIComponent(sid)}&after=0`,
      );
      if (!alive || sid !== sessionId) return;
      applyChunk(data);
      if (alive && sid === sessionId && running) schedulePoll(0);
    } catch (err) {
      if (!alive || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else {
        toastOnce(errorText(err));
        schedulePoll(POLL_RETRY);
      }
    }
  }

  async function refreshMode(sid) {
    // /sessions e opcional: so serve para recuperar o modo (pty/pipe) de uma
    // sessao que ja existia quando o canvas foi recarregado.
    try {
      const data = await request(`${API}/sessions`);
      if (!alive || sid !== sessionId) return;
      const list = Array.isArray(data) ? data
        : data && Array.isArray(data.sessions) ? data.sessions : [];
      const found = list.find((item) => item && item.id === sid);
      if (found && found.mode === "pipe") mode = "pipe";
    } catch {
      /* endpoint opcional */
    }
  }

  function loseSession(sid) {
    if (sid != null && sid !== sessionId) return;
    clearPoll();
    sessionId = null;
    cursor = 0;
    mode = "pty";
    exitCode = null;
    lastSent = null;
    setStatusIdle();
    if (!alive) return;
    api.update({ session: null }, { rerender: false });
    showOverlay("Sessão encerrada");
    if (term) term.write("\r\n\x1b[38;5;245m[sessão encerrada]\x1b[0m\r\n");
    toastOnce("Sessão encerrada (o servidor pode ter reiniciado).");
    updateButtons();
  }

  // -- acoes ---------------------------------------------------------------

  async function beginSession() {
    if (!term) throw new Error("O terminal ainda nao carregou.");
    const cwd = cwdInput.value.trim();
    const cols = termCols();
    const rows = termRows();
    const data = await request(`${API}/start`, {
      method: "POST",
      body: { cwd, cols, rows },
    });
    if (!alive || !term) {
      // O bloco foi destruido durante o start: a sessao recem-criada nao tem
      // mais dono no documento; encerra para nao ficar orfa no servidor.
      const fresh = data && data.session && data.session.id;
      if (fresh && !alive) {
        request(`${API}/stop`, { method: "POST", body: { id: fresh } }).catch(() => {});
      }
      return;
    }
    const session = data && data.session;
    if (!session || typeof session.id !== "string" || !session.id) {
      throw new Error("Resposta invalida do servidor.");
    }

    clearPoll();
    sessionId = session.id;
    cursor = 0;
    mode = session.mode === "pipe" ? "pipe" : "pty";
    running = session.running !== false;
    exitCode = session.exit_code == null ? null : session.exit_code;
    lastSent = {
      cols: clampInt(session.cols, 2, cols),
      rows: clampInt(session.rows, 1, rows),
    };

    if (term.reset) term.reset();
    else term.clear();
    hideOverlay();
    applySession(session);
    api.update({ session: sessionId }, { rerender: false });
    updateButtons();
    schedulePoll(0);
    term.focus();
  }

  async function stopSessionQuiet() {
    if (!sessionId) return;
    const sid = sessionId;
    try {
      const data = await request(`${API}/stop`, { method: "POST", body: { id: sid } });
      if (!alive || sid !== sessionId) return;
      clearPoll();
      if (data && data.session) applySession(data.session);
      else setStatusExited(null);
    } catch (err) {
      if (!alive || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else toastOnce(errorText(err));
    }
  }

  async function start() {
    if (busy || !ready || !alive) return;
    busy = true;
    updateButtons();
    try {
      await beginSession();
    } catch (err) {
      if (alive) {
        toastOnce(errorText(err));
        if (!sessionId) {
          setStatusIdle();
          showOverlay("");
        }
      }
    } finally {
      busy = false;
      if (alive) updateButtons();
    }
  }

  async function restart() {
    if (busy || !ready || !alive) return;
    busy = true;
    updateButtons();
    try {
      await stopSessionQuiet();
      if (!alive) return;
      await beginSession();
    } catch (err) {
      if (alive) toastOnce(errorText(err));
    } finally {
      busy = false;
      if (alive) updateButtons();
    }
  }

  function clearScreen() {
    if (!term) return;
    term.clear();
    term.focus();
  }

  // -- eventos -------------------------------------------------------------

  cwdInput.addEventListener("input", () => {
    payload.cwd = cwdInput.value.slice(0, 4000);
    api.update({ cwd: payload.cwd }, { rerender: false });
  });

  cwdInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      start();
    }
  });

  openBtn.addEventListener("click", start);
  restartBtn.addEventListener("click", restart);
  clearBtn.addEventListener("click", clearScreen);

  // O corpo nao arrasta o canvas; o arraste continua pelo cabecalho do bloco.
  root.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
  });

  // Clicar/soltar dentro do terminal seleciona o bloco e devolve o foco ao
  // xterm, sem deixar o canvas iniciar arraste ou selecao de area.
  xtermBox.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
    if (term && sessionId && e.button === 0) term.focus();
  });

  root.addEventListener("keydown", (e) => {
    // Atalhos do canvas (Delete, espaco, setas...) nao podem roubar teclas
    // enquanto o usuario digita no shell.
    e.stopPropagation();
  });

  // A roda dentro do terminal rola o buffer do xterm, nao da zoom no canvas.
  xtermBox.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  api.onCleanup(() => {
    alive = false;
    clearPoll();
    if (resizeTimer) {
      clearTimeout(resizeTimer);
      resizeTimer = 0;
    }
    if (fitFrame) {
      cancelFrame(fitFrame);
      fitFrame = 0;
    }
    if (resizeObserver) {
      try { resizeObserver.disconnect(); } catch { /* best effort */ }
      resizeObserver = null;
    }
    if (term) {
      try { term.dispose(); } catch { /* best effort */ }
      term = null;
    }
    fitAddon = null;
    ready = false;
  });

  // Estado inicial antes do xterm carregar.
  if (sessionId) {
    hideOverlay();
    setStatusRunning();
  } else {
    showOverlay("");
    setStatusIdle();
  }
  updateButtons();

  ensureVendor()
    .then(() => {
      if (!alive) return;
      const TerminalCtor = window.Terminal;
      term = new TerminalCtor({
        cursorBlink: true,
        cursorStyle: "bar",
        cursorInactiveStyle: "outline",
        fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: 12.5,
        lineHeight: 1.25,
        letterSpacing: 0,
        scrollback: 2000,
        scrollOnUserInput: true,
        allowTransparency: false,
        convertEol: false,
        theme: TERM_THEME,
      });
      if (window.FitAddon && window.FitAddon.FitAddon) {
        fitAddon = new window.FitAddon.FitAddon();
        if (term.loadAddon) term.loadAddon(fitAddon);
      }
      term.open(xtermMount);
      ready = true;
      wireTerminal();
      updateButtons();

      if (sessionId) {
        // Reconstrucao: replay do buffer do servidor e depois long-poll.
        const sid = sessionId;
        refreshMode(sid);
        hydrate();
      } else {
        showOverlay("");
      }
    })
    .catch((err) => {
      if (!alive) return;
      ready = false;
      overlay.hidden = false;
      overlayMsg.textContent = "Terminal indisponível";
      overlayMsg.hidden = false;
      openBtn.disabled = true;
      updateButtons();
      api.toast(errorText(err));
    });

  return root;
}

function onRemove(element) {
  const payload = normalize(payloadOf(element));
  if (!payload.session) return;
  // Sem esperar: o bloco pode ser excluido com o request ainda em voo.
  request(`${API}/stop`, {
    method: "POST",
    body: { id: payload.session },
  }).catch(() => {});
}

window.__easyworkCanvasExt = window.__easyworkCanvasExt || {};
window.__easyworkCanvasExt["terminal"] = {
  label: "Terminal",
  color: "#3ccf91",
  icon: "terminal",
  w: 560,
  h: 380,
  defaults: () => ({ cwd: "", session: null }),
  normalize,
  build,
  inspector: () => null,
  onRemove,
};
