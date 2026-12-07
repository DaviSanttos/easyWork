"""Backend do modulo Orquestrator: sessoes de terminal para blocos do canvas.

Cada bloco de terminal guarda apenas o id da sessao no documento do canvas. A
sessao vive na memoria deste processo: comando, processo, buffer circular de
log e arquivo de log. Nada e reaproveitado entre reinicios.

Rotas (todas sob /api/m/orquestrator):
- POST /run     {cwd, command}      inicia uma sessao
- POST /stop    {id}                encerra o grupo de processos
- GET  /logs    ?id=...&after=...   logs incrementais por indice absoluto
- GET  /sessions                    sessoes desta execucao

Logs:
- ~/.easywork/orquestrator/<id>.log  (diretorio 0700, arquivo 0600)
"""

from __future__ import annotations

import os
import signal
import subprocess
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Any, TextIO

from easywork import paths
from easywork.app import Route

MAX_COMMAND = 20_000
MAX_BUFFER = 2_000
MAX_LOG_LINES = 2_000
KILL_GRACE = 5.0
STOP_WAIT = 2.0

SESSION_FIELDS = ("id", "status", "pid", "started_at", "exit_code")


def _shell() -> str:
    return "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"


def _new_id() -> str:
    return uuid.uuid4().hex[:8]


class _LogState:
    """Buffer circular com indices absolutos (first = indice da linha mais antiga)."""

    __slots__ = ("lines", "first", "next")

    def __init__(self) -> None:
        self.lines: deque[str] = deque(maxlen=MAX_BUFFER)
        self.first = 0
        self.next = 0


class SessionManager:
    """Sessoes e processos de uma instalacao do EasyWork."""

    def __init__(self, api_error) -> None:
        self._api_error = api_error
        self._lock = threading.RLock()
        self._sessions: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._logs: dict[str, _LogState] = {}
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

    def _clean_command(self, value: Any) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", "O comando precisa ser texto.")
        command = value.strip()
        if not 1 <= len(command) <= MAX_COMMAND:
            self._fail(
                400, "invalid",
                f"O comando precisa ter entre 1 e {MAX_COMMAND} caracteres.",
            )
        return command

    # -- logs ------------------------------------------------------------

    def _new_log_locked(self, sid: str) -> _LogState:
        self._ensure_base_dir_locked()
        path = self._log_file(sid)
        handle = open(path, "w", encoding="utf-8", buffering=1)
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
        log = _LogState()
        self._logs[sid] = log
        return log

    def _append_locked(self, sid: str, line: str) -> None:
        log = self._logs.get(sid)
        if log is None:
            log = _LogState()
            self._logs[sid] = log
        if len(log.lines) == MAX_BUFFER:
            log.first += 1
        log.lines.append(line)
        log.next += 1
        handle = self._log_files.get(sid)
        if handle is not None:
            try:
                handle.write(line + "\n")
                handle.flush()
            except OSError:
                pass

    def _close_log_locked(self, sid: str) -> None:
        handle = self._log_files.pop(sid, None)
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass

    # -- processos -------------------------------------------------------

    def _view(self, session: dict[str, Any]) -> dict[str, Any]:
        return {field: session.get(field) for field in SESSION_FIELDS}

    def _session_locked(self, sid: Any) -> dict[str, Any]:
        if not isinstance(sid, str) or not sid:
            self._fail(400, "invalid", "Informe o id da sessao.")
        session = self._sessions.get(sid)
        if session is None:
            self._fail(404, "not_found", "Sessao nao encontrada.")
        return session

    def _read_output(self, sid: str, proc: subprocess.Popen) -> None:
        try:
            if proc.stdout is not None:
                for raw in proc.stdout:
                    line = raw.rstrip("\r\n")
                    with self._lock:
                        self._append_locked(sid, line)
        finally:
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except OSError:
                    pass
            code = proc.wait()
            with self._lock:
                session = self._sessions.get(sid)
                if session is not None:
                    stopped = sid in self._stop_requested
                    session["exit_code"] = code
                    session["pid"] = None
                    session["status"] = (
                        "stopped" if stopped else ("success" if code == 0 else "failed")
                    )
                self._procs.pop(sid, None)
                self._stop_requested.discard(sid)
                self._close_log_locked(sid)
                if self._threads.get(sid) is threading.current_thread():
                    self._threads.pop(sid, None)

    def _force_kill(self, sid: str, proc: subprocess.Popen) -> None:
        try:
            proc.wait(timeout=KILL_GRACE)
            return
        except subprocess.TimeoutExpired:
            pass
        if proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass

    # -- API -------------------------------------------------------------

    def run(self, body: dict[str, Any]) -> dict[str, Any]:
        cwd = self._clean_cwd(body.get("cwd"))
        command = self._clean_command(body.get("command"))

        with self._lock:
            sid = _new_id()
            while sid in self._sessions:
                sid = _new_id()
            try:
                self._new_log_locked(sid)
            except OSError:
                self._logs.pop(sid, None)
                self._fail(500, "log_error", "Nao foi possivel abrir o arquivo de log.")

            try:
                proc = subprocess.Popen(
                    [_shell(), "-lc", command],
                    cwd=cwd,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    bufsize=1,
                    start_new_session=True,
                    errors="replace",
                )
            except OSError:
                self._logs.pop(sid, None)
                self._close_log_locked(sid)
                self._fail(400, "invalid", "Nao foi possivel iniciar o comando.")

            session = {
                "id": sid,
                "status": "running",
                "pid": proc.pid,
                "started_at": time.time(),
                "exit_code": None,
            }
            self._sessions[sid] = session
            self._procs[sid] = proc
            thread = threading.Thread(
                target=self._read_output,
                args=(sid, proc),
                daemon=True,
                name=f"orquestrator-{sid}",
            )
            self._threads[sid] = thread
            thread.start()
            return {"session": self._view(session)}

    def stop(self, body: dict[str, Any]) -> dict[str, Any]:
        sid = body.get("id")
        with self._lock:
            session = self._session_locked(sid)
            key = session["id"]
            proc = self._procs.get(key)
            # Processo ja saiu mas a thread ainda nao fechou o estado: o stop
            # vira idempotente e devolve o resultado real, nao "running".
            if (session["status"] == "running" and proc is not None
                    and proc.poll() is not None):
                session["exit_code"] = proc.returncode
                session["status"] = "success" if proc.returncode == 0 else "failed"
                session["pid"] = None
            running = (session["status"] == "running"
                       and proc is not None and proc.poll() is None)
            if not running:
                return {"session": self._view(session)}
            self._stop_requested.add(key)
            session["status"] = "stopped"
            session["pid"] = None
        if proc is not None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                try:
                    proc.terminate()
                except OSError:
                    pass
            threading.Thread(
                target=self._force_kill,
                args=(key, proc),
                daemon=True,
                name=f"orquestrator-kill-{key}",
            ).start()
        with self._lock:
            return {"session": self._view(session)}

    def logs(self, sid: Any, after: Any) -> dict[str, Any]:
        try:
            index = int(after or 0)
        except (TypeError, ValueError):
            self._fail(400, "invalid", "Parametro after invalido.")
        if index < 0:
            self._fail(400, "invalid", "Parametro after invalido.")
        with self._lock:
            session = self._session_locked(sid)
            key = session["id"]
            log = self._logs.get(key)
            if log is None:
                log = _LogState()
                self._logs[key] = log
            first = log.first
            end = log.next
            truncated = index < first or index > end
            start = min(max(index, first), end)
            offset = start - first
            lines = list(log.lines)[offset:offset + MAX_LOG_LINES]
            next_page = start + len(lines)
            return {
                "id": key,
                "status": session["status"],
                "running": session["status"] == "running",
                "exit_code": session["exit_code"],
                "first": first,
                "next": next_page,
                "truncated": truncated,
                "lines": lines,
            }

    def sessions(self) -> dict[str, Any]:
        with self._lock:
            out = []
            for session in self._sessions.values():
                item = self._view(session)
                item["running"] = session["status"] == "running"
                out.append(item)
            return {"sessions": out}

    def shutdown(self) -> None:
        """Encerra processos e threads (testes e desligamento limpo)."""
        with self._lock:
            items = list(self._sessions.items())
            for sid, session in items:
                if session["status"] == "running":
                    session["status"] = "stopped"
                    session["pid"] = None
                    self._stop_requested.add(sid)
                proc = self._procs.get(sid)
                if proc is not None and proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except (ProcessLookupError, PermissionError):
                        try:
                            proc.terminate()
                        except OSError:
                            pass
            procs = list(self._procs.items())
        for sid, proc in procs:
            try:
                proc.wait(timeout=STOP_WAIT)
            except subprocess.TimeoutExpired:
                try:
                    os.killpg(proc.pid, signal.SIGKILL)
                except (ProcessLookupError, PermissionError):
                    pass
                try:
                    proc.wait(timeout=1.0)
                except subprocess.TimeoutExpired:
                    pass
        for thread in list(self._threads.values()):
            if thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=1.0)
        with self._lock:
            for sid, proc in procs:
                session = self._sessions.get(sid)
                if session is not None:
                    session["exit_code"] = proc.returncode
                    if session["status"] == "running":
                        session["status"] = "stopped"
                    session["pid"] = None
                self._procs.pop(sid, None)
                self._stop_requested.discard(sid)
                self._close_log_locked(sid)
            self._threads.clear()


def register(ctx):
    manager = SessionManager(ctx.ApiError)
    services = getattr(ctx, "services", None)
    if services is not None:
        services["orquestrator"] = manager

    def run(req):
        return manager.run(req.json or {})

    def stop(req):
        return manager.stop(req.json or {})

    def logs(req):
        return manager.logs(req.query.get("id"), req.query.get("after"))

    def sessions(req):
        return manager.sessions()

    return [
        Route("POST", "/run", run, "terminals"),
        Route("POST", "/stop", stop, "terminals"),
        Route("GET", "/logs", logs, "terminals"),
        Route("GET", "/sessions", sessions, "terminals"),
    ]
