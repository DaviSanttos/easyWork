"""Backend do modulo daily: autocomplete de issues e persistencia por dia.

Rotas (todas sob /api/m/daily):
- GET /search?q=...                    autocomplete de issues via @
- GET /day?date=YYYY-MM-DD             daily de um dia
- PUT /day                             grava a daily de um dia
- GET /days                            historico (mais recentes primeiro)

Persistencia:
- ~/.easywork/daily/<date>.json        (diretorio 0700, arquivo 0600)

As escritas sao atomicas (tmp + os.replace). O localStorage do navegador
continua sendo um espelho/cache dos dias.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from datetime import date as date_cls, datetime, timezone
from pathlib import Path
from typing import Any

from easywork.app import Route

try:  # caminho oficial do nucleo; fallback para versoes antigas
    from easywork import paths as _paths
except ImportError:  # pragma: no cover - apenas compatibilidade
    _paths = None

Q_SEARCH = """
query($q: String!, $n: Int!) {
  search(query: $q, type: ISSUE, first: $n) {
    nodes {
      ... on Issue {
        number title url state
        repository { nameWithOwner }
      }
    }
  }
}"""

ORG_RE = re.compile(r"^[A-Za-z0-9-]{1,39}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
QUERY_RE = re.compile(r"^[\w.@/ :+#-]{1,120}$")

DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
SECTION_IDS = ("yesterday", "today", "blockers")
MAX_LINES = 100
MAX_LINE_CHARS = 2_000
MAX_DAYS = 60
PREVIEW_CHARS = 120

_LOCK = threading.RLock()


def _home() -> Path:
    """Casa do EasyWork, respeitando EASYWORK_HOME quando o nucleo existe."""
    if _paths is not None:
        return _paths.home()
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def _daily_dir() -> Path:
    return _home() / "daily"


def _day_path(day: str) -> Path:
    return _daily_dir() / f"{day}.json"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def normalize_issue(node: dict[str, Any], fallback_repo: str = "") -> dict[str, Any] | None:
    if not isinstance(node, dict) or not isinstance(node.get("number"), int):
        return None
    repository = node.get("repository") or {}
    return {
        "number": node["number"],
        "title": str(node.get("title") or ""),
        "url": str(node.get("url") or ""),
        "state": str(node.get("state") or "").lower(),
        "repo": str(repository.get("nameWithOwner") or fallback_repo),
    }


def _empty_sections() -> dict[str, list[str]]:
    return {sid: [] for sid in SECTION_IDS}


def _read_day(day: str) -> dict[str, Any] | None:
    path = _day_path(day)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict):
        return None
    sections = raw.get("sections")
    clean = _empty_sections()
    if isinstance(sections, dict):
        for sid in SECTION_IDS:
            items = sections.get(sid)
            if isinstance(items, list):
                clean[sid] = [line for line in items if isinstance(line, str)][:MAX_LINES]
    updated = raw.get("updated_at")
    if not isinstance(updated, str) or not updated:
        try:
            updated = datetime.fromtimestamp(
                path.stat().st_mtime, tz=timezone.utc
            ).isoformat(timespec="seconds")
        except OSError:
            updated = None
    return {
        "date": day,
        "exists": True,
        "sections": clean,
        "updated_at": updated,
    }


def _write_day(day: str, sections: dict[str, list[str]], updated_at: str) -> None:
    directory = _daily_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass

    path = _day_path(day)
    record = {"date": day, "sections": sections, "updated_at": updated_at}
    fd, tmp = tempfile.mkstemp(dir=str(directory), prefix=f".{day}.", suffix=".tmp", text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(record, fh, ensure_ascii=False, indent=2, sort_keys=True)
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


def register(ctx):
    def bad(message: str) -> None:
        raise ctx.ApiError(400, "invalid", message)

    def clean_date(value: Any) -> str:
        if not isinstance(value, str) or not DATE_RE.match(value):
            bad("Data invalida. Use YYYY-MM-DD.")
        try:
            parsed = date_cls.fromisoformat(value)
        except ValueError:
            bad("Data invalida. Use YYYY-MM-DD.")
        if parsed.isoformat() != value:  # descarta anos invalidos/zeros
            bad("Data invalida. Use YYYY-MM-DD.")
        return value

    def clean_sections(value: Any) -> dict[str, list[str]]:
        if not isinstance(value, dict):
            bad("Secoes invalidas.")
        unknown = set(value) - set(SECTION_IDS)
        if unknown:
            bad("Secao desconhecida.")
        out: dict[str, list[str]] = {}
        for sid in SECTION_IDS:
            items = value.get(sid, [])
            if not isinstance(items, list):
                bad(f"A secao {sid} precisa ser uma lista de textos.")
            if len(items) > MAX_LINES:
                bad(f"A secao {sid} pode ter no maximo {MAX_LINES} linhas.")
            clean: list[str] = []
            for line in items:
                if not isinstance(line, str):
                    bad(f"Cada linha da secao {sid} precisa ser texto.")
                if len(line) > MAX_LINE_CHARS:
                    bad(f"Cada linha pode ter no maximo {MAX_LINE_CHARS} caracteres.")
                clean.append(line)
            out[sid] = clean
        return out

    def search(req):
        raw = (req.query.get("q") or "").strip()
        # A UI manda o texto depois do "@"; aceite tambem "@Issue 2403" direto na API.
        q = re.sub(r"^@\s*", "", raw)
        q = re.sub(r"^issue\s*#?\s*", "", q, flags=re.I).lstrip("#").strip()
        if not QUERY_RE.match(q):
            raise ctx.ApiError(400, "invalid", "Busca invalida.")
        try:
            limit = int(req.query.get("limit") or 8)
        except (TypeError, ValueError):
            limit = 8
        limit = max(1, min(limit, 10))

        cfg = ctx.config()
        org = str(cfg.get("org") or "").strip()
        repo = str(cfg.get("repo") or "").strip()

        # Numero exato: resolve direto no repositorio configurado (ex.: @Issue 2039).
        if q.isdigit() and REPO_RE.match(repo):
            issue = ctx.github.rest_get(f"/repos/{repo}/issues/{int(q)}", refresh=req.refresh)
            if isinstance(issue, dict) and not issue.get("pull_request"):
                item = normalize_issue({
                    "number": issue.get("number"),
                    "title": issue.get("title"),
                    "url": issue.get("html_url"),
                    "state": issue.get("state"),
                }, fallback_repo=repo)
                return {"items": [item] if item else []}
            return {"items": []}

        if len(q) < 2:
            return {"items": []}
        scope = ""
        if ORG_RE.match(org):
            scope = f" org:{org}"
        elif REPO_RE.match(repo):
            scope = f" repo:{repo}"
        query = f"is:issue in:title {q}{scope} sort:updated-desc"
        data = ctx.github.graphql(Q_SEARCH, {"q": query, "n": limit}, refresh=req.refresh)
        nodes = ((data.get("search") or {}).get("nodes") or [])
        items = [item for node in nodes if (item := normalize_issue(node))]
        return {"items": items[:limit]}

    def get_day(req):
        day = clean_date(req.query.get("date"))
        found = _read_day(day)
        if found is None:
            return {
                "date": day,
                "exists": False,
                "sections": _empty_sections(),
                "updated_at": None,
            }
        return found

    def put_day(req):
        body = req.json if isinstance(req.json, dict) else {}
        day = clean_date(body.get("date"))
        sections = clean_sections(body.get("sections"))
        updated_at = _now_iso()
        with _LOCK:
            _write_day(day, sections, updated_at)
        return {
            "date": day,
            "exists": True,
            "sections": sections,
            "updated_at": updated_at,
        }

    def list_days(req):
        directory = _daily_dir()
        try:
            entries = list(directory.iterdir())
        except OSError:
            entries = []
        days: list[dict[str, Any]] = []
        for path in entries:
            if not path.is_file() or path.suffix != ".json":
                continue
            day = path.stem
            if not DATE_RE.match(day):
                continue
            try:
                date_cls.fromisoformat(day)
            except ValueError:
                continue
            found = _read_day(day)
            if found is None:
                continue
            preview = ""
            for line in found["sections"]["today"]:
                text = line.strip()
                if text:
                    preview = text[:PREVIEW_CHARS]
                    break
            days.append({
                "date": day,
                "updated_at": found["updated_at"],
                "preview": preview,
            })
        days.sort(key=lambda item: item["date"], reverse=True)
        return {"days": days[:MAX_DAYS]}

    return [
        Route("GET", "/search", search, "daily"),
        Route("GET", "/day", get_day, "daily"),
        Route("PUT", "/day", put_day, "daily"),
        Route("GET", "/days", list_days, "daily"),
    ]
