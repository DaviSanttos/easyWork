"""Backend do modulo Orquestrator: terminais interativos para blocos do canvas.

Cada bloco de terminal guarda apenas o id da sessao no documento do canvas. A
sessao vive na memoria deste processo: um shell persistente (PTY no Linux,
ConPTY no Windows ou pipe como fallback), buffer de texto e arquivo de log.

Rotas (todas sob /api/m/orquestrator):
- POST /start      {cwd?, cols?, rows?}  abre um shell interativo
- POST /input      {id, data}             envia texto para o terminal
- POST /resize     {id, cols, rows}       redimensiona o terminal
- POST /stop       {id}                   encerra a sessao
- GET  /terminal   ?id=...&after=...&wait=1  le o buffer por offset de caracteres
- GET  /sessions                          sessoes desta execucao

Logs:
- ~/.easywork/orquestrator/<id>.log  (diretorio 0700, arquivo 0600)
"""

from __future__ import annotations

import codecs
import os
import shutil
import signal
import struct
import subprocess
import sys
import threading
import time
import uuid
from pathlib import Path
from typing import Any, TextIO

from easywork import paths
from easywork.app import Route

MAX_BUFFER = 200_000
MAX_INPUT = 4_000
KILL_GRACE = 3.0
POLL_WAIT = 1.0
STOP_WAIT = 2.0
DEFAULT_COLS = 80
DEFAULT_ROWS = 24
MIN_COLS, MAX_COLS = 20, 400
MIN_ROWS, MAX_ROWS = 5, 200

SESSION_FIELDS = (
    "id", "status", "pid", "shell", "mode",
    "started_at", "exit_code", "cols", "rows",
)

IS_WINDOWS = sys.platform == "win32"

if IS_WINDOWS:
    try:
        from winpty import PtyProcess  # type: ignore[import-not-found]
    except ImportError:  # pragma: no cover - depende do Windows
        PtyProcess = None  # type: ignore[assignment]
else:  # pragma: no cover - importado apenas no POSIX
    import fcntl
    import pty
    import termios


def _new_id() -> str:
    return uuid.uuid4().hex[:8]


def _choose_shell() -> str:
    """Shell interativo do usuario, com fallbacks previsiveis."""
    candidate = os.environ.get("SHELL", "").strip()
    if candidate:
        name = os.path.basename(candidate)
        if name in ("bash", "zsh", "sh"):
            path = candidate if os.path.isabs(candidate) else shutil.which(candidate)
            if path and os.path.isfile(path) and os.access(path, os.X_OK):
                return path
    for path in ("/bin/bash", "/bin/sh"):
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    return "/bin/sh"


class _BufferState:
    """Buffer de texto com indices absolutos de caracteres.

    ``first`` e o indice do primeiro caractere ainda disponivel e ``next`` o
    total de caracteres ja produzidos pela sessao. Ao passar de MAX_BUFFER o
    inicio e descartado, mas o arquivo de log continua recebendo tudo.
    """

    __slots__ = ("text", "first", "decoder")

    def __init__(self) -> None:
        self.text = ""
        self.first = 0
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")

    @property
    def next(self) -> int:
        return self.first + len(self.text)

    def append(self, chunk: str) -> None:
        if not chunk:
            return
        self.text += chunk
        overflow = len(self.text) - MAX_BUFFER
        if overflow > 0:
            self.text = self.text[overflow:]
            self.first += overflow


class SessionManager:
    """Sessoes de terminal e processos de uma instalacao do EasyWork."""

    def __init__(self, api_error) -> None:
        self._api_error = api_error
        self._lock = threading.RLock()
        self._cond = threading.Condition(self._lock)
        self._sessions: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._winptys: dict[str, Any] = {}
        self._fds: dict[str, int] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._buffers: dict[str, _BufferState] = {}
        self._log_files: dict[str, TextIO] = {}
        self._stop_requested: set[str] = set()

    # -- erros e caminhos ------------------------------------------------

    def _fail(self, status: int, code: str, message: str) -> None:
        raise self._api_error(status, code, message)

    def _base_dir(self) -> Path:
        return paths.home() / "orquestrator"

    def _log_file(self, sid: str) -> Path:
        return self._base_dir() / f"{sid}.log"

    def _ensure_base_dir_locked(self) -> None:
        directory = self._base_dir()
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass

    # -- validacao -------------------------------------------------------

    def _clean_cwd(self, value: Any) -> str:
        if value is None or value == "":
            return str(Path.home())
        if not isinstance(value, str):
            self._fail(400, "invalid", "A pasta (cwd) precisa ser texto.")
        raw = value.strip()
        if not raw:
            return str(Path.home())
        expanded = os.path.expanduser(raw)
        if not os.path.isabs(expanded):
            self._fail(400, "invalid", "A pasta (cwd) precisa ser um caminho absoluto.")
        try:
            real = os.path.realpath(expanded)
        except (OSError, ValueError):
            self._fail(400, "invalid", "A pasta (cwd) e invalida.")
        if not os.path.isdir(real):
            self._fail(400, "invalid", "A pasta (cwd) nao existe ou nao e um diretorio.")
        return real

    def _clean_dimension(self, value: Any, default: int | None, low: int, high: int,
                         name: str) -> int | None:
        if value is None:
            return default
        if isinstance(value, bool) or not isinstance(value, int):
            self._fail(400, "invalid", f"{name} precisa ser um numero inteiro.")
        if not low <= value <= high:
            self._fail(400, "invalid", f"{name} precisa estar entre {low} e {high}.")
        return value

    def _clean_input(self, value: Any) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", "O texto de entrada precisa ser uma string.")
        if len(value) > MAX_INPUT:
            self._fail(
                400, "invalid",
                f"O texto de entrada pode ter no maximo {MAX_INPUT} caracteres.",
            )
        return value

    def _session_locked(self, sid: Any) -> dict[str, Any]:
        if not isinstance(sid, str) or not sid:
            self._fail(400, "invalid", "Informe o id da sessao.")
        session = self._sessions.get(sid)
        if session is None:
            self._fail(404, "not_found", "Sessao nao encontrada.")
        return session

    # -- buffer e log ----------------------------------------------------

    def _new_buffer_locked(self, sid: str) -> _BufferState:
        buffer = _BufferState()
        self._buffers[sid] = buffer
        return buffer

    def _open_log_locked(self, sid: str) -> None:
        self._ensure_base_dir_locked()
        path = self._log_file(sid)
        handle = open(path, "w", encoding="utf-8", buffering=1, newline="")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        previous = self._log_files.pop(sid, None)
        if previous is not None:
            try:
                previous.close()
            except OSError:
                pass
        self._log_files[sid] = handle

    def _append_locked(self, sid: str, text: str) -> None:
        if not text:
            return
        buffer = self._buffers.get(sid)
        if buffer is not None:
            buffer.append(text)
        handle = self._log_files.get(sid)
        if handle is not None:
            try:
                handle.write(text)
                handle.flush()
            except OSError:
                pass
        self._cond.notify_all()

    def _close_log_locked(self, sid: str) -> None:
        handle = self._log_files.pop(sid, None)
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass

    # -- estado ----------------------------------------------------------

    def _view(self, session: dict[str, Any]) -> dict[str, Any]:
        return {field: session.get(field) for field in SESSION_FIELDS}

    def _is_running_locked(self, sid: str, session: dict[str, Any]) -> bool:
        if session.get("status") != "running":
            return False
        proc = self._procs.get(sid)
        if proc is not None and proc.poll() is not None:
            return False
        pty = self._winptys.get(sid)
        if pty is not None:
            try:
                if not pty.isalive():
                    return False
            except OSError:
                return False
        return True

    def _finalize_locked(self, sid: str, exit_code: int | None) -> None:
        session = self._sessions.get(sid)
        if session is None:
            return
        stopped = sid in self._stop_requested
        session["exit_code"] = exit_code
        session["pid"] = None
        session["status"] = "stopped" if stopped else "exited"
        self._procs.pop(sid, None)
        self._winptys.pop(sid, None)
        self._fds.pop(sid, None)
        self._stop_requested.discard(sid)
        self._close_log_locked(sid)
        if self._threads.get(sid) is threading.current_thread():
            self._threads.pop(sid, None)
        self._cond.notify_all()

    # -- criacao ---------------------------------------------------------

    def _spawn_posix_locked(self, sid: str, cwd: str, cols: int, rows: int):
        shell_path = _choose_shell()
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"

        master, slave = pty.openpty()
        try:
            fcntl.ioctl(master, termios.TIOCSWINSZ,
                        struct.pack("HHHH", rows, cols, 0, 0))
        except OSError:
            pass

        def _preexec() -> None:
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)

        try:
            proc = subprocess.Popen(
                [shell_path, "-i"],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                cwd=cwd,
                env=env,
                preexec_fn=_preexec,
                close_fds=True,
            )
        except OSError:
            os.close(master)
            os.close(slave)
            raise
        os.close(slave)
        self._procs[sid] = proc
        self._fds[sid] = master
        return {
            "pid": proc.pid,
            "shell": os.path.basename(shell_path),
            "mode": "pty",
        }

    def _spawn_windows_locked(self, sid: str, cwd: str, cols: int, rows: int):
        env = os.environ.copy()
        env["TERM"] = "xterm-256color"
        env["COLORTERM"] = "truecolor"
        if PtyProcess is not None:
            pty = PtyProcess.spawn(
                "cmd.exe",
                dimensions=(rows, cols),
                cwd=cwd,
                env=env,
            )
            self._winptys[sid] = pty
            try:
                pid = int(getattr(pty, "pid"))
            except (AttributeError, TypeError, ValueError):
                pid = 0
            return {"pid": pid, "shell": "cmd.exe", "mode": "pty"}
        proc = subprocess.Popen(
            ["cmd.exe"],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0,
            cwd=cwd,
            env=env,
        )
        self._procs[sid] = proc
        return {"pid": proc.pid, "shell": "cmd.exe", "mode": "pipe"}

    def start(self, body: dict[str, Any]) -> dict[str, Any]:
        cwd = self._clean_cwd(body.get("cwd"))
        cols = self._clean_dimension(body.get("cols"), DEFAULT_COLS,
                                     MIN_COLS, MAX_COLS, "cols")
        rows = self._clean_dimension(body.get("rows"), DEFAULT_ROWS,
                                     MIN_ROWS, MAX_ROWS, "rows")

        with self._cond:
            sid = _new_id()
            while sid in self._sessions:
                sid = _new_id()
            buffer = self._new_buffer_locked(sid)
            try:
                self._open_log_locked(sid)
            except OSError:
                self._buffers.pop(sid, None)
                self._fail(500, "log_error", "Nao foi possivel abrir o arquivo de log.")

            try:
                if IS_WINDOWS:
                    info = self._spawn_windows_locked(sid, cwd, cols, rows)
                else:
                    info = self._spawn_posix_locked(sid, cwd, cols, rows)
            except (OSError, ValueError):
                self._buffers.pop(sid, None)
                self._close_log_locked(sid)
                try:
                    self._log_file(sid).unlink()
                except OSError:
                    pass
                self._fail(400, "invalid", "Nao foi possivel iniciar o terminal.")

            session = {
                "id": sid,
                "status": "running",
                "pid": info["pid"],
                "shell": info["shell"],
                "mode": info["mode"],
                "started_at": time.time(),
                "exit_code": None,
                "cols": cols,
                "rows": rows,
            }
            self._sessions[sid] = session

            if IS_WINDOWS and info["mode"] == "pty":
                target = self._read_winpty
                args = (sid, self._winptys[sid], buffer)
            elif IS_WINDOWS:
                target = self._read_pipe
                args = (sid, self._procs[sid], buffer)
            else:
                target = self._read_posix
                args = (sid, self._fds[sid], self._procs[sid], buffer)

            thread = threading.Thread(
                target=target,
                args=args,
                daemon=True,
                name=f"orquestrator-{sid}",
            )
            self._threads[sid] = thread
            thread.start()
            self._cond.notify_all()
            return {"session": self._view(session)}

    # -- threads de leitura ---------------------------------------------

    def _read_posix(self, sid: str, fd: int, proc: subprocess.Popen,
                    buffer: _BufferState) -> None:
        try:
            while True:
                try:
                    chunk = os.read(fd, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                text = buffer.decoder.decode(chunk)
                if text:
                    with self._cond:
                        self._append_locked(sid, text)
            tail = buffer.decoder.decode(b"", final=True)
            if tail:
                with self._cond:
                    self._append_locked(sid, tail)
        finally:
            try:
                os.close(fd)
            except OSError:
                pass
            code = proc.wait()
            with self._cond:
                if self._fds.get(sid) == fd:
                    self._fds.pop(sid, None)
                self._finalize_locked(sid, code)

    def _read_pipe(self, sid: str, proc: subprocess.Popen,
                   buffer: _BufferState) -> None:
        try:
            if proc.stdout is not None:
                while True:
                    read = getattr(proc.stdout, "read1", proc.stdout.read)
                    chunk = read(65536)
                    if not chunk:
                        break
                    text = buffer.decoder.decode(chunk)
                    if text:
                        with self._cond:
                            self._append_locked(sid, text)
            tail = buffer.decoder.decode(b"", final=True)
            if tail:
                with self._cond:
                    self._append_locked(sid, tail)
        finally:
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except OSError:
                    pass
            code = proc.wait()
            with self._cond:
                self._finalize_locked(sid, code)

    def _read_winpty(self, sid: str, pty, buffer: _BufferState) -> None:
        try:
            while True:
                try:
                    chunk = pty.read(65536)
                except (EOFError, OSError):
                    break
                if not chunk:
                    break
                if isinstance(chunk, bytes):
                    text = buffer.decoder.decode(chunk)
                else:
                    text = str(chunk)
                if text:
                    with self._cond:
                        self._append_locked(sid, text)
            tail = buffer.decoder.decode(b"", final=True)
            if tail:
                with self._cond:
                    self._append_locked(sid, tail)
        finally:
            with self._cond:
                self._finalize_locked(sid, self._winpty_exit_code(pty))

    @staticmethod
    def _winpty_exit_code(pty) -> int | None:
        try:
            status = pty.exitstatus
        except (AttributeError, OSError):
            return None
        try:
            if callable(status):
                status = status()
        except (OSError, TypeError):
            return None
        if isinstance(status, int) and not isinstance(status, bool):
            return status
        return None

    # -- encerramento ----------------------------------------------------

    @staticmethod
    def _signal_group(proc: subprocess.Popen, force: bool = False) -> None:
        if IS_WINDOWS:
            try:
                proc.kill() if force else proc.terminate()
            except OSError:
                pass
            return
        sig = signal.SIGKILL if force else signal.SIGTERM
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            try:
                proc.kill() if force else proc.terminate()
            except OSError:
                pass

    def _kill_after_grace(self, proc: subprocess.Popen) -> None:
        try:
            proc.wait(timeout=KILL_GRACE)
            return
        except subprocess.TimeoutExpired:
            pass
        if proc.poll() is not None:
            return
        self._signal_group(proc, force=True)
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass

    @staticmethod
    def _kill_winpty_after_grace(pty) -> None:
        deadline = time.monotonic() + KILL_GRACE
        while time.monotonic() < deadline:
            try:
                if not pty.isalive():
                    return
            except OSError:
                return
            time.sleep(0.05)
        try:
            pty.terminate(force=True)
        except TypeError:
            try:
                pty.terminate()
            except OSError:
                pass
        except OSError:
            pass

    def stop(self, body: dict[str, Any]) -> dict[str, Any]:
        sid = body.get("id")
        with self._cond:
            session = self._session_locked(sid)
            key = session["id"]
            proc = self._procs.get(key)
            pty = self._winptys.get(key)

            # Saiu sozinho e a thread ainda nao atualizou o estado: idempotente.
            if not self._is_running_locked(key, session):
                if (session.get("status") == "running" and proc is not None
                        and proc.poll() is not None):
                    self._finalize_locked(key, proc.returncode)
                elif (session.get("status") == "running" and pty is not None):
                    self._finalize_locked(key, self._winpty_exit_code(pty))
                return {"session": self._view(session)}

            self._stop_requested.add(key)
            session["status"] = "stopped"
            session["pid"] = None
            self._cond.notify_all()
            view = self._view(session)

        if proc is not None:
            self._signal_group(proc)
            threading.Thread(
                target=self._kill_after_grace,
                args=(proc,),
                daemon=True,
                name=f"orquestrator-kill-{key}",
            ).start()
        if pty is not None:
            try:
                pty.terminate()
            except (OSError, TypeError):
                pass
            threading.Thread(
                target=self._kill_winpty_after_grace,
                args=(pty,),
                daemon=True,
                name=f"orquestrator-kill-{key}",
            ).start()
        return {"session": view}

    # -- entrada, resize e leitura --------------------------------------

    def input(self, body: dict[str, Any]) -> dict[str, Any]:
        sid = body.get("id")
        data = self._clean_input(body.get("data"))
        with self._cond:
            session = self._session_locked(sid)
            key = session["id"]
            if not self._is_running_locked(key, session):
                self._fail(409, "not_running", "O terminal ja foi encerrado.")
            fd = self._fds.get(key)
            proc = self._procs.get(key)
            pty = self._winptys.get(key)

        encoded = data.encode("utf-8")
        try:
            if pty is not None:
                pty.write(data)
            elif fd is not None:
                view = memoryview(encoded)
                while view:
                    written = os.write(fd, view)
                    if written <= 0:
                        raise OSError("escrita vazia no PTY")
                    view = view[written:]
            elif proc is not None and proc.stdin is not None:
                proc.stdin.write(encoded)
                proc.stdin.flush()
            else:
                with self._cond:
                    self._fail(409, "not_running", "O terminal ja foi encerrado.")
        except (OSError, ValueError):
            with self._cond:
                session = self._sessions.get(key)
                if session is not None and not self._is_running_locked(key, session):
                    self._fail(409, "not_running", "O terminal ja foi encerrado.")
            self._fail(500, "write_error", "Nao foi possivel escrever no terminal.")
        return {"ok": True}

    def resize(self, body: dict[str, Any]) -> dict[str, Any]:
        sid = body.get("id")
        cols = self._clean_dimension(body.get("cols"), None,
                                     MIN_COLS, MAX_COLS, "cols")
        rows = self._clean_dimension(body.get("rows"), None,
                                     MIN_ROWS, MAX_ROWS, "rows")
        if cols is None or rows is None:
            self._fail(400, "invalid", "Informe cols e rows.")
        with self._cond:
            session = self._session_locked(sid)
            key = session["id"]
            fd = self._fds.get(key)
            pty = self._winptys.get(key)
            session["cols"] = cols
            session["rows"] = rows
        if pty is not None:
            try:
                pty.setwinsize(rows, cols)
            except (OSError, TypeError):
                pass
        elif fd is not None and not IS_WINDOWS:
            try:
                fcntl.ioctl(fd, termios.TIOCSWINSZ,
                            struct.pack("HHHH", rows, cols, 0, 0))
            except OSError:
                pass
        return {"ok": True, "cols": cols, "rows": rows}

    def terminal(self, sid: Any, after: Any, wait: Any = "0") -> dict[str, Any]:
        try:
            index = int(after or 0)
        except (TypeError, ValueError):
            self._fail(400, "invalid", "Parametro after invalido.")
        if index < 0:
            self._fail(400, "invalid", "Parametro after invalido.")
        wants_wait = str(wait).lower() in ("1", "true", "yes", "on")

        with self._cond:
            session = self._session_locked(sid)
            key = session["id"]
            buffer = self._buffers.get(key)
            if buffer is None:
                buffer = self._new_buffer_locked(key)

            if wants_wait:
                deadline = time.monotonic() + POLL_WAIT
                while (buffer.first <= index <= buffer.next
                       and buffer.next == index
                       and session.get("status") == "running"):
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    self._cond.wait(remaining)

            first = buffer.first
            end = buffer.next
            truncated = index < first or index > end
            if index < first:
                start = first
            elif index > end:
                start = end
            else:
                start = index
            data = buffer.text[start - first:] if start < end else ""
            return {
                "id": key,
                "status": session.get("status"),
                "running": session.get("status") == "running",
                "exit_code": session.get("exit_code"),
                "first": first,
                "next": end,
                "truncated": truncated,
                "data": data,
            }

    def sessions(self) -> dict[str, Any]:
        with self._cond:
            out = []
            for sid, session in self._sessions.items():
                item = self._view(session)
                item["running"] = self._is_running_locked(sid, session)
                out.append(item)
            return {"sessions": out}

    def shutdown(self) -> None:
        """Encerra todos os PTYs/processos e threads (testes/desligamento)."""
        with self._cond:
            sessions = list(self._sessions.items())
            procs = list(self._procs.items())
            winptys = list(self._winptys.items())
            for sid, session in sessions:
                if session.get("status") == "running":
                    self._stop_requested.add(sid)
                    session["status"] = "stopped"
            self._cond.notify_all()

        for _sid, proc in procs:
            if proc.poll() is None:
                self._signal_group(proc)
        for _sid, pty in winptys:
            try:
                if pty.isalive():
                    pty.terminate()
            except (OSError, TypeError):
                pass

        for _sid, proc in procs:
            try:
                proc.wait(timeout=STOP_WAIT)
            except subprocess.TimeoutExpired:
                self._signal_group(proc, force=True)
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
        for _sid, pty in winptys:
            deadline = time.monotonic() + STOP_WAIT
            while time.monotonic() < deadline:
                try:
                    if not pty.isalive():
                        break
                except OSError:
                    break
                time.sleep(0.05)
            else:
                try:
                    pty.terminate(force=True)
                except (OSError, TypeError):
                    pass

        for thread in list(self._threads.values()):
            if thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=1.0)

        with self._cond:
            for sid, proc in procs:
                session = self._sessions.get(sid)
                if session is not None:
                    if session.get("exit_code") is None and proc.returncode is not None:
                        session["exit_code"] = proc.returncode
                    if session.get("status") == "running":
                        session["status"] = "stopped"
                    session["pid"] = None
            for sid, session in sessions:
                if session.get("status") == "running":
                    session["status"] = "stopped"
                session["pid"] = None
            for fd in list(self._fds.values()):
                try:
                    os.close(fd)
                except OSError:
                    pass
            self._fds.clear()
            self._winptys.clear()
            self._procs.clear()
            self._threads.clear()
            self._stop_requested.clear()
            for sid in list(self._log_files):
                self._close_log_locked(sid)
            self._cond.notify_all()


def register(ctx):
    manager = SessionManager(ctx.ApiError)
    services = getattr(ctx, "services", None)
    if services is not None:
        services["orquestrator"] = manager

    def start(req):
        return manager.start(req.json or {})

    def input_(req):
        return manager.input(req.json or {})

    def resize(req):
        return manager.resize(req.json or {})

    def stop(req):
        return manager.stop(req.json or {})

    def terminal(req):
        return manager.terminal(
            req.query.get("id"),
            req.query.get("after"),
            req.query.get("wait", "0"),
        )

    def sessions(req):
        return manager.sessions()

    return [
        Route("POST", "/start", start, "terminals"),
        Route("POST", "/input", input_, "terminals"),
        Route("POST", "/resize", resize, "terminals"),
        Route("POST", "/stop", stop, "terminals"),
        Route("GET", "/terminal", terminal, "terminals"),
        Route("GET", "/sessions", sessions, "terminals"),
    ]
