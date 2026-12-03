"""Backend do modulo Terminais: scripts de terminal com logs ao vivo.

Rotas (todas sob /api/m/terminals):
- GET    /scripts
- POST   /scripts          (cria ou atualiza)
- DELETE /scripts?id=...
- POST   /start
- POST   /stop
- GET    /logs?id=...&after=...
- GET    /browse?path=...

Persistencia:
- ~/.easywork/terminals.json          (0600)
- ~/.easywork/terminals/<id>.log      (diretorio 0700)

Nada e gravado no repositorio e nenhum processo antigo e reaproveitado no boot.
"""

from __future__ import annotations

import json
import os
import re
import signal
import subprocess
import tempfile
import threading
import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from easywork import paths
from easywork.app import Route

MAX_NAME = 80
MAX_COMMAND = 20_000
MAX_BUFFER = 5_000
MAX_LOG_LINES = 2_000
KILL_GRACE = 5.0
STOP_WAIT = 2.0
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class TerminalManager:
    """Estado dos scripts e processos de terminal de uma instalacao."""

    def __init__(self, api_error):
        self._api_error = api_error
        self._lock = threading.RLock()
        self._scripts: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._buffers: dict[str, list[str]] = {}
        self._base: dict[str, int] = {}
        self._stop_requested: set[str] = set()
        self._load()

    # -- erros e persistencia -------------------------------------------

    def _fail(self, status: int, code: str, message: str) -> None:
        raise self._api_error(status, code, message)

    def _state_file(self) -> Path:
        return paths.home() / "terminals.json"

    def _logs_dir(self) -> Path:
        return paths.home() / "terminals"

    def _log_file(self, sid: str) -> Path:
        return self._logs_dir() / f"{sid}.log"

    def _ensure_logs_dir(self) -> None:
        directory = self._logs_dir()
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass

    @staticmethod
    def _copy(script: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": script.get("id"),
            "name": script.get("name"),
            "cwd": script.get("cwd"),
            "command": script.get("command"),
            "created_at": script.get("created_at"),
            "updated_at": script.get("updated_at"),
            "running": bool(script.get("running")),
            "pid": script.get("pid"),
            "started_at": script.get("started_at"),
            "exit_code": script.get("exit_code"),
            "status": script.get("status"),
        }

    def _load(self) -> None:
        try:
            raw = json.loads(self._state_file().read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        items = raw.get("scripts") if isinstance(raw, dict) else raw
        if not isinstance(items, list):
            return
        for item in items:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("id") or "")
            name = str(item.get("name") or "")
            cwd = str(item.get("cwd") or "")
            command = str(item.get("command") or "")
            if not ID_RE.match(sid) or sid in self._scripts:
                continue
            if not name or not cwd or not command:
                continue
            # No boot todo script nasce parado; nunca reaproveita pid antigo.
            self._scripts[sid] = {
                "id": sid,
                "name": name[:MAX_NAME],
                "cwd": cwd,
                "command": command[:MAX_COMMAND],
                "created_at": str(item.get("created_at") or _now()),
                "updated_at": str(item.get("updated_at") or _now()),
                "running": False,
                "pid": None,
                "started_at": None,
                "exit_code": None,
                "status": "stopped",
            }
            self._buffers[sid] = []
            self._base[sid] = 0

    def _persist_locked(self) -> None:
        path = self._state_file()
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".terminals.", text=True)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump([self._copy(s) for s in self._scripts.values()],
                          fh, indent=2, sort_keys=True)
                fh.flush()
                os.fsync(fh.fileno())
            os.chmod(tmp, 0o600)
            os.replace(tmp, path)
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise

    # -- validacao ------------------------------------------------------

    def _clean_name(self, value: Any) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", "Nome invalido.")
        name = value.strip()
        if not 1 <= len(name) <= MAX_NAME:
            self._fail(400, "invalid", f"O nome precisa ter entre 1 e {MAX_NAME} caracteres.")
        return name

    def _clean_command(self, value: Any) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", "Comando invalido.")
        if not value.strip():
            self._fail(400, "invalid", "Informe um comando.")
        if len(value) > MAX_COMMAND:
            self._fail(400, "invalid", f"O comando pode ter no maximo {MAX_COMMAND} caracteres.")
        return value

    def _clean_cwd(self, value: Any) -> str:
        if not isinstance(value, str) or not value.strip():
            self._fail(400, "invalid", "Informe uma pasta de trabalho.")
        expanded = os.path.expanduser(value.strip())
        if not os.path.isabs(expanded):
            self._fail(400, "invalid", "A pasta de trabalho precisa ser um caminho absoluto.")
        try:
            real = os.path.realpath(expanded)
        except (OSError, ValueError):
            self._fail(400, "invalid", "Pasta de trabalho invalida.")
        if not os.path.isdir(real):
            self._fail(400, "invalid", "A pasta de trabalho nao existe ou nao e um diretorio.")
        return real

    def _new_id_locked(self) -> str:
        while True:
            sid = uuid.uuid4().hex[:8]
            if sid not in self._scripts:
                return sid

    def _script_locked(self, sid: Any) -> dict[str, Any]:
        if not isinstance(sid, str) or not sid:
            self._fail(400, "invalid", "Informe o id do script.")
        script = self._scripts.get(sid)
        if script is None:
            self._fail(404, "not_found", "Script nao encontrado.")
        return script

    # -- processos ------------------------------------------------------

    def _refresh_locked(self, sid: str) -> None:
        proc = self._procs.get(sid)
        if proc is not None and proc.poll() is not None:
            self._finalize_locked(sid, proc, proc.returncode)

    def _finalize_locked(self, sid: str, proc: subprocess.Popen, code: int | None) -> None:
        if self._procs.get(sid) is not proc:
            return
        self._procs.pop(sid, None)
        script = self._scripts.get(sid)
        if script is not None:
            stopped = sid in self._stop_requested
            script["running"] = False
            script["pid"] = None
            script["exit_code"] = code
            script["status"] = "stopped" if stopped else "exited"
            script["updated_at"] = _now()
        self._stop_requested.discard(sid)
        self._persist_locked()

    def _open_log(self, sid: str):
        try:
            self._ensure_logs_dir()
            path = self._log_file(sid)
            handle = open(path, "a", encoding="utf-8")
            try:
                os.chmod(path, 0o600)
            except OSError:
                pass
            return handle
        except OSError:
            return None

    def _reader(self, sid: str, proc: subprocess.Popen) -> None:
        log = self._open_log(sid)
        try:
            if proc.stdout is not None:
                for raw in proc.stdout:
                    line = raw.rstrip("\r\n")
                    with self._lock:
                        if sid in self._scripts:
                            buf = self._buffers.setdefault(sid, [])
                            buf.append(line)
                            if len(buf) > MAX_BUFFER:
                                overflow = len(buf) - MAX_BUFFER
                                del buf[:overflow]
                                self._base[sid] = self._base.get(sid, 0) + overflow
                    if log is not None:
                        try:
                            log.write(line + "\n")
                            log.flush()
                        except OSError:
                            pass
        finally:
            if proc.stdout is not None:
                try:
                    proc.stdout.close()
                except OSError:
                    pass
            code = proc.wait()
            with self._lock:
                self._finalize_locked(sid, proc, code)
            if log is not None:
                try:
                    log.close()
                except OSError:
                    pass

    def _force_kill(self, sid: str, proc: subprocess.Popen) -> None:
        try:
            proc.wait(timeout=KILL_GRACE)
            return
        except subprocess.TimeoutExpired:
            pass
        with self._lock:
            current = self._procs.get(sid) is proc
        if not current or proc.poll() is not None:
            return
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            pass

    # -- API ------------------------------------------------------------

    def list_scripts(self) -> dict[str, Any]:
        with self._lock:
            for sid in list(self._scripts):
                self._refresh_locked(sid)
            return {"scripts": [self._copy(s) for s in self._scripts.values()]}

    def save_script(self, body: dict[str, Any]) -> dict[str, Any]:
        name = self._clean_name(body.get("name"))
        cwd = self._clean_cwd(body.get("cwd"))
        command = self._clean_command(body.get("command"))
        raw_id = body.get("id")
        now = _now()
        with self._lock:
            if raw_id in (None, ""):
                sid = self._new_id_locked()
                script = {
                    "id": sid,
                    "name": name,
                    "cwd": cwd,
                    "command": command,
                    "created_at": now,
                    "updated_at": now,
                    "running": False,
                    "pid": None,
                    "started_at": None,
                    "exit_code": None,
                    "status": "stopped",
                }
                self._scripts[sid] = script
                self._buffers[sid] = []
                self._base[sid] = 0
            else:
                if not isinstance(raw_id, str):
                    self._fail(400, "invalid", "id invalido.")
                script = self._script_locked(raw_id)
                script.update(name=name, cwd=cwd, command=command, updated_at=now)
            self._persist_locked()
            return self._copy(script)

    def delete_script(self, sid: Any) -> dict[str, Any]:
        with self._lock:
            self._script_locked(sid)
            proc = self._procs.get(sid)
        if proc is not None and proc.poll() is None:
            self._stop(sid)
        with self._lock:
            self._scripts.pop(sid, None)
            self._buffers.pop(sid, None)
            self._base.pop(sid, None)
            self._persist_locked()
            scripts = [self._copy(s) for s in self._scripts.values()]
        try:
            self._log_file(sid).unlink()
        except OSError:
            pass
        return {"deleted": True, "scripts": scripts}

    def start_script(self, sid: Any) -> dict[str, Any]:
        with self._lock:
            script = self._script_locked(sid)
            self._refresh_locked(script["id"])
            if script["running"] or script["id"] in self._procs:
                self._fail(409, "running", "Este script ja esta rodando.")
            cwd = script.get("cwd") or ""
            if not os.path.isdir(str(cwd)):
                self._fail(400, "invalid_cwd", "A pasta de trabalho nao existe mais.")
            command = script.get("command") or ""
            if not str(command).strip():
                self._fail(400, "invalid", "O script nao tem comando.")
            if not ID_RE.match(str(script["id"])):
                self._fail(400, "invalid", "Id de script invalido.")
            try:
                proc = subprocess.Popen(
                    ["/bin/sh", "-lc", str(command)],
                    cwd=str(cwd),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    text=True,
                    start_new_session=True,
                )
            except OSError:
                self._fail(400, "invalid_cwd", "Nao foi possivel iniciar na pasta escolhida.")
            self._procs[script["id"]] = proc
            self._stop_requested.discard(script["id"])
            script.update(
                running=True,
                pid=proc.pid,
                started_at=time.time(),
                exit_code=None,
                status="running",
                updated_at=_now(),
            )
            thread = threading.Thread(
                target=self._reader, args=(script["id"], proc), daemon=True,
                name=f"terminals-{script['id']}",
            )
            self._threads[script["id"]] = thread
            self._persist_locked()
            sid_value = script["id"]
            snapshot = self._copy(script)
        thread.start()
        with self._lock:
            # Se o processo terminou antes da thread comecar, reflete o estado real.
            self._refresh_locked(sid_value)
            current = self._scripts.get(sid_value)
            return self._copy(current if current is not None else snapshot)

    def stop_script(self, sid: Any) -> dict[str, Any]:
        return self._stop(sid)

    def _stop(self, sid: Any) -> dict[str, Any]:
        with self._lock:
            script = self._script_locked(sid)
            self._refresh_locked(script["id"])
            proc = self._procs.get(script["id"])
            if proc is None or proc.poll() is not None:
                if proc is not None:
                    self._finalize_locked(script["id"], proc, proc.returncode)
                return {"stopped": False, "script": self._copy(script)}
            self._stop_requested.add(script["id"])
            pid = proc.pid
        try:
            os.killpg(pid, signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            try:
                proc.terminate()
            except OSError:
                pass
        threading.Thread(
            target=self._force_kill, args=(script["id"], proc), daemon=True,
            name=f"terminals-kill-{script['id']}",
        ).start()
        try:
            proc.wait(timeout=STOP_WAIT)
        except subprocess.TimeoutExpired:
            pass
        with self._lock:
            if proc.poll() is not None:
                self._finalize_locked(script["id"], proc, proc.returncode)
            current = self._scripts.get(script["id"])
            return {"stopped": True,
                    "script": self._copy(current if current is not None else script)}

    def logs(self, sid: Any, after: Any) -> dict[str, Any]:
        try:
            index = int(after or 0)
        except (TypeError, ValueError):
            self._fail(400, "invalid", "Parametro after invalido.")
        if index < 0:
            self._fail(400, "invalid", "Parametro after invalido.")
        with self._lock:
            script = self._script_locked(sid)
            self._refresh_locked(script["id"])
            buffer = self._buffers.get(script["id"], [])
            base = self._base.get(script["id"], 0)
            total = base + len(buffer)
            if index >= total:
                lines: list[str] = []
            else:
                start = max(index - base, 0)
                if len(buffer) - start > MAX_LOG_LINES:
                    start = len(buffer) - MAX_LOG_LINES
                lines = list(buffer[start:])
            return {
                "id": script["id"],
                "name": script["name"],
                "status": script["status"],
                "running": bool(script["running"]),
                "exit_code": script["exit_code"],
                "lines": lines,
                "next": total,
            }

    def browse(self, raw_path: Any) -> dict[str, Any]:
        if raw_path in (None, ""):
            target = Path.home()
        else:
            if not isinstance(raw_path, str):
                self._fail(400, "invalid", "Caminho invalido.")
            expanded = os.path.expanduser(raw_path.strip())
            if not expanded:
                self._fail(400, "invalid", "Caminho invalido.")
            if not os.path.isabs(expanded):
                self._fail(400, "invalid", "O caminho precisa ser absoluto.")
            target = Path(expanded)
        try:
            target = target.resolve()
        except (OSError, ValueError):
            self._fail(400, "invalid", "Caminho invalido.")
        if not target.is_dir():
            self._fail(400, "invalid", "O caminho nao e um diretorio.")
        try:
            scalars = list(os.scandir(target))
        except PermissionError:
            self._fail(403, "forbidden", "Sem permissao para ler esta pasta.")
        except OSError:
            self._fail(400, "invalid", "Nao foi possivel ler esta pasta.")
        entries: list[dict[str, str]] = []
        for entry in scalars:
            if entry.name in (".", ".."):
                continue
            try:
                is_dir = entry.is_dir()
            except OSError:
                is_dir = False
            entries.append({
                "name": entry.name,
                "path": str(target / entry.name),
                "type": "dir" if is_dir else "file",
            })
        entries.sort(key=lambda item: (0 if item["type"] == "dir" else 1,
                                       item["name"].casefold()))
        parent = str(target.parent) if target.parent != target else None
        return {"path": str(target), "parent": parent, "entries": entries}

    def shutdown(self) -> None:
        """Encerra tudo (usado nos testes e num desligamento limpo)."""
        with self._lock:
            items = list(self._procs.items())
        for _sid, proc in items:
            if proc.poll() is None:
                try:
                    os.killpg(proc.pid, signal.SIGTERM)
                except (ProcessLookupError, PermissionError):
                    try:
                        proc.terminate()
                    except OSError:
                        pass
        for sid, proc in items:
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
            with self._lock:
                self._finalize_locked(sid, proc, proc.returncode)
        for thread in list(self._threads.values()):
            if thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=1.0)
        with self._lock:
            self._threads.clear()


def register(ctx):
    manager = TerminalManager(ctx.ApiError)
    services = getattr(ctx, "services", None)
    if services is not None:
        services["terminals"] = manager

    def scripts(req):
        return manager.list_scripts()

    def save(req):
        return {"script": manager.save_script(req.json or {})}

    def delete(req):
        return manager.delete_script(req.query.get("id"))

    def start(req):
        return {"script": manager.start_script((req.json or {}).get("id"))}

    def stop(req):
        return manager.stop_script((req.json or {}).get("id"))

    def logs(req):
        return manager.logs(req.query.get("id"), req.query.get("after"))

    def browse(req):
        return manager.browse(req.query.get("path"))

    return [
        Route("GET", "/scripts", scripts, "terminals"),
        Route("POST", "/scripts", save, "terminals"),
        Route("DELETE", "/scripts", delete, "terminals"),
        Route("POST", "/start", start, "terminals"),
        Route("POST", "/stop", stop, "terminals"),
        Route("GET", "/logs", logs, "terminals"),
        Route("GET", "/browse", browse, "terminals"),
    ]
