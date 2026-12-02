"""GitHub somente leitura, via `gh` CLI.

O EasyWork nao guarda token nenhum: usa o login que ja existe no `gh`
(`gh auth login`). Nunca chama `gh auth token`.

Garantias no codigo:
- REST: so GET (`gh api --method GET`).
- GraphQL: so query; mutation/subscription sao recusadas antes de chamar o gh.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.parse
from typing import Any, Callable

CACHE_TTL = 60.0

_WRITE_OP = re.compile(r"\b(mutation|subscription)\b", re.I)
_SCOPES_LINE = re.compile(r"Token scopes:\s*(.*)")
_QUOTED = re.compile(r"'([^']+)'")
_NEEDED_SCOPE = re.compile(r"\['([^']+)'\]")


class GitHubError(Exception):
    def __init__(self, status: int, code: str, message: str, fix: str | None = None):
        super().__init__(message)
        self.status, self.code, self.message, self.fix = status, code, message, fix


Runner = Callable[[list[str], bytes | None], tuple[int, bytes, bytes]]


def _gh_runner(args: list[str], stdin: bytes | None) -> tuple[int, bytes, bytes]:
    if shutil.which("gh") is None:
        raise GitHubError(
            412, "gh_missing", "O GitHub CLI (gh) nao esta instalado.",
            fix="Instale em https://cli.github.com e rode: gh auth login",
        )
    env = {**os.environ, "GH_PROMPT_DISABLED": "1", "NO_COLOR": "1"}
    try:
        p = subprocess.run(["gh", *args], input=stdin, capture_output=True, timeout=30, env=env)
    except subprocess.TimeoutExpired:
        raise GitHubError(504, "timeout", "O GitHub demorou para responder.") from None
    return p.returncode, p.stdout, p.stderr


def fix_for_scopes(scopes: list[str]) -> str:
    return "gh auth refresh -h github.com -s " + ",".join(scopes)


def _classify(text: str) -> GitHubError:
    low = text.lower()
    if "scope" in low:
        needed = sorted(set(_NEEDED_SCOPE.findall(text))) or ["read:project"]
        return GitHubError(
            403, "missing_scope",
            f"Falta permissao no gh: {', '.join(needed)}.",
            fix=fix_for_scopes(needed),
        )
    if "not logged" in low or "gh auth login" in low:
        return GitHubError(401, "not_logged_in", "O gh nao esta logado.", fix="gh auth login")
    if "rate limit" in low:
        return GitHubError(429, "rate_limited", "Limite de requisicoes do GitHub atingido. Tente mais tarde.")
    if "not_found" in low or "not found" in low or "404" in low or "could not resolve" in low:
        return GitHubError(404, "not_found", "Nao encontrado, ou sem acesso a este recurso.")
    if "forbidden" in low or "403" in low or "resource not accessible" in low:
        return GitHubError(403, "forbidden", "Sem acesso a este recurso com o seu login do gh.")
    return GitHubError(502, "upstream", "O GitHub respondeu com erro. Veja o terminal do servidor.")


class GitHub:
    def __init__(self, runner: Runner | None = None):
        self._run = runner or _gh_runner
        self._cache: dict[str, tuple[float, Any]] = {}
        self._lock = threading.Lock()

    # -- baixo nivel ---------------------------------------------------
    def _call(self, args: list[str], stdin: bytes | None = None) -> Any:
        rc, out, err = self._run(args, stdin)
        text = (err + b"\n" + out).decode("utf-8", "replace")
        if rc != 0:
            raise _classify(text)
        body = out.decode("utf-8", "replace").strip()
        if not body:
            return None
        try:
            return json.loads(body)
        except ValueError:
            raise GitHubError(502, "upstream", "Resposta invalida do gh.") from None

    def _cached(self, key: str, refresh: bool, fn: Callable[[], Any]) -> Any:
        now = time.time()
        with self._lock:
            hit = self._cache.get(key)
            if hit and not refresh and now - hit[0] < CACHE_TTL:
                return hit[1]
        value = fn()
        with self._lock:
            self._cache[key] = (now, value)
        return value

    # -- publico ---------------------------------------------------------
    def rest_get(self, path: str, params: dict[str, Any] | None = None, refresh: bool = False) -> Any:
        if not path.startswith("/") or ".." in path or "?" in path:
            raise ValueError("path invalido")
        qs = urllib.parse.urlencode(params or {}, doseq=True)
        endpoint = path + (f"?{qs}" if qs else "")
        return self._cached(
            "GET " + endpoint, refresh,
            lambda: self._call(["api", "--method", "GET", endpoint]),
        )

    def rest_get_page(self, path: str, params: dict[str, Any] | None = None, refresh: bool = False) -> dict[str, Any]:
        """GET paginado: devolve {"data": [...], "next": cursor|None} (cursor vem do header Link)."""
        if not path.startswith("/") or ".." in path or "?" in path:
            raise ValueError("path invalido")
        qs = urllib.parse.urlencode(params or {}, doseq=True)
        endpoint = path + (f"?{qs}" if qs else "")

        def go() -> dict[str, Any]:
            rc, out, err = self._run(["api", "--method", "GET", "-i", endpoint], None)
            if rc != 0:
                raise _classify((err + b"\n" + out).decode("utf-8", "replace"))
            raw = out.decode("utf-8", "replace")
            head, sep, body = raw.partition("\r\n\r\n")
            if not sep:
                head, sep, body = raw.partition("\n\n")
            nxt = None
            m = re.search(r"^link:\s*(.+)$", head, re.I | re.M)
            if m:
                for part in m.group(1).split(","):
                    if 'rel="next"' in part:
                        u = re.search(r"<([^>]+)>", part)
                        if u:
                            q = urllib.parse.parse_qs(urllib.parse.urlparse(u.group(1)).query)
                            nxt = (q.get("after") or [None])[0]
            try:
                data = json.loads(body) if body.strip() else None
            except ValueError:
                raise GitHubError(502, "upstream", "Resposta invalida do gh.") from None
            return {"data": data, "next": nxt}

        return self._cached("PAGE " + endpoint, refresh, go)

    def graphql(self, query: str, variables: dict[str, Any] | None = None, refresh: bool = False) -> Any:
        q = query.strip()
        if not q.startswith(("query", "{")) or _WRITE_OP.search(q):
            raise ValueError("somente queries GraphQL sao permitidas (modo leitura)")
        vars_ = variables or {}
        body = json.dumps({"query": q, "variables": vars_}).encode()

        def go() -> Any:
            data = self._call(["api", "graphql", "--input", "-"], body)
            if not isinstance(data, dict):
                raise GitHubError(502, "upstream", "Resposta GraphQL invalida.")
            errs = data.get("errors") or []
            if errs:
                text = json.dumps(errs)
                # erro de escopo vem junto com dados parciais: avisa mesmo assim
                if "scope" in text.lower() or not data.get("data"):
                    raise _classify(text)
            return data.get("data") or {}

        key = "GQL " + q + json.dumps(vars_, sort_keys=True)
        return self._cached(key, refresh, go)

    def viewer(self, refresh: bool = False) -> dict[str, Any]:
        return self.graphql("query { viewer { login name } }", refresh=refresh)["viewer"]

    def status(self, refresh: bool = False) -> dict[str, Any]:
        """Estado do gh: logado? quais escopos? Nao devolve token (nem existe aqui)."""

        def go() -> dict[str, Any]:
            rc, out, err = self._run(["auth", "status"], None)
            text = (err + b"\n" + out).decode("utf-8", "replace")
            if rc != 0:
                return {"ok": False, "reason": "not_logged_in",
                        "message": "O gh nao esta logado.", "fix": "gh auth login"}
            m = _SCOPES_LINE.search(text)
            scopes = _QUOTED.findall(m.group(1)) if m else []
            viewer = self.viewer(refresh=True)
            return {"ok": True, "viewer": viewer, "scopes": scopes}

        return self._cached("STATUS", refresh, go)
