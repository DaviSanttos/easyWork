"""Roda o Claude Code (`claude -p`) em segundo plano com uma skill sua.

Seguranca (aplicada pelo proprio claude, nao so por convencao):
- `--permission-mode dontAsk`: tudo que nao estiver na allowlist e recusado, sem perguntar.
- allowlist so de leitura (Read/Grep/Glob, `gh pr view|diff|checks`, `git log|show|grep`).
- denylist explicita de escrita (Edit/Write, `gh api`, `gh pr review|comment|merge`, git push/commit).
"""

from __future__ import annotations

import json
import os
import shutil
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from . import paths

TIMEOUT_S = 15 * 60
MAX_PROGRESS = 80
MAX_CONCURRENT = 2

ALLOWED = [
    "Read", "Grep", "Glob",
    "Bash(gh pr view:*)", "Bash(gh pr diff:*)", "Bash(gh pr checks:*)", "Bash(gh issue view:*)",
    "Bash(git log:*)", "Bash(git show:*)", "Bash(git grep:*)", "Bash(git diff:*)", "Bash(git ls-files:*)",
]
DENIED = [
    "Edit", "Write", "NotebookEdit",
    "Bash(gh api:*)", "Bash(gh pr review:*)", "Bash(gh pr comment:*)", "Bash(gh pr merge:*)",
    "Bash(gh pr edit:*)", "Bash(gh pr close:*)", "Bash(gh issue comment:*)", "Bash(gh issue edit:*)",
    "Bash(git push:*)", "Bash(git commit:*)", "Bash(git checkout:*)", "Bash(git reset:*)",
]


def claude_bin() -> str | None:
    return shutil.which(os.environ.get("EASYWORK_CLAUDE", "claude"))


def _runs_dir() -> Path:
    return paths.home() / "runs"


def _summarize_tool(name: str, inp: dict[str, Any]) -> str:
    detail = inp.get("command") or inp.get("file_path") or inp.get("pattern") or inp.get("path") or ""
    return f"{name}: {str(detail)[:150]}".strip()


class RunStore:
    def __init__(self) -> None:
        self._runs: dict[str, dict[str, Any]] = {}
        self._procs: dict[str, subprocess.Popen] = {}
        self._lock = threading.Lock()

    # -- persistencia -------------------------------------------------
    def _save(self, run: dict[str, Any]) -> None:
        d = _runs_dir()
        d.mkdir(mode=0o700, parents=True, exist_ok=True)
        tmp = d / f".{run['id']}.tmp"
        tmp.write_text(json.dumps(run), encoding="utf-8")
        os.replace(tmp, d / f"{run['id']}.json")

    def _load_disk(self) -> list[dict[str, Any]]:
        out = []
        d = _runs_dir()
        if d.is_dir():
            for f in d.glob("*.json"):
                try:
                    out.append(json.loads(f.read_text(encoding="utf-8")))
                except (OSError, ValueError):
                    continue
        return out

    # -- consulta -----------------------------------------------------
    def get(self, run_id: str) -> dict[str, Any] | None:
        with self._lock:
            run = self._runs.get(run_id)
            if run:
                return dict(run)
        for r in self._load_disk():
            if r.get("id") == run_id:
                if r.get("status") == "running":  # processo morreu com o servidor
                    r["status"], r["error"] = "failed", "Interrompido (o servidor reiniciou)."
                return r
        return None

    def latest_by_key(self, kind: str) -> dict[str, dict[str, Any]]:
        """Ultima execucao por chave (ex.: PR) — so o resumo, sem relatorio."""
        runs = {r["id"]: r for r in self._load_disk()}
        with self._lock:
            runs.update({k: dict(v) for k, v in self._runs.items()})
        best: dict[str, dict[str, Any]] = {}
        for r in runs.values():
            if r.get("kind") != kind:
                continue
            if r.get("status") == "running" and r["id"] not in self._runs:
                r["status"], r["error"] = "failed", "Interrompido (o servidor reiniciou)."
            if r["key"] not in best or r["started"] > best[r["key"]]["started"]:
                best[r["key"]] = r
        return {k: {f: v.get(f) for f in ("id", "key", "status", "started", "ended", "cost", "rc_count")}
                for k, v in best.items()}

    def list_active(self, kind: str) -> list[dict[str, Any]]:
        """Execucoes em andamento (running), mais recentes primeiro."""
        runs = {r["id"]: r for r in self._load_disk()}
        with self._lock:
            runs.update({k: dict(v) for k, v in self._runs.items()})
        out = []
        for r in runs.values():
            if r.get("kind") != kind or r.get("status") != "running":
                continue
            if r["id"] not in self._runs:
                continue
            out.append(dict(r))
        out.sort(key=lambda r: r.get("started") or 0, reverse=True)
        return out

    # -- execucao -----------------------------------------------------
    def start(self, *, kind: str, key: str, label: str, prompt: str, cwd: Path,
              add_dirs: list[Path], model: str | None = None, meta: dict[str, Any] | None = None) -> dict[str, Any]:
        binary = claude_bin()
        if not binary:
            raise RuntimeError("claude nao encontrado no PATH")
        with self._lock:
            running = [r for r in self._runs.values() if r["status"] == "running"]
            if any(r["key"] == key and r["kind"] == kind for r in running):
                raise ValueError("Ja existe uma revisao rodando para este item.")
            if len(running) >= MAX_CONCURRENT:
                raise ValueError(f"Ha {len(running)} execucoes em andamento. Espere uma terminar.")
            run = {
                "id": uuid.uuid4().hex[:12], "kind": kind, "key": key, "label": label,
                "status": "running", "started": time.time(), "ended": None,
                "progress": [], "result": None, "error": None, "cost": None, "meta": meta or {},
            }
            self._runs[run["id"]] = run
        self._save(run)
        cmd = [binary, "-p", prompt, "--output-format", "stream-json", "--verbose",
               "--no-session-persistence", "--permission-mode", "dontAsk",
               "--allowedTools", *ALLOWED, "--disallowedTools", *DENIED]
        for d in add_dirs:
            if d.is_dir():
                cmd += ["--add-dir", str(d)]
        if model:
            cmd += ["--model", model]
        threading.Thread(target=self._worker, args=(run["id"], cmd, cwd), daemon=True).start()
        return dict(run)

    def start_external(self, *, kind: str, key: str, label: str,
                       worker, meta: dict[str, Any] | None = None) -> dict[str, Any]:
        """Roda `worker(run_id) -> str` numa thread, sem subprocesso (ex.: API de IA)."""
        with self._lock:
            running = [r for r in self._runs.values() if r["status"] == "running"]
            if any(r["key"] == key and r["kind"] == kind for r in running):
                raise ValueError("Ja existe uma revisao rodando para este item.")
            if len(running) >= MAX_CONCURRENT:
                raise ValueError(f"Ha {len(running)} execucoes em andamento. Espere uma terminar.")
            run = {
                "id": uuid.uuid4().hex[:12], "kind": kind, "key": key, "label": label,
                "status": "running", "started": time.time(), "ended": None,
                "progress": [], "result": None, "error": None, "cost": None,
                "meta": {**(meta or {}), "external": True},
            }
            self._runs[run["id"]] = run
        self._save(run)
        threading.Thread(target=self._external_worker, args=(run["id"], worker), daemon=True).start()
        return dict(run)

    def _external_worker(self, run_id: str, worker) -> None:
        def on_timeout() -> None:
            self._external_finish(run_id, "failed", error="Tempo esgotado (15 min).", timed_out=True)

        timer = threading.Timer(TIMEOUT_S, on_timeout)
        timer.start()
        try:
            result = worker(run_id)
        except Exception as e:  # noqa: BLE001 - a mensagem vai para o run, nao para o log
            timer.cancel()
            self._external_finish(run_id, "failed", error=str(e)[:500])
            return
        timer.cancel()
        self._external_finish(run_id, "done", result=str(result or ""))

    def _external_finish(self, run_id: str, status: str, **fields: Any) -> None:
        """So conclui se o run ainda estiver rodando: cancelamento/timeout vencem."""
        with self._lock:
            run = self._runs.get(run_id)
            if not run or run["status"] != "running":
                return
            run.update(status=status, ended=time.time(), **fields)
            snapshot = dict(run)
        self._save(snapshot)

    def _update(self, run_id: str, **fields: Any) -> None:
        with self._lock:
            self._runs[run_id].update(fields)

    def _progress(self, run_id: str, line: str) -> None:
        with self._lock:
            p = self._runs[run_id]["progress"]
            p.append(line)
            del p[:-MAX_PROGRESS]

    def _worker(self, run_id: str, cmd: list[str], cwd: Path) -> None:
        result, is_error, cost, tail = None, False, None, []
        timed_out = False
        try:
            proc = subprocess.Popen(
                cmd, cwd=str(cwd if cwd.is_dir() else Path.home()), stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                start_new_session=True,
            )
            self._procs[run_id] = proc

            def on_timeout() -> None:
                nonlocal timed_out
                timed_out = True
                self._kill(run_id)

            timer = threading.Timer(TIMEOUT_S, on_timeout)
            timer.start()
            for raw in proc.stdout:  # type: ignore[union-attr]
                raw = raw.strip()
                try:
                    d = json.loads(raw)
                except ValueError:
                    if raw:
                        tail = (tail + [raw[:200]])[-5:]
                    continue
                if d.get("type") == "assistant":
                    for c in d.get("message", {}).get("content", []):
                        if c.get("type") == "tool_use":
                            self._progress(run_id, _summarize_tool(c.get("name", "?"), c.get("input") or {}))
                elif d.get("type") == "result":
                    result, is_error, cost = d.get("result"), bool(d.get("is_error")), d.get("total_cost_usd")
            rc = proc.wait()
            timer.cancel()
            proc.stdout.close()  # type: ignore[union-attr]
        except Exception as e:  # noqa: BLE001
            self._update(run_id, status="failed", ended=time.time(), error=f"Falha ao iniciar: {e}")
            self._finish(run_id)
            return
        finally:
            self._procs.pop(run_id, None)
        with self._lock:
            cancelled = self._runs[run_id].get("cancelled")
        if cancelled:
            self._update(run_id, status="cancelled", ended=time.time())
        elif timed_out:
            self._update(run_id, status="failed", ended=time.time(), error="Tempo esgotado (15 min).")
        elif result and not is_error and rc == 0:
            self._update(run_id, status="done", ended=time.time(), result=result, cost=cost)
        else:
            msg = (result or " | ".join(tail) or f"claude saiu com codigo {rc}")[:500]
            self._update(run_id, status="failed", ended=time.time(), error=msg, cost=cost)
        self._finish(run_id)

    def _finish(self, run_id: str) -> None:
        with self._lock:
            run = dict(self._runs[run_id])
        self._save(run)

    def _kill(self, run_id: str) -> None:
        proc = self._procs.get(run_id)
        if proc and proc.poll() is None:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
            except (ProcessLookupError, PermissionError):
                pass

    def cancel(self, run_id: str) -> bool:
        snapshot = None
        with self._lock:
            run = self._runs.get(run_id)
            if not run or run["status"] != "running":
                return False
            run["cancelled"] = True
            if (run.get("meta") or {}).get("external"):
                # Sem subprocesso para matar: conclui agora e ignora o retorno tardio da thread.
                run.update(status="cancelled", ended=time.time())
                snapshot = dict(run)
        if snapshot is not None:
            self._save(snapshot)
        else:
            self._kill(run_id)
        return True

    def update_meta(self, run_id: str, **meta: Any) -> None:
        """Guarda dados derivados (RCs parseadas etc.) na execucao e no disco."""
        with self._lock:
            run = self._runs.get(run_id)
            if run is not None:
                run["meta"].update(meta)
                snapshot = dict(run)
            else:
                snapshot = None
        if snapshot is None:
            for r in self._load_disk():
                if r.get("id") == run_id:
                    r.setdefault("meta", {}).update(meta)
                    snapshot = r
        if snapshot:
            self._save(snapshot)
