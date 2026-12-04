"""Backend do modulo Terminais: fluxos de comandos executados em sequencia.

Um fluxo guarda passos ordenados (nome, diretorio de trabalho e comando) e pode
ser iniciado, parado e observado por logs incrementais. Varios fluxos podem
rodar ao mesmo tempo; cada um tem seu proprio processo e buffer de log.

Rotas (todas sob /api/m/terminals):
- GET    /flows
- POST   /flows              (cria ou atualiza)
- DELETE /flows?id=...
- POST   /flows/start
- POST   /flows/stop
- GET    /flows/logs?id=...&after=...
- GET    /browse?path=...

Persistencia:
- ~/.easywork/terminals/flows.json              (diretorio 0700, arquivo 0600)
- ~/.easywork/terminals/flows/<id>.log          (0600, truncado a cada execucao)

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
from collections import deque
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, TextIO

from easywork import paths
from easywork.app import Route

MAX_NAME = 80
MAX_STEPS = 50
MAX_COMMAND = 20_000
MAX_BUFFER = 5_000
MAX_LOG_LINES = 2_000
KILL_GRACE = 5.0
STOP_WAIT = 2.0
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

RUN_FIELDS = (
    "status", "pid", "step_id", "step_index",
    "started_at", "finished_at", "exit_code",
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _shell() -> str:
    return "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"


def _new_id() -> str:
    return uuid.uuid4().hex[:8]


def _new_run() -> dict[str, Any]:
    return {
        "status": "idle",
        "pid": None,
        "step_id": None,
        "step_index": None,
        "started_at": None,
        "finished_at": None,
        "exit_code": None,
    }


class _LogState:
    """Buffer circular com indices absolutos (first = indice da linha mais antiga)."""

    __slots__ = ("lines", "first", "next", "generation", "stopped")

    def __init__(self, generation: int = 0) -> None:
        self.lines: deque[str] = deque(maxlen=MAX_BUFFER)
        self.first = 0
        self.next = 0
        self.generation = generation
        self.stopped = False


class FlowManager:
    """Estado dos fluxos e dos processos de uma instalacao."""

    def __init__(self, api_error):
        self._api_error = api_error
        self._lock = threading.RLock()
        self._flows: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._threads: dict[str, threading.Thread] = {}
        self._logs: dict[str, _LogState] = {}
        self._log_files: dict[str, TextIO] = {}
        self._stop_requested: set[str] = set()
        self._start_events: dict[str, threading.Event] = {}
        self._load()

    # -- erros, caminhos e persistencia ---------------------------------

    def _fail(self, status: int, code: str, message: str) -> None:
        raise self._api_error(status, code, message)

    def _base_dir(self) -> Path:
        return paths.home() / "terminals"

    def _state_file(self) -> Path:
        return self._base_dir() / "flows.json"

    def _logs_dir(self) -> Path:
        return self._base_dir() / "flows"

    def _log_file(self, fid: str) -> Path:
        return self._logs_dir() / f"{fid}.log"

    def _legacy_file(self) -> Path:
        return paths.home() / "terminals.json"

    def _ensure_base_dir_locked(self) -> None:
        directory = self._base_dir()
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass

    def _ensure_logs_dir_locked(self) -> None:
        self._ensure_base_dir_locked()
        directory = self._logs_dir()
        directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(directory, 0o700)
        except OSError:
            pass

    @staticmethod
    def _copy_step(step: dict[str, Any]) -> dict[str, Any]:
        return {
            "id": step.get("id"),
            "name": step.get("name"),
            "cwd": step.get("cwd"),
            "command": step.get("command"),
            "continue_on_error": bool(step.get("continue_on_error")),
        }

    @classmethod
    def _copy_flow(cls, flow: dict[str, Any]) -> dict[str, Any]:
        run = flow.get("run") or {}
        return {
            "id": flow.get("id"),
            "name": flow.get("name"),
            "steps": [cls._copy_step(step) for step in flow.get("steps", [])],
            "created_at": flow.get("created_at"),
            "updated_at": flow.get("updated_at"),
            "run": {field: run.get(field) for field in RUN_FIELDS},
        }

    def _persist_locked(self) -> None:
        self._ensure_base_dir_locked()
        path = self._state_file()
        fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=".flows.", text=True)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                json.dump({"flows": [self._copy_flow(f) for f in self._flows.values()]},
                          fh, indent=2, ensure_ascii=False)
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

    def _load(self) -> None:
        state = self._state_file()
        legacy = self._legacy_file()
        if state.exists():
            self._load_state(state)
        elif legacy.exists():
            self._migrate_legacy(legacy)

    def _load_state(self, path: Path) -> None:
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return
        items = raw.get("flows") if isinstance(raw, dict) else raw
        if not isinstance(items, list):
            return
        changed = False
        for item in items:
            sanitized = self._sanitize_flow(item)
            if sanitized is None:
                continue
            flow, normalized = sanitized
            fid = flow["id"]
            if fid in self._flows:
                continue
            self._flows[fid] = flow
            self._logs[fid] = self._load_log(fid)
            changed = changed or normalized
        if changed:
            try:
                self._persist_locked()
            except OSError:
                pass

    def _sanitize_flow(self, item: Any) -> tuple[dict[str, Any], bool] | None:
        if not isinstance(item, dict):
            return None
        fid = item.get("id")
        if not isinstance(fid, str) or not ID_RE.match(fid) or fid in self._flows:
            return None
        name = str(item.get("name") or "").strip()[:MAX_NAME]
        if not name:
            return None
        raw_steps = item.get("steps")
        if not isinstance(raw_steps, list) or not raw_steps:
            return None
        steps: list[dict[str, Any]] = []
        seen: set[str] = set()
        for index, raw_step in enumerate(raw_steps[:MAX_STEPS], start=1):
            if not isinstance(raw_step, dict):
                continue
            cwd = raw_step.get("cwd")
            command = raw_step.get("command")
            if not isinstance(cwd, str) or not cwd.strip():
                continue
            if not isinstance(command, str) or not command.strip():
                continue
            sid = raw_step.get("id")
            if (not isinstance(sid, str) or not ID_RE.match(sid) or sid in seen):
                sid = self._new_step_id(seen)
            seen.add(sid)
            step_name = str(raw_step.get("name") or "").strip()[:MAX_NAME]
            if not step_name:
                step_name = f"Passo {index}"
            steps.append({
                "id": sid,
                "name": step_name,
                "cwd": cwd,
                "command": command[:MAX_COMMAND],
                "continue_on_error": bool(raw_step.get("continue_on_error")),
            })
        if not steps:
            return None

        raw_run = item.get("run") if isinstance(item.get("run"), dict) else {}
        started_at = raw_run.get("started_at")
        if not isinstance(started_at, (int, float)) or isinstance(started_at, bool):
            started_at = None
        finished_at = raw_run.get("finished_at")
        if not isinstance(finished_at, (int, float)) or isinstance(finished_at, bool):
            finished_at = None
        raw_status = raw_run.get("status")
        # No boot nunca ha processo rodando: quem ja executou vira "stopped".
        status = "idle" if raw_status in (None, "idle") and started_at is None else "stopped"
        step_id = raw_run.get("step_id")
        if not isinstance(step_id, str) or step_id not in {s["id"] for s in steps}:
            step_id = None
        step_index = raw_run.get("step_index")
        if (not isinstance(step_index, int) or isinstance(step_index, bool)
                or not 0 <= step_index < len(steps)):
            step_index = None
        exit_code = raw_run.get("exit_code")
        if not isinstance(exit_code, int) or isinstance(exit_code, bool):
            exit_code = None

        now = _now()
        flow = {
            "id": fid,
            "name": name,
            "steps": steps,
            "created_at": str(item.get("created_at") or now),
            "updated_at": str(item.get("updated_at") or now),
            "run": {
                "status": status,
                "pid": None,
                "step_id": step_id,
                "step_index": step_index,
                "started_at": started_at,
                "finished_at": finished_at,
                "exit_code": exit_code,
            },
        }
        normalized = (raw_run.get("pid") is not None or raw_status != status)
        return flow, normalized

    def _migrate_legacy(self, path: Path) -> None:
        """Converte a lista antiga de scripts em fluxos de um passo (uma unica vez)."""
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            raw = None
        items = raw.get("scripts") if isinstance(raw, dict) else raw
        if not isinstance(items, list):
            items = []
        now = _now()
        for item in items:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()[:MAX_NAME]
            cwd = item.get("cwd")
            command = item.get("command")
            if not name or not isinstance(cwd, str) or not cwd.strip():
                continue
            if not isinstance(command, str) or not command.strip():
                continue
            fid = self._new_flow_id()
            step_id = self._new_step_id(set())
            self._flows[fid] = {
                "id": fid,
                "name": name,
                "steps": [{
                    "id": step_id,
                    "name": "Comando",
                    "cwd": cwd,
                    "command": command[:MAX_COMMAND],
                    "continue_on_error": False,
                }],
                "created_at": str(item.get("created_at") or now),
                "updated_at": str(item.get("updated_at") or now),
                "run": _new_run(),
            }
            self._logs[fid] = _LogState()
        # Mesmo que o legado esteja vazio/invalido, gravar flows.json encerra a migracao.
        try:
            self._persist_locked()
        except OSError:
            pass

    def _load_log(self, fid: str) -> _LogState:
        log = _LogState()
        try:
            text = self._log_file(fid).read_text(encoding="utf-8", errors="replace")
        except OSError:
            return log
        lines = text.splitlines()
        total = len(lines)
        if total > MAX_BUFFER:
            lines = lines[-MAX_BUFFER:]
        log.first = total - len(lines)
        log.lines.extend(lines)
        log.next = total
        return log

    def _new_flow_id(self) -> str:
        while True:
            fid = _new_id()
            if fid not in self._flows:
                return fid

    def _new_step_id(self, seen: set[str]) -> str:
        while True:
            sid = _new_id()
            if sid not in seen:
                return sid

    # -- validacao ------------------------------------------------------

    def _clean_name(self, value: Any) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", "O nome do fluxo precisa ser texto.")
        name = value.strip()
        if not 1 <= len(name) <= MAX_NAME:
            self._fail(400, "invalid",
                       f"O nome do fluxo precisa ter entre 1 e {MAX_NAME} caracteres.")
        return name

    def _clean_step_name(self, value: Any, index: int) -> str:
        if value is None:
            return f"Passo {index}"
        if not isinstance(value, str):
            self._fail(400, "invalid", f"O nome do passo {index} precisa ser texto.")
        name = value.strip()
        if not name:
            return f"Passo {index}"
        if len(name) > MAX_NAME:
            self._fail(400, "invalid",
                       f"O nome do passo {index} pode ter no maximo {MAX_NAME} caracteres.")
        return name

    def _clean_cwd(self, value: Any, index: int) -> str:
        if not isinstance(value, str) or not value.strip():
            self._fail(400, "invalid",
                       f"Informe a pasta de trabalho (cwd) do passo {index}.")
        expanded = os.path.expanduser(value.strip())
        if not os.path.isabs(expanded):
            self._fail(400, "invalid",
                       f"A pasta de trabalho do passo {index} precisa ser um caminho absoluto.")
        try:
            real = os.path.realpath(expanded)
        except (OSError, ValueError):
            self._fail(400, "invalid", f"Pasta de trabalho invalida no passo {index}.")
        if not os.path.isdir(real):
            self._fail(400, "invalid",
                       f"A pasta de trabalho do passo {index} nao existe ou nao e um diretorio.")
        return real

    def _clean_command(self, value: Any, index: int) -> str:
        if not isinstance(value, str):
            self._fail(400, "invalid", f"O comando do passo {index} precisa ser texto.")
        if not value.strip():
            self._fail(400, "invalid", f"Informe um comando para o passo {index}.")
        if len(value) > MAX_COMMAND:
            self._fail(400, "invalid",
                       f"O comando do passo {index} pode ter no maximo {MAX_COMMAND} caracteres.")
        return value

    def _clean_continue(self, value: Any, index: int) -> bool:
        if value is None:
            return False
        if not isinstance(value, bool):
            self._fail(400, "invalid",
                       f"continue_on_error do passo {index} precisa ser verdadeiro ou falso.")
        return value

    def _clean_steps(self, raw_steps: Any) -> list[dict[str, Any]]:
        if not isinstance(raw_steps, list):
            self._fail(400, "invalid", "Envie uma lista de passos.")
        if not 1 <= len(raw_steps) <= MAX_STEPS:
            self._fail(400, "invalid",
                       f"O fluxo precisa ter entre 1 e {MAX_STEPS} passos.")
        steps: list[dict[str, Any]] = []
        seen: set[str] = set()
        for index, raw in enumerate(raw_steps, start=1):
            if not isinstance(raw, dict):
                self._fail(400, "invalid", f"O passo {index} e invalido.")
            raw_id = raw.get("id")
            if isinstance(raw_id, str) and ID_RE.match(raw_id) and raw_id not in seen:
                sid = raw_id
            else:
                sid = self._new_step_id(seen)
            seen.add(sid)
            steps.append({
                "id": sid,
                "name": self._clean_step_name(raw.get("name"), index),
                "cwd": self._clean_cwd(raw.get("cwd"), index),
                "command": self._clean_command(raw.get("command"), index),
                "continue_on_error": self._clean_continue(raw.get("continue_on_error"), index),
            })
        return steps

    def _flow_locked(self, fid: Any) -> dict[str, Any]:
        if not isinstance(fid, str) or not fid:
            self._fail(400, "invalid", "Informe o id do fluxo.")
        flow = self._flows.get(fid)
        if flow is None:
            self._fail(404, "not_found", "Fluxo nao encontrado.")
        return flow

    def _is_running_locked(self, fid: str) -> bool:
        flow = self._flows.get(fid)
        proc = self._procs.get(fid)
        if proc is not None and proc.poll() is None:
            return True
        return bool(flow and flow["run"]["status"] == "running")

    # -- logs -----------------------------------------------------------

    def _close_log_locked(self, fid: str) -> None:
        handle = self._log_files.pop(fid, None)
        if handle is not None:
            try:
                handle.close()
            except OSError:
                pass

    def _open_log_locked(self, fid: str) -> None:
        self._ensure_logs_dir_locked()
        self._close_log_locked(fid)
        path = self._log_file(fid)
        handle = open(path, "w", encoding="utf-8")
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
        self._log_files[fid] = handle

    def _append_locked(self, fid: str, line: str) -> None:
        log = self._logs.get(fid)
        if log is None:
            log = _LogState()
            self._logs[fid] = log
        if len(log.lines) == MAX_BUFFER:
            log.first += 1
        log.lines.append(line)
        log.next += 1
        handle = self._log_files.get(fid)
        if handle is not None:
            try:
                handle.write(line + "\n")
                handle.flush()
            except OSError:
                pass

    def _log_stopped_locked(self, fid: str) -> None:
        """Grava a linha final de interrupcao uma unica vez, sempre por ultimo."""
        log = self._logs.get(fid)
        if log is None:
            log = _LogState()
            self._logs[fid] = log
        if log.stopped:
            return
        log.stopped = True
        self._append_locked(fid, "■ fluxo interrompido")

    # -- processos ------------------------------------------------------

    def _force_kill(self, fid: str, proc: subprocess.Popen) -> None:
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

    def _run_flow(self, fid: str, steps: list[dict[str, Any]],
                  started_event: threading.Event) -> None:
        total = len(steps)
        outcome = "success"
        fail_step: str | None = None
        exit_code: int | None = 0
        try:
            for index, step in enumerate(steps):
                with self._lock:
                    if fid not in self._flows:
                        return
                    if (fid in self._stop_requested
                            or self._flows[fid]["run"]["status"] == "stopped"):
                        outcome = "stopped"
                        break
                    flow = self._flows[fid]
                    flow["run"].update(status="running", pid=None,
                                       step_id=step["id"], step_index=index)
                    self._append_locked(fid, f'▶ passo {index + 1}/{total}: {step["name"]}')
                    self._persist_locked()
                try:
                    proc = subprocess.Popen(
                        [_shell(), "-lc", str(step["command"])],
                        cwd=str(step["cwd"]),
                        stdout=subprocess.PIPE,
                        stderr=subprocess.STDOUT,
                        text=True,
                        bufsize=1,
                        start_new_session=True,
                        errors="replace",
                    )
                except OSError:
                    outcome = "failed"
                    fail_step = step["name"]
                    exit_code = None
                    break
                with self._lock:
                    if fid not in self._flows:
                        try:
                            os.killpg(proc.pid, signal.SIGTERM)
                        except (ProcessLookupError, PermissionError):
                            pass
                        try:
                            proc.wait(timeout=1.0)
                        except subprocess.TimeoutExpired:
                            pass
                        return
                    self._procs[fid] = proc
                    self._flows[fid]["run"].update(pid=proc.pid, status="running")
                    self._persist_locked()
                started_event.set()
                try:
                    if proc.stdout is not None:
                        for raw in proc.stdout:
                            line = raw.rstrip("\r\n")
                            with self._lock:
                                self._append_locked(fid, line)
                finally:
                    if proc.stdout is not None:
                        try:
                            proc.stdout.close()
                        except OSError:
                            pass
                    code = proc.wait()
                with self._lock:
                    self._procs.pop(fid, None)
                    self._append_locked(fid,
                                        f'■ passo "{step["name"]}" saiu com código {code}')
                    self._persist_locked()
                    stopping = (fid in self._stop_requested
                                or (fid in self._flows
                                    and self._flows[fid]["run"]["status"] == "stopped"))
                exit_code = code
                if stopping:
                    outcome = "stopped"
                    break
                if code != 0 and not step["continue_on_error"]:
                    outcome = "failed"
                    fail_step = step["name"]
                    break

            with self._lock:
                flow = self._flows.get(fid)
                if flow is not None:
                    if outcome == "stopped":
                        flow["run"].update(status="stopped", pid=None,
                                           finished_at=time.time(),
                                           exit_code=exit_code)
                        self._log_stopped_locked(fid)
                    elif outcome == "failed":
                        flow["run"].update(status="failed", pid=None,
                                           finished_at=time.time(),
                                           exit_code=exit_code)
                        if exit_code is None:
                            self._append_locked(
                                fid, f'✖ fluxo falhou no passo "{fail_step}" (não foi possível iniciar)')
                        else:
                            self._append_locked(
                                fid, f'✖ fluxo falhou no passo "{fail_step}" (código {exit_code})')
                    else:
                        flow["run"].update(status="success", pid=None,
                                           finished_at=time.time(), exit_code=0)
                        self._append_locked(fid, "✔ fluxo concluído")
                    self._persist_locked()
                self._procs.pop(fid, None)
                self._stop_requested.discard(fid)
                self._close_log_locked(fid)
        finally:
            started_event.set()
            with self._lock:
                self._start_events.pop(fid, None)
                if self._threads.get(fid) is threading.current_thread():
                    self._threads.pop(fid, None)

    # -- API ------------------------------------------------------------

    def list_flows(self) -> dict[str, Any]:
        with self._lock:
            return {"flows": [self._copy_flow(flow) for flow in self._flows.values()]}

    def save_flow(self, body: dict[str, Any]) -> dict[str, Any]:
        name = self._clean_name(body.get("name"))
        steps = self._clean_steps(body.get("steps"))
        raw_id = body.get("id")
        now = _now()
        with self._lock:
            if raw_id in (None, ""):
                fid = self._new_flow_id()
                flow = {
                    "id": fid,
                    "name": name,
                    "steps": steps,
                    "created_at": now,
                    "updated_at": now,
                    "run": _new_run(),
                }
                self._flows[fid] = flow
                self._logs[fid] = _LogState()
            else:
                if not isinstance(raw_id, str):
                    self._fail(400, "invalid", "id do fluxo invalido.")
                flow = self._flow_locked(raw_id)
                fid = flow["id"]
                if self._is_running_locked(fid):
                    self._fail(409, "running", "Este fluxo esta rodando; pare antes de editar.")
                flow.update(name=name, steps=steps, updated_at=now)
            self._persist_locked()
            return self._copy_flow(flow)

    def delete_flow(self, fid: Any) -> dict[str, Any]:
        with self._lock:
            flow = self._flow_locked(fid)
            key = flow["id"]
            proc = self._procs.get(key)
            running = self._is_running_locked(key)
        if running:
            self.stop_flow(key)
            if proc is not None:
                try:
                    proc.wait(timeout=KILL_GRACE + 1.0)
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
            self._flows.pop(key, None)
            self._logs.pop(key, None)
            self._procs.pop(key, None)
            self._stop_requested.discard(key)
            self._close_log_locked(key)
            thread = self._threads.pop(key, None)
            self._start_events.pop(key, None)
            self._persist_locked()
            flows = [self._copy_flow(f) for f in self._flows.values()]
        if thread is not None and thread is not threading.current_thread():
            thread.join(timeout=1.0)
        try:
            self._log_file(key).unlink()
        except OSError:
            pass
        return {"deleted": True, "flows": flows}

    def start_flow(self, fid: Any) -> dict[str, Any]:
        with self._lock:
            flow = self._flow_locked(fid)
            key = flow["id"]
            if self._is_running_locked(key):
                self._fail(409, "already_running", "Este fluxo ja esta rodando.")
            steps = [dict(step) for step in flow["steps"]]
            if not steps:
                self._fail(400, "invalid", "O fluxo nao tem passos.")
            # Valida todos os diretorios antes de executar qualquer coisa.
            for step in steps:
                cwd = step.get("cwd")
                if (not isinstance(cwd, str) or not os.path.isabs(cwd)
                        or not os.path.isdir(cwd)):
                    self._fail(
                        400, "invalid_cwd",
                        f'A pasta de trabalho do passo "{step.get("name")}" nao existe '
                        "ou nao e um diretorio.")
                command = step.get("command")
                if not isinstance(command, str) or not command.strip():
                    self._fail(400, "invalid",
                               f'O passo "{step.get("name")}" nao tem comando.')
            old_log = self._logs.get(key)
            generation = (old_log.generation if old_log is not None else 0) + 1
            self._logs[key] = _LogState(generation=generation)
            try:
                self._open_log_locked(key)
            except OSError:
                self._logs.pop(key, None)
                self._fail(500, "log_error", "Nao foi possivel abrir o arquivo de log.")
            self._stop_requested.discard(key)
            now = time.time()
            flow["run"].update(
                status="running", pid=None,
                step_id=steps[0]["id"], step_index=0,
                started_at=now, finished_at=None, exit_code=None,
            )
            self._append_locked(key, f'▶ fluxo "{flow["name"]}" iniciado')
            self._persist_locked()
            event = threading.Event()
            self._start_events[key] = event
            thread = threading.Thread(
                target=self._run_flow, args=(key, steps, event), daemon=True,
                name=f"terminals-flow-{key}",
            )
            self._threads[key] = thread
        thread.start()
        event.wait(timeout=1.0)
        with self._lock:
            current = self._flows.get(key)
            return self._copy_flow(current if current is not None else flow)

    def stop_flow(self, fid: Any) -> dict[str, Any]:
        with self._lock:
            flow = self._flow_locked(fid)
            key = flow["id"]
            proc = self._procs.get(key)
            alive = proc is not None and proc.poll() is None
            if flow["run"]["status"] != "running" and not alive:
                return self._copy_flow(flow)
            self._stop_requested.add(key)
            if flow["run"]["status"] != "stopped":
                flow["run"].update(status="stopped", finished_at=time.time())
                self._persist_locked()
            if proc is None:
                # Sem processo ativo (entre passos): nao havera linha de saida depois.
                self._log_stopped_locked(key)
            thread = self._threads.get(key)
            pid = proc.pid if proc is not None else None
        if pid is not None:
            try:
                os.killpg(pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                try:
                    proc.terminate()
                except OSError:
                    pass
            threading.Thread(
                target=self._force_kill, args=(key, proc), daemon=True,
                name=f"terminals-kill-{key}",
            ).start()
            try:
                proc.wait(timeout=STOP_WAIT)
            except subprocess.TimeoutExpired:
                pass
            if (proc.poll() is not None and thread is not None
                    and thread is not threading.current_thread()):
                # Deixa a thread de leitura gravar a linha de saida e a interrupcao.
                thread.join(timeout=1.0)
        with self._lock:
            current = self._flows.get(key)
            if current is None:
                return self._copy_flow(flow)
            if proc is not None and proc.poll() is not None:
                current["run"].update(pid=None, exit_code=proc.returncode)
                if thread is None or not thread.is_alive():
                    self._log_stopped_locked(key)
                self._persist_locked()
            return self._copy_flow(current)

    def logs(self, fid: Any, after: Any) -> dict[str, Any]:
        try:
            index = int(after or 0)
        except (TypeError, ValueError):
            self._fail(400, "invalid", "Parametro after invalido.")
        with self._lock:
            flow = self._flow_locked(fid)
            key = flow["id"]
            log = self._logs.get(key)
            if log is None:
                log = _LogState()
                self._logs[key] = log
            first = log.first
            next_index = log.next
            truncated = index < first or index > next_index
            start = min(max(index, first), next_index)
            offset = start - first
            lines = list(log.lines)[offset:offset + MAX_LOG_LINES]
            next_page = start + len(lines)
            run = flow["run"]
            return {
                "id": key,
                "name": flow["name"],
                "status": run["status"],
                "running": run["status"] == "running",
                "step_id": run["step_id"],
                "step_index": run["step_index"],
                "exit_code": run["exit_code"],
                "generation": log.generation,
                "first": first,
                "next": next_page,
                "truncated": truncated,
                "lines": lines,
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
        """Encerra processos e threads (usado nos testes e num desligamento limpo)."""
        changed = False
        with self._lock:
            items = list(self._procs.items())
            for fid, proc in items:
                self._stop_requested.add(fid)
                flow = self._flows.get(fid)
                if flow is not None and flow["run"]["status"] == "running":
                    flow["run"].update(status="stopped", finished_at=time.time())
                    changed = True
                if proc.poll() is None:
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except (ProcessLookupError, PermissionError):
                        try:
                            proc.terminate()
                        except OSError:
                            pass
            if changed:
                self._persist_locked()
        for fid, proc in items:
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
                flow = self._flows.get(fid)
                if flow is not None:
                    flow["run"].update(pid=None, exit_code=proc.returncode)
                    if flow["run"]["status"] == "running":
                        flow["run"].update(status="stopped", finished_at=time.time())
                    self._persist_locked()
                    changed = True
                self._procs.pop(fid, None)
                self._stop_requested.discard(fid)
        for thread in list(self._threads.values()):
            if thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=1.0)
        with self._lock:
            self._threads.clear()
            for fid, _proc in items:
                flow = self._flows.get(fid)
                if flow is not None and flow["run"]["status"] == "stopped":
                    self._log_stopped_locked(fid)
            for fid in list(self._log_files):
                self._close_log_locked(fid)
            for flow in self._flows.values():
                if flow["run"]["status"] == "running":
                    flow["run"].update(status="stopped", pid=None,
                                       finished_at=time.time())
                    changed = True
            if changed:
                try:
                    self._persist_locked()
                except OSError:
                    pass


# Compatibilidade com o nome antigo (testes/consumidores internos).
TerminalManager = FlowManager


def register(ctx):
    manager = FlowManager(ctx.ApiError)
    services = getattr(ctx, "services", None)
    if services is not None:
        services["terminals"] = manager

    def flows(req):
        return manager.list_flows()

    def save(req):
        return {"flow": manager.save_flow(req.json or {})}

    def delete(req):
        return manager.delete_flow(req.query.get("id"))

    def start(req):
        return {"flow": manager.start_flow((req.json or {}).get("id"))}

    def stop(req):
        return {"flow": manager.stop_flow((req.json or {}).get("id"))}

    def logs(req):
        return manager.logs(req.query.get("id"), req.query.get("after"))

    def browse(req):
        return manager.browse(req.query.get("path"))

    return [
        Route("GET", "/flows", flows, "terminals"),
        Route("POST", "/flows", save, "terminals"),
        Route("DELETE", "/flows", delete, "terminals"),
        Route("POST", "/flows/start", start, "terminals"),
        Route("POST", "/flows/stop", stop, "terminals"),
        Route("GET", "/flows/logs", logs, "terminals"),
        Route("GET", "/browse", browse, "terminals"),
    ]
