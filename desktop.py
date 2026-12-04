"""Inicializador do EasyWork como aplicativo desktop.

Reaproveita o mesmo servidor HTTP local e a mesma UI: sobe o servidor em
127.0.0.1 e abre a interface numa janela nativa (pywebview). Se o webview
nao estiver disponivel, abre uma janela do Chrome/Edge em modo aplicativo;
em ultimo caso, o navegador padrao.

Uso:
    python desktop.py                 # janela nativa
    python desktop.py --browser       # forca a janela do navegador
    python desktop.py --no-window     # so o servidor (debug)
    python desktop.py --selftest      # sobe, valida as rotas e sai (CI)
    python desktop.py --port 9000
"""

from __future__ import annotations

import argparse
import http.client
import logging
import multiprocessing
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlsplit
import webbrowser
from pathlib import Path

APP_NAME = "EasyWork"
DEFAULT_PORT = 8787
WINDOW_SIZE = (1280, 860)


def _bootstrap() -> None:
    """Permite rodar direto do checkout, sem instalar o pacote."""
    if getattr(sys, "frozen", False):
        return
    root = Path(__file__).resolve().parent
    server = str(root / "server")
    if server not in sys.path:
        sys.path.insert(0, server)


_bootstrap()

from easywork.app import Core, create_server  # noqa: E402

log = logging.getLogger("easywork.desktop")
_stop = threading.Event()


def _home() -> Path:
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def setup_logging(verbose: bool = False) -> None:
    handlers: list[logging.Handler] = []
    if sys.stdout and sys.stdout.isatty():
        handlers.append(logging.StreamHandler(sys.stdout))
    log_path = _home() / "desktop.log"
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        handlers.append(logging.FileHandler(log_path, encoding="utf-8"))
        # App windowed (console=False) chega sem stdout/stderr; sem isso, o
        # http.server quebra ao logar e fecha a conexao sem resposta.
        if sys.stdout is None or sys.stderr is None:
            stream = open(log_path, "a", encoding="utf-8", buffering=1)
            if sys.stdout is None:
                sys.stdout = stream
            if sys.stderr is None:
                sys.stderr = stream
    except OSError:
        pass
    logging.basicConfig(
        level=logging.DEBUG if verbose else logging.INFO,
        format="%(asctime)s %(levelname)s %(message)s",
        handlers=handlers or [logging.NullHandler()],
    )


def _http_get(url: str, path: str, timeout: float = 2.0) -> tuple[int, bytes]:
    """GET direto em 127.0.0.1 (sem passar por proxy do ambiente)."""
    parts = urlsplit(url)
    conn = http.client.HTTPConnection(parts.hostname or "127.0.0.1", parts.port, timeout=timeout)
    try:
        conn.request("GET", path)
        res = conn.getresponse()
        return res.status, res.read()
    finally:
        conn.close()


def _wait_ready(url: str, timeout: float = 60.0) -> None:
    deadline = time.monotonic() + timeout
    last: Exception | None = None
    while time.monotonic() < deadline:
        try:
            status, _ = _http_get(url, "/api/modules")
            if status == 200:
                return
        except Exception as exc:  # conexao recusada, timeout, etc.
            last = exc
        time.sleep(0.2)
    raise RuntimeError(f"o servidor local nao respondeu em {url}: {last!r}")


def start_server(port: int) -> tuple[object, str]:
    """Sobe o servidor em 127.0.0.1 e devolve (servidor, url)."""
    log.info("carregando o nucleo...")
    core = Core()
    log.info("nucleo carregado")
    try:
        srv = create_server(core, port)
    except OSError as exc:
        if port == 0:
            raise
        log.warning("porta %s indisponivel (%s); escolhendo uma livre", port, exc)
        srv = create_server(core, 0)
    thread = threading.Thread(target=srv.serve_forever, name="easywork-http", daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{srv.server_address[1]}"
    log.info("aguardando o servidor em %s", url)
    _wait_ready(url)
    log.info("servidor local em %s", url)
    return srv, url


def webview_backend() -> str:
    """Backend de janela disponivel neste build (informativo/CI)."""
    try:
        import webview  # noqa: F401
    except Exception:
        return "browser"
    if os.name == "nt":
        try:
            import clr  # noqa: F401
            import webview.platforms.winforms  # noqa: F401
        except Exception:
            return "browser"
        return "winforms"
    try:
        from qtpy.QtWebEngineWidgets import QWebEngineView  # noqa: F401
        return "qt"
    except Exception:
        pass
    try:
        import gi  # noqa: F401
        from gi.repository import WebKit2  # noqa: F401
    except Exception:
        return "browser"
    return "gtk"


def selftest(url: str) -> int:
    """Valida as rotas principais sem abrir janela (usado no CI)."""
    checks = ("/", "/api/modules", "/web/core.js")
    for path in checks:
        status, body = _http_get(url, path, timeout=5.0)
        if status != 200 or not body:
            print(f"selftest: {path} falhou ({status})", flush=True)
            return 1
    print(f"webview: {webview_backend()}", flush=True)
    print(f"selftest ok: {url}", flush=True)
    return 0


def _chromium_candidates() -> list[str]:
    if os.name == "nt":
        roots = [os.environ.get("ProgramFiles", r"C:\Program Files"),
                 os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"),
                 os.environ.get("LOCALAPPDATA", "")]
        rels = [
            r"Microsoft\Edge\Application\msedge.exe",
            r"Google\Chrome\Application\chrome.exe",
            r"Chromium\Application\chrome.exe",
            r"BraveSoftware\Brave-Browser\Application\brave.exe",
        ]
        return [str(Path(root) / rel) for root in roots if root for rel in rels]
    names = [
        "google-chrome", "google-chrome-stable", "chromium", "chromium-browser",
        "microsoft-edge", "microsoft-edge-stable", "brave-browser", "vivaldi",
    ]
    return [path for name in names if (path := shutil.which(name))]


def _browser_profile_dir() -> str:
    path = _home() / "browser-profile"
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError:
        return tempfile.mkdtemp(prefix="easywork-browser-")
    return str(path)


def open_in_browser(url: str) -> None:
    """Abre a UI numa janela sem abas e espera ela fechar."""
    profile = _browser_profile_dir()
    args = [
        f"--app={url}",
        f"--window-size={WINDOW_SIZE[0]},{WINDOW_SIZE[1]}",
        f"--user-data-dir={profile}",
        "--no-first-run",
        "--no-default-browser-check",
    ]
    if os.name != "nt":
        args.append("--class=EasyWork")
    for exe in _chromium_candidates():
        if not Path(exe).exists():
            continue
        try:
            log.info("abrindo janela do navegador com %s", exe)
            proc = subprocess.Popen([exe, *args])
            proc.wait()
            return
        except OSError:
            log.warning("nao consegui abrir %s", exe)
    log.info("nenhum Chrome/Edge encontrado; abrindo o navegador padrao")
    webbrowser.open(url)
    while not _stop.wait(0.5):
        pass


def run_window(url: str, force_browser: bool = False) -> None:
    if force_browser:
        open_in_browser(url)
        return
    try:
        import webview  # type: ignore[import-not-found]

        log.info("abrindo janela nativa (pywebview)")
        webview.create_window(
            APP_NAME,
            url,
            width=WINDOW_SIZE[0],
            height=WINDOW_SIZE[1],
            min_size=(960, 600),
            background_color="#1e1f22",
        )
        webview.start()
        return
    except Exception:  # sem backend grafico, sem DISPLAY, etc.
        log.exception("pywebview indisponivel; usando o navegador")
    open_in_browser(url)


def _install_signals() -> None:
    def handler(signum, _frame):  # noqa: ANN001
        log.info("sinal %s recebido; encerrando", signum)
        _stop.set()

    for name in ("SIGINT", "SIGTERM"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, handler)
            except (ValueError, OSError):
                pass


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="easywork", description="EasyWork desktop")
    parser.add_argument("--port", type=int, default=int(os.environ.get("EASYWORK_PORT", DEFAULT_PORT)))
    parser.add_argument("--browser", action="store_true", help="abre numa janela do Chrome/Edge")
    parser.add_argument("--no-window", action="store_true", help="sobe so o servidor (debug)")
    parser.add_argument("--selftest", action="store_true", help="valida as rotas e sai")
    parser.add_argument("--verbose", action="store_true")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    setup_logging(args.verbose)
    multiprocessing.freeze_support()
    _install_signals()

    srv = None
    try:
        srv, url = start_server(args.port)
        print(url, flush=True)
        if args.selftest:
            return selftest(url)
        if args.no_window:
            log.info("servindo em %s (Ctrl+C para sair)", url)
            while not _stop.wait(0.5):
                pass
            return 0
        run_window(url, force_browser=args.browser)
        return 0
    except Exception:
        log.exception("falha ao iniciar o EasyWork")
        return 1
    finally:
        if srv is not None:
            srv.shutdown()
            srv.server_close()


if __name__ == "__main__":
    raise SystemExit(main())
