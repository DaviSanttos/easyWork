// Orquestrator: terminal interativo dentro do canvas.
//
// O canvas desenha o cabecalho e a borda; este script entrega apenas o corpo do
// bloco. A sessao (shell, PTY, buffer) vive no backend em /api/m/orquestrator;
// o payload guarda somente o id da sessao. O xterm.js e vendorizado e carregado
// uma unica vez, sem CDN em runtime (a CSP da aplicacao e 'self').
//
// A superficie e minima: so o xterm, um ponto de status e um menu de contexto
// (botao direito). Expandir abre um segundo xterm ligado a mesma sessao.

import { h, api as request, copyText } from "/web/ui.js";

const API = "/api/m/orquestrator";
const CSS_HREF = "/modules/orquestrator/ui/global.css";
const VENDOR = "/modules/orquestrator/ui/vendor/";
const XTERM_JS = `${VENDOR}xterm.js`;
const XTERM_CSS = `${VENDOR}xterm.css`;
const FIT_JS = `${VENDOR}xterm-addon-fit.js`;
const FIT_DEBOUNCE = 150;
const POLL_RETRY = 900;
const MENU_EDGE = 8;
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

function terminalOptions() {
  return {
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
  };
}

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
    // cwd continua no payload por compatibilidade; a interface nao o edita mais
    // e a sessao sempre abre no home.
    cwd: String(p.cwd == null ? "" : p.cwd).slice(0, 4000),
    session: typeof p.session === "string" && p.session ? p.session : null,
  };
}

function errorText(err) {
  if (err && typeof err.message === "string" && err.message) return err.message;
  return "Nao foi possivel falar com o servidor.";
}

function clampInt(value, min, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.floor(n)) : fallback;
}

function closeTo(term, layout) {
  if (!term) return false;
  const cols = clampInt(term.cols, 2, 80);
  const rows = clampInt(term.rows, 1, 24);
  return !!layout && layout.cols === cols && layout.rows === rows;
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
  let menuEl = null;
  let menuCleanup = null;
  let expanded = null;

  // -- corpo ---------------------------------------------------------------

  const statusDot = h("span", {
    class: "orc-status is-idle",
    role: "img",
    title: "Terminal parado",
    "aria-label": "Terminal parado",
  });

  const overlayText = h("p", { class: "orc-overlay-text" }, "Clique para ativar");
  const overlay = h("div", {
    class: "orc-overlay",
    role: "button",
    tabindex: "0",
    "aria-label": "Clique para ativar o terminal",
  }, overlayText);

  const xtermMount = h("div", { class: "orc-xterm-mount" });
  const xtermHost = h("div", { class: "orc-xterm-host" }, xtermMount);
  const xtermBox = h("div", { class: "orc-xterm" }, xtermHost, overlay, statusDot);
  const root = h("div", { class: "cv-ext-terminal orc-term" }, xtermBox);

  // -- status --------------------------------------------------------------

  function setDot(kind, label) {
    statusDot.className = `orc-status is-${kind}`;
    statusDot.title = label;
    statusDot.setAttribute("aria-label", label);
  }

  function setStatusIdle() {
    running = false;
    exitCode = null;
    setDot("idle", "Terminal parado");
  }

  function setStatusRunning() {
    running = true;
    exitCode = null;
    setDot("running", "Shell em execucao");
  }

  function setStatusExited(code) {
    running = false;
    exitCode = code == null ? null : Number(code);
    const failed = Number.isFinite(exitCode) && exitCode !== 0;
    if (failed) setDot("failed", `Sessao encerrada com erro (codigo ${exitCode})`);
    else if (exitCode == null) setDot("exited", "Sessao encerrada");
    else setDot("exited", `Sessao encerrada (codigo ${exitCode})`);
  }

  function applySession(session) {
    if (!session || typeof session !== "object") return;
    const isRunning = session.running === true
      || (session.running == null && session.status === "running");
    if (isRunning) setStatusRunning();
    else setStatusExited(session.exit_code);
  }

  function toastOnce(message) {
    if (!message || message === lastToast) return;
    lastToast = message;
    api.toast(message);
  }

  function showOverlay(message = "Clique para ativar", interactive = true) {
    overlayText.textContent = message;
    overlay.hidden = false;
    overlay.classList.toggle("is-static", !interactive);
    if (interactive) {
      overlay.setAttribute("role", "button");
      overlay.setAttribute("tabindex", "0");
      overlay.setAttribute("aria-label", message);
    } else {
      overlay.removeAttribute("role");
      overlay.removeAttribute("tabindex");
      overlay.removeAttribute("aria-label");
    }
  }

  function hideOverlay() {
    overlay.hidden = true;
  }

  // -- xterm ---------------------------------------------------------------

  function termCols(view = term) {
    return clampInt(view && view.cols, 2, 80);
  }

  function termRows(view = term) {
    return clampInt(view && view.rows, 1, 24);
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
    resizeTimer = setTimeout(() => {
      resizeTimer = 0;
      sendResizeDims(termCols(), termRows());
    }, FIT_DEBOUNCE);
  }

  async function sendResizeDims(cols, rows) {
    if (!alive || !sessionId || !running) return;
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

  function echoPipe(data, target = term) {
    // O modo pipe (Windows sem PTY) nao ecoa; o eco local mantem a digitacao
    // visivel. Sequencias de controle/escape nao sao impressas.
    if (!data || !target || data.includes("\x1b")) return;
    let out = "";
    for (const ch of data) {
      if (ch === "\r" || ch === "\n") out += "\r\n";
      else if (ch === "\x7f" || ch === "\b") out += "\b \b";
      else if (ch === "\x03") out += "^C\r\n";
      else if (ch === "\x04") out += "^D\r\n";
      else if (ch >= " " && ch !== "\x7f") out += ch;
    }
    if (out) target.write(out);
  }

  function sendInput(data, target = term) {
    if (!alive || !sessionId || !running || !data) return;
    if (mode === "pipe") echoPipe(data, target);
    const sid = sessionId;
    request(`${API}/input`, { method: "POST", body: { id: sid, data } })
      .catch((err) => {
        if (!alive || sid !== sessionId) return;
        if (err && err.status === 404) loseSession(sid);
        else toastOnce(errorText(err));
      });
  }

  function wireTerminal() {
    term.onData((data) => sendInput(data, term));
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
    closeMenu();
    closeExpanded();
    clearPoll();
    sessionId = null;
    cursor = 0;
    mode = "pty";
    exitCode = null;
    lastSent = null;
    setStatusIdle();
    if (!alive) return;
    api.update({ session: null }, { rerender: false });
    showOverlay("Clique para ativar", true);
    if (term) term.write("\r\n\x1b[38;5;245m[sessão encerrada]\x1b[0m\r\n");
    toastOnce("Sessão encerrada (o servidor pode ter reiniciado).");
  }

  // -- acoes ---------------------------------------------------------------

  async function beginSession() {
    if (!term) throw new Error("O terminal ainda nao carregou.");
    const cols = termCols();
    const rows = termRows();
    const data = await request(`${API}/start`, {
      method: "POST",
      // cwd vazio = home. O campo antigo nao existe mais na interface.
      body: { cwd: "", cols, rows },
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
    if (busy || !ready || !alive || running) return;
    busy = true;
    showOverlay("Ativando…", false);
    try {
      await beginSession();
    } catch (err) {
      if (alive) {
        toastOnce(errorText(err));
        if (!running) {
          setStatusIdle();
          showOverlay("Clique para ativar", true);
        }
      }
    } finally {
      busy = false;
    }
  }

  async function deactivate() {
    if (busy || !alive || !sessionId) return;
    closeExpanded();
    closeMenu();
    busy = true;
    const sid = sessionId;
    try {
      await request(`${API}/stop`, { method: "POST", body: { id: sid } });
      if (!alive || sid !== sessionId) return;
      clearPoll();
      sessionId = null;
      cursor = 0;
      mode = "pty";
      exitCode = null;
      lastSent = null;
      setStatusIdle();
      api.update({ session: null }, { rerender: false });
      showOverlay("Clique para ativar", true);
    } catch (err) {
      if (!alive || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else toastOnce(errorText(err));
    } finally {
      busy = false;
    }
  }

  async function restart() {
    if (busy || !ready || !alive) return;
    closeExpanded();
    busy = true;
    try {
      await stopSessionQuiet();
      if (!alive) return;
      await beginSession();
    } catch (err) {
      if (alive) toastOnce(errorText(err));
    } finally {
      busy = false;
    }
  }

  function clearScreen() {
    if (term) {
      term.clear();
      term.focus();
    }
    if (expanded && expanded.term) expanded.term.clear();
  }

  function selectionText() {
    const candidates = expanded && expanded.term ? [expanded.term, term] : [term];
    for (const candidate of candidates) {
      if (!candidate || typeof candidate.getSelection !== "function") continue;
      try {
        const text = candidate.getSelection();
        if (text) return text;
      } catch {
        /* terminal pode estar em transicao */
      }
    }
    return "";
  }

  async function copySelection() {
    const text = selectionText();
    if (!text) return;
    const ok = await copyText(text);
    if (alive && !ok) toastOnce("Não foi possível copiar.");
  }

  async function pasteClipboard() {
    if (!alive || !sessionId || !running) return;
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.readText !== "function") {
        throw new Error("Clipboard indisponível.");
      }
      const text = await navigator.clipboard.readText();
      if (!alive || !running) return;
      if (text) sendInput(text, expanded && expanded.term ? expanded.term : term);
      if (term) term.focus();
    } catch (err) {
      if (alive) toastOnce(errorText(err));
    }
  }

  function closeBlock() {
    closeMenu();
    closeExpanded();
    if (api && typeof api.remove === "function") api.remove();
    else toastOnce("Não foi possível fechar o bloco.");
  }

  // -- menu de contexto ----------------------------------------------------

  function menuItem(label, opts, onSelect) {
    const options = opts || {};
    return h("button", {
      class: `orc-menu-item${options.danger ? " is-danger" : ""}`,
      type: "button",
      role: "menuitem",
      disabled: !!options.disabled,
      "aria-disabled": options.disabled ? "true" : null,
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (options.disabled) return;
        closeMenu();
        onSelect();
      },
    }, label);
  }

  function menuSeparator() {
    return h("div", { class: "orc-menu-sep", role: "separator" });
  }

  function placeMenu(x, y) {
    if (!menuEl) return;
    const rect = menuEl.getBoundingClientRect ? menuEl.getBoundingClientRect() : null;
    const width = rect ? rect.width : 0;
    const height = rect ? rect.height : 0;
    const vw = window.innerWidth || (document.documentElement && document.documentElement.clientWidth) || 0;
    const vh = window.innerHeight || (document.documentElement && document.documentElement.clientHeight) || 0;
    let left = x;
    let top = y;
    if (vw && left + width > vw - MENU_EDGE) left = x - width;
    if (vh && top + height > vh - MENU_EDGE) top = y - height;
    left = Math.max(MENU_EDGE, left);
    top = Math.max(MENU_EDGE, top);
    menuEl.style.left = `${Math.round(left)}px`;
    menuEl.style.top = `${Math.round(top)}px`;
  }

  function closeMenu() {
    if (menuCleanup) {
      menuCleanup();
      menuCleanup = null;
    }
    if (menuEl) {
      menuEl.remove();
      menuEl = null;
    }
  }

  function openMenu(x, y) {
    if (!alive) return;
    closeMenu();
    const hasSelection = !!selectionText();
    const canStart = ready && !busy;
    const canStop = !!sessionId && !busy;
    const canReload = ready && !busy && !!sessionId;
    const canExpand = ready && !busy && !!sessionId && running;
    const canInput = !!sessionId && running;

    const items = [
      running
        ? menuItem("Desativar", { disabled: !canStop }, deactivate)
        : menuItem("Ativar terminal", { disabled: !canStart }, start),
      menuItem("Recarregar", { disabled: !canReload }, restart),
      menuItem(expanded ? "Restaurar" : "Expandir", {
        disabled: expanded ? false : !canExpand,
      }, () => {
        if (expanded) closeExpanded();
        else openExpanded();
      }),
      menuItem("Limpar", { disabled: !term }, clearScreen),
      menuItem("Copiar", { disabled: !hasSelection }, copySelection),
      menuItem("Colar", { disabled: !canInput }, pasteClipboard),
      menuSeparator(),
      menuItem("Fechar", { danger: true }, closeBlock),
    ];

    const menu = h("div", {
      class: "orc-menu",
      role: "menu",
      "aria-label": "Ações do terminal",
      tabindex: "-1",
    }, items);
    menu.style.left = "0px";
    menu.style.top = "0px";
    // Teclado/ponteiro/roda do menu nao chegam aos atalhos do canvas.
    menu.addEventListener("keydown", (e) => e.stopPropagation());
    menu.addEventListener("pointerdown", (e) => e.stopPropagation());
    menu.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
    document.body.append(menu);
    menuEl = menu;
    placeMenu(Number.isFinite(x) ? x : 0, Number.isFinite(y) ? y : 0);

    const onPointerDown = (e) => {
      if (!menuEl || !e || !menuEl.contains(e.target)) closeMenu();
    };
    const onKeyDown = (e) => {
      if (!e || e.key !== "Escape") return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu();
    };
    const onScroll = () => closeMenu();
    const onResize = () => closeMenu();

    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);

    menuCleanup = () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
    };

    try { menu.focus({ preventScroll: true }); } catch { /* foco opcional */ }
  }

  // -- expandir ------------------------------------------------------------

  function closeExpanded() {
    const view = expanded;
    if (!view) return;
    expanded = null;
    if (view.pollTimer) {
      clearTimeout(view.pollTimer);
      view.pollTimer = 0;
    }
    if (view.resizeTimer) {
      clearTimeout(view.resizeTimer);
      view.resizeTimer = 0;
    }
    if (view.fitFrame) {
      cancelFrame(view.fitFrame);
      view.fitFrame = 0;
    }
    if (view.observer) {
      try { view.observer.disconnect(); } catch { /* best effort */ }
      view.observer = null;
    }
    if (view.onKey) {
      document.removeEventListener("keydown", view.onKey, true);
      view.onKey = null;
    }
    if (view.term) {
      try { view.term.dispose(); } catch { /* best effort */ }
      view.term = null;
    }
    view.fit = null;
    if (view.root && view.root.remove) view.root.remove();
    // O PTY estava no tamanho do painel; devolve o tamanho ao inline.
    scheduleFit();
  }

  function scheduleExpandedFit(view) {
    if (!alive || expanded !== view || view.fitFrame) return;
    view.fitFrame = nextFrame(() => {
      view.fitFrame = 0;
      if (!alive || expanded !== view) return;
      try {
        if (view.fit && typeof view.fit.fit === "function") view.fit.fit();
      } catch {
        /* painel oculto ou com dimensao zero */
      }
      scheduleExpandedResize(view);
    });
  }

  function scheduleExpandedResize(view) {
    if (!alive || !sessionId || !running || !view || expanded !== view) return;
    const cols = termCols(view.term);
    const rows = termRows(view.term);
    if (closeTo(view.term, lastSent)) return;
    if (view.resizeTimer) clearTimeout(view.resizeTimer);
    view.resizeTimer = setTimeout(() => {
      view.resizeTimer = 0;
      sendResizeDims(termCols(view.term), termRows(view.term));
    }, FIT_DEBOUNCE);
  }

  function applyExpandedChunk(view, data) {
    if (!alive || !view || expanded !== view || !data || typeof data !== "object") return;
    const chunk = typeof data.data === "string" ? data.data : "";
    if (chunk && view.term) view.term.write(chunk);
    const next = Number(data.next);
    if (Number.isFinite(next)) view.cursor = next;
    const isRunning = typeof data.running === "boolean"
      ? data.running
      : data.status === "running";
    if (isRunning) setStatusRunning();
    else setStatusExited(data.exit_code);
  }

  function scheduleExpandedPoll(view, delay = 0) {
    if (!alive || !sessionId || !view || expanded !== view) return;
    if (view.pollTimer) clearTimeout(view.pollTimer);
    view.pollTimer = setTimeout(() => pollExpanded(view), delay);
  }

  async function pollExpanded(view) {
    view.pollTimer = 0;
    if (!alive || !sessionId || expanded !== view) return;
    const sid = sessionId;
    try {
      const data = await request(
        `${API}/terminal?id=${encodeURIComponent(sid)}&after=${view.cursor}&wait=1`,
      );
      if (!alive || expanded !== view || sid !== sessionId) return;
      applyExpandedChunk(view, data);
      if (alive && expanded === view && sid === sessionId && running) {
        scheduleExpandedPoll(view, 0);
      }
    } catch (err) {
      if (!alive || expanded !== view || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else {
        toastOnce(errorText(err));
        if (running) scheduleExpandedPoll(view, POLL_RETRY);
      }
    }
  }

  async function hydrateExpanded(view) {
    if (!alive || !sessionId || expanded !== view) return;
    const sid = sessionId;
    try {
      const data = await request(
        `${API}/terminal?id=${encodeURIComponent(sid)}&after=0`,
      );
      if (!alive || expanded !== view || sid !== sessionId) return;
      applyExpandedChunk(view, data);
      if (alive && expanded === view && sid === sessionId && running) {
        scheduleExpandedPoll(view, 0);
      }
    } catch (err) {
      if (!alive || expanded !== view || sid !== sessionId) return;
      if (err && err.status === 404) loseSession(sid);
      else {
        toastOnce(errorText(err));
        scheduleExpandedPoll(view, POLL_RETRY);
      }
    }
  }

  function openExpanded() {
    if (!alive || expanded || !sessionId || !running || !ready) return;
    if (!window.Terminal) {
      toastOnce("O terminal ainda nao carregou.");
      return;
    }

    const mount = h("div", { class: "orc-expand-mount" });
    const title = h("span", { class: "orc-expand-title" }, "Terminal");
    const closeBtn = h("button", {
      class: "orc-expand-close",
      type: "button",
      title: "Restaurar",
      "aria-label": "Restaurar terminal",
      onclick: (e) => {
        e.preventDefault();
        e.stopPropagation();
        closeExpanded();
      },
    }, "×");
    const head = h("div", { class: "orc-expand-head" }, title, closeBtn);
    const panelBody = h("div", { class: "orc-expand-body" }, mount);
    const panel = h("div", { class: "orc-expand-panel" }, head, panelBody);
    const panelRoot = h("div", {
      class: "orc-expand",
      role: "dialog",
      "aria-modal": "true",
      "aria-label": "Terminal expandido",
      tabindex: "-1",
    }, panel);

    panelRoot.addEventListener("click", (e) => {
      if (e.target === panelRoot) closeExpanded();
    });
    panelRoot.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      e.stopPropagation();
      openMenu(e.clientX, e.clientY);
    });
    // O painel cobre o canvas: teclado, ponteiro e roda pertencem ao xterm,
    // nao aos atalhos/zoom do canvas.
    panelRoot.addEventListener("keydown", (e) => e.stopPropagation());
    panelRoot.addEventListener("pointerdown", (e) => e.stopPropagation());
    panelRoot.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

    document.body.append(panelRoot);

    const view = {
      root: panelRoot,
      term: null,
      fit: null,
      cursor: 0,
      pollTimer: 0,
      resizeTimer: 0,
      fitFrame: 0,
      observer: null,
      onKey: null,
    };
    expanded = view;

    try {
      view.term = new window.Terminal(terminalOptions());
      if (window.FitAddon && window.FitAddon.FitAddon) {
        view.fit = new window.FitAddon.FitAddon();
        if (view.term.loadAddon) view.term.loadAddon(view.fit);
      }
      view.term.open(mount);
      view.term.onData((data) => sendInput(data, view.term));
    } catch (err) {
      closeExpanded();
      toastOnce(errorText(err));
      return;
    }

    if (typeof ResizeObserver === "function") {
      view.observer = new ResizeObserver(() => scheduleExpandedFit(view));
      view.observer.observe(mount);
    }
    view.onKey = (e) => {
      if (!e || e.key !== "Escape" || menuEl) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeExpanded();
    };
    document.addEventListener("keydown", view.onKey, true);

    scheduleExpandedFit(view);
    try { view.term.focus(); } catch { /* foco opcional */ }
    hydrateExpanded(view);
  }

  // -- eventos -------------------------------------------------------------

  overlay.addEventListener("click", () => {
    if (!ready || busy || running || !alive) return;
    start();
  });

  overlay.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    if (e.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    if (!ready || busy || running || !alive) return;
    start();
  });

  // O corpo nao arrasta o canvas; o arraste continua pelo cabecalho do bloco.
  root.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
    // Um clique fora do menu fecha o menu; o proprio menu nao esta no root.
  });

  // Clicar/soltar dentro do terminal seleciona o bloco e devolve o foco ao
  // xterm, sem deixar o canvas iniciar arraste ou selecao de area.
  xtermBox.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    api.select();
    if (term && sessionId && e.button === 0) term.focus();
  });

  // Botao direito em qualquer ponto do bloco (inclusive sobre o xterm) abre o
  // menu proprio. Nao limpamos a selecao: o Copiar ainda consegue le-la.
  root.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    e.stopPropagation();
    openMenu(e.clientX, e.clientY);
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
    closeMenu();
    closeExpanded();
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
    showOverlay("Clique para ativar", true);
    setStatusIdle();
  }

  ensureVendor()
    .then(() => {
      if (!alive) return;
      const TerminalCtor = window.Terminal;
      term = new TerminalCtor(terminalOptions());
      if (window.FitAddon && window.FitAddon.FitAddon) {
        fitAddon = new window.FitAddon.FitAddon();
        if (term.loadAddon) term.loadAddon(fitAddon);
      }
      term.open(xtermMount);
      ready = true;
      wireTerminal();

      if (sessionId) {
        // Reconstrucao: replay do buffer do servidor e depois long-poll.
        const sid = sessionId;
        refreshMode(sid);
        hydrate();
      } else {
        showOverlay("Clique para ativar", true);
      }
    })
    .catch((err) => {
      if (!alive) return;
      ready = false;
      showOverlay("Terminal indisponível", false);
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
