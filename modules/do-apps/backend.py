"""Backend do modulo do-apps — leitura do App Platform da DigitalOcean."""

from __future__ import annotations

import gzip
import json
import os
import re
import time
import urllib.error
import urllib.parse
import urllib.request
import zlib
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timezone
from typing import Any

from easywork import registry
from easywork.app import Route

API = "https://api.digitalocean.com/v2"
UUID_RE = re.compile(
    r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I
)
BUILDING = frozenset({
    "BUILDING", "DEPLOYING", "PENDING_BUILD", "PENDING_DEPLOY", "INITIALIZING",
})
BAD = frozenset({"ERROR", "FAILED", "CANCELED"})
LOG_TYPES = frozenset({"BUILD", "DEPLOY", "RUN"})
LOG_HOSTS = ("digitaloceanspaces.com", "ondigitalocean.app", "digitalocean.com")
LOG_CONTENT_LIMIT = 300_000
LOG_HISTORIC_MAX = 8
LOG_HISTORIC_BYTES = 1_000_000
LOG_LIVE_BYTES = 256 * 1024
LOG_LIVE_SECONDS = 1.2

_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)")
_CSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]")
_CHARSET_RE = re.compile(r"\x1b[()#][0-9A-Za-z]")
_OTHER_ESC_RE = re.compile(r"\x1b[^\n\[]")
# Mantem o ESC (0x1b) porque ele faz parte das sequencias SGR \x1b[...m.
_CTRL_KEEP_ESC_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]")
_STRAY_ESC_RE = re.compile(r"\x1b(?!\[)")

_ANSI_RE = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"  # OSC (termina em BEL ou ST)
    r"|\x1b\[[0-?]*[ -/]*[@-~]"           # CSI
    r"|\x1b[()#][0-9A-Za-z]"              # selecao de charset
    r"|\x1b[@-_]"                         # escapes de dois caracteres
)
_CTRL_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")


class DOError(Exception):
    def __init__(self, status: int, message: str):
        super().__init__(message)
        self.status = status
        self.message = message


class DOClient:
    def __init__(self, token: str):
        self.token = token.strip()

    def configured(self) -> bool:
        return bool(self.token)

    def _request(self, path: str) -> dict[str, Any]:
        url = path if path.startswith("http") else f"{API}{path}"
        req = urllib.request.Request(url, headers={
            "Authorization": f"Bearer {self.token}",
            "Accept": "application/json",
            "User-Agent": "EasyWork-do-apps/0.2",
        })
        try:
            with urllib.request.urlopen(req, timeout=60) as resp:
                return json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            body = e.read().decode(errors="replace")[:500]
            raise DOError(e.code, body or e.reason) from e
        except urllib.error.URLError as e:
            raise DOError(502, f"Falha de rede: {e.reason}") from e

    def list_apps(self) -> list[dict[str, Any]]:
        apps: list[dict[str, Any]] = []
        url: str | None = "/apps?per_page=200"
        while url:
            data = self._request(url)
            apps.extend(data.get("apps") or [])
            url = ((data.get("links") or {}).get("pages") or {}).get("next")
        return apps

    def get_app(self, app_id: str) -> dict[str, Any]:
        return self._request(f"/apps/{app_id}")["app"]

    def list_deployments(self, app_id: str, *, limit: int = 8) -> list[dict[str, Any]]:
        data = self._request(f"/apps/{app_id}/deployments?per_page={min(limit, 25)}")
        return [summarize_deployment(d) for d in (data.get("deployments") or [])][:limit]

    def log_urls(self, app_id: str, deployment_id: str, log_type: str) -> dict[str, Any]:
        """Endpoint agregado de logs do deployment (BUILD/DEPLOY/RUN)."""
        path = f"/apps/{app_id}/deployments/{deployment_id}/logs?type={log_type}"
        data = self._request(path)
        return {
            "historic_urls": data.get("historic_urls") or [],
            "live_url": data.get("live_url"),
        }

    def fetch_url(self, url: str, timeout: float = 20,
                  max_bytes: int = LOG_HISTORIC_BYTES) -> bytes:
        """Baixa bytes de uma URL de log (sem token), apenas https e hosts da DO."""
        _check_log_url(url)
        deadline = time.monotonic() + max(0.1, float(timeout))
        req = urllib.request.Request(url, headers={
            "Accept": "text/plain, */*",
            "User-Agent": "EasyWork-do-apps/0.2",
        })
        chunks: list[bytes] = []
        total = 0
        try:
            with _OPENER.open(req, timeout=max(0.1, float(timeout))) as resp:
                while total < max_bytes:
                    if time.monotonic() > deadline:
                        break
                    chunk = resp.read(min(65536, max_bytes - total))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    total += len(chunk)
        except urllib.error.HTTPError as e:
            raise DOError(e.code, f"Falha ao baixar log (HTTP {e.code}).") from e
        except (urllib.error.URLError, OSError) as e:
            raise DOError(502, "Falha de rede ao baixar log.") from e
        return b"".join(chunks)


def _progress_step(dep: dict[str, Any] | None) -> str | None:
    if not dep:
        return None
    prog = dep.get("progress") or {}
    for step in prog.get("steps") or []:
        if step.get("status") in ("RUNNING", "PENDING", "IN_PROGRESS"):
            return step.get("message_base") or step.get("name")
        for sub in step.get("steps") or []:
            if sub.get("status") in ("RUNNING", "PENDING", "IN_PROGRESS"):
                return sub.get("message_base") or sub.get("name")
    return None


def summarize_deployment(dep: dict[str, Any] | None) -> dict[str, Any] | None:
    if not dep:
        return None
    prog = dep.get("progress") or {}
    git = ((dep.get("cause_details") or {}).get("git_push") or {})
    gh = git.get("github") or {}
    return {
        "id": dep.get("id"),
        "phase": dep.get("phase"),
        "created_at": dep.get("created_at"),
        "updated_at": dep.get("updated_at") or dep.get("phase_last_updated_at"),
        "cause": dep.get("cause"),
        "progress_done": prog.get("success_steps"),
        "progress_total": prog.get("total_steps"),
        "step": _progress_step(dep),
        "commit_sha": (git.get("commit_sha") or "")[:12] or None,
        "commit_message": (git.get("commit_message") or "")[:160] or None,
        "repo": gh.get("repo"),
        "branch": gh.get("branch"),
    }


def _region_slug(app: dict[str, Any], spec: dict[str, Any]) -> str | None:
    """A API devolve `region` como objeto {slug, label, ...}; o spec costuma ser string."""
    for raw in (spec.get("region"), app.get("region")):
        if not raw:
            continue
        if isinstance(raw, str):
            return raw
        if isinstance(raw, dict):
            slug = raw.get("slug") or raw.get("label")
            if slug:
                return str(slug)
    return None


def normalize_app(app: dict[str, Any]) -> dict[str, Any]:
    spec = app.get("spec") or {}
    active = app.get("active_deployment")
    in_prog = app.get("in_progress_deployment")
    current_dep = in_prog or active
    phase = str((current_dep or {}).get("phase") or "UNKNOWN")
    return {
        "id": app["id"],
        "name": spec.get("name") or app["id"],
        "region": _region_slug(app, spec),
        "tier": app.get("tier_slug"),
        "live_url": app.get("live_url") or app.get("live_domain"),
        "updated_at": app.get("updated_at") or app.get("last_deployment_created_at"),
        "phase": phase,
        "building": phase in BUILDING or bool(in_prog),
        "failed": phase in BAD,
        "in_progress": bool(in_prog),
        "active": summarize_deployment(active),
        "current": summarize_deployment(current_dep),
        "console_url": f"https://cloud.digitalocean.com/apps/{app['id']}",
    }


def parse_favorites(raw: Any) -> list[str]:
    if not raw:
        return []
    if isinstance(raw, list):
        items = raw
    else:
        items = str(raw).split(",")
    out = []
    for item in items:
        s = str(item).strip()
        if UUID_RE.match(s):
            out.append(s)
    return out


def clean_uuid(raw: Any, field: str = "id") -> str:
    value = str(raw or "").strip()
    if not UUID_RE.match(value):
        raise ValueError(f"{field} invalido.")
    return value


def parse_log_type(raw: Any) -> str:
    value = str(raw or "").strip().upper() or "BUILD"
    if value not in LOG_TYPES:
        raise ValueError("type invalido; use BUILD, DEPLOY ou RUN.")
    return value


def _check_log_url(url: Any) -> str:
    """So aceita https em hosts da DigitalOcean (evita SSRF e vazamento de token)."""
    value = str(url or "").strip()
    parsed = urllib.parse.urlparse(value)
    host = (parsed.hostname or "").lower().rstrip(".")
    allowed = parsed.scheme == "https" and bool(host) and not parsed.username and not parsed.password
    if allowed:
        allowed = any(host == h or host.endswith("." + h) for h in LOG_HOSTS)
    if not allowed:
        raise DOError(502, "URL de log invalida.")
    return value


class _LogRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Revalida cada redirecionamento para nao furar a allowlist de hosts."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urljoin(req.full_url, newurl)
        _check_log_url(target)
        return super().redirect_request(req, fp, code, msg, headers, target)


_OPENER = urllib.request.build_opener(_LogRedirectHandler())


def _strip_ansi(text: str) -> str:
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _ANSI_RE.sub("", text)
    return _CTRL_RE.sub("", text)


def _clean_log(text: str) -> str:
    """Normaliza o log e mantem as cores SGR (\x1b[...m); remove o resto."""
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    text = _OSC_RE.sub("", text)
    text = _CSI_RE.sub(lambda m: m.group(0) if m.group(0).endswith("m") else "", text)
    text = _CHARSET_RE.sub("", text)
    text = _OTHER_ESC_RE.sub("", text)
    text = _CTRL_KEEP_ESC_RE.sub("", text)
    return _STRAY_ESC_RE.sub("", text)


def _decode_log(raw: bytes, content_encoding: str | None = None) -> str:
    data = raw or b""
    if data[:2] == b"\x1f\x8b" or str(content_encoding or "").lower() == "gzip":
        try:
            data = gzip.decompress(data)
        except (OSError, EOFError, zlib.error):
            pass
    return data.decode("utf-8", errors="replace")


def _collect_logs(urls: Any, live_url: Any, fetch) -> tuple[str, int, bool, bool]:
    """Concatena historico + live, limpa ANSI e mantem o final ao truncar."""
    parts: list[str] = []
    historic = 0
    if isinstance(urls, str):
        urls = [urls]
    for url in list(urls or [])[:LOG_HISTORIC_MAX]:
        raw = fetch(url, timeout=20, max_bytes=LOG_HISTORIC_BYTES)
        parts.append(_decode_log(raw))
        historic += 1

    live = False
    if isinstance(live_url, str) and live_url.strip():
        if live_url.strip().lower().startswith("wss://"):
            live = False
        else:
            try:
                raw = fetch(live_url, timeout=LOG_LIVE_SECONDS, max_bytes=LOG_LIVE_BYTES)
                parts.append(_decode_log(raw))
                live = True
            except DOError:
                live = False

    content = _clean_log("".join(parts))
    truncated = len(content) > LOG_CONTENT_LIMIT
    if truncated:
        content = content[-LOG_CONTENT_LIMIT:]
    return content, historic, live, truncated


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def favorites_from_state(module_id: str) -> list[str]:
    raw = (registry.load_state().get("config", {}).get(module_id) or {}).get("favorites", "")
    return parse_favorites(raw)


def fetch_apps_by_ids(client: DOClient, ids: list[str]) -> list[dict[str, Any]]:
    """Busca apps por ID em paralelo, preservando a ordem dos favoritos."""
    if not ids:
        return []

    def fetch_one(app_id: str) -> tuple[str, dict[str, Any] | None]:
        try:
            return app_id, normalize_app(client.get_app(app_id))
        except DOError as e:
            if e.status == 404:
                return app_id, None
            raise

    by_id: dict[str, dict[str, Any]] = {}
    workers = min(8, len(ids))
    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = {pool.submit(fetch_one, app_id): app_id for app_id in ids}
        for fut in as_completed(futs):
            app_id, row = fut.result()
            if row:
                by_id[app_id] = row
    return [by_id[i] for i in ids if i in by_id]


def save_favorites(module_id: str, ids: Any) -> list[str]:
    clean = parse_favorites(ids)
    state = registry.load_state()
    cfg = dict(state.setdefault("config", {}).setdefault(module_id, {}))
    if clean:
        cfg["favorites"] = ",".join(clean)
    else:
        cfg.pop("favorites", None)
    state.setdefault("config", {})[module_id] = cfg
    registry.save_state(state)
    return clean


def register(ctx):
    def token() -> str:
        env = os.environ.get("DIGITALOCEAN_ACCESS_TOKEN", "").strip()
        if env:
            return env
        return str(ctx.config().get("api_token") or "").strip()

    def client() -> DOClient:
        tok = token()
        if not tok:
            raise ctx.ApiError(
                412, "missing_token",
                "Token da DigitalOcean ausente. Configure em Integracoes → DO Apps "
                "ou defina DIGITALOCEAN_ACCESS_TOKEN.",
            )
        return DOClient(tok)

    def status(_req):
        ok = bool(token())
        return {
            "configured": ok,
            "key_from_env": bool(os.environ.get("DIGITALOCEAN_ACCESS_TOKEN", "").strip()),
            "favorites": favorites_from_state(ctx.module_id),
            "refresh_sec": int(ctx.config().get("refresh_sec") or 20),
        }

    def apps(req):
        scope = str(req.query.get("scope") or "all").strip().lower()
        fav_only = scope == "favorites"
        fav_order = favorites_from_state(ctx.module_id)
        if fav_only and not fav_order:
            return {
                "apps": [],
                "favorites": [],
                "scope": "favorites",
                "building": 0,
                "failed": 0,
            }
        try:
            c = client()
            if fav_only:
                rows = fetch_apps_by_ids(c, fav_order)
            else:
                rows = [normalize_app(a) for a in c.list_apps()]
                rows.sort(key=lambda a: (not a["building"], a["name"].lower()))
        except DOError as e:
            raise ctx.ApiError(502 if e.status >= 500 else e.status, "do_api", e.message) from e
        fav = set(fav_order)
        for row in rows:
            row["favorite"] = row["id"] in fav
        out = {
            "apps": rows,
            "favorites": fav_order,
            "scope": "favorites" if fav_only else "all",
            "building": sum(1 for a in rows if a["building"]),
            "failed": sum(1 for a in rows if a["failed"]),
        }
        if not fav_only:
            out["total"] = len(rows)
        return out

    def deployments(req):
        app_id = str(req.query.get("id") or "").strip()
        if not UUID_RE.match(app_id):
            raise ctx.ApiError(400, "invalid", "ID de app invalido.")
        try:
            items = client().list_deployments(app_id)
        except DOError as e:
            raise ctx.ApiError(502 if e.status >= 500 else e.status, "do_api", e.message) from e
        return {"app_id": app_id, "deployments": items}

    def logs(req):
        try:
            app_id = clean_uuid(req.query.get("app"), "app")
            deployment_id = clean_uuid(req.query.get("deployment"), "deployment")
            log_type = parse_log_type(req.query.get("type"))
        except ValueError as e:
            raise ctx.ApiError(400, "invalid", str(e)) from e
        try:
            c = client()
            urls = c.log_urls(app_id, deployment_id, log_type)
            content, historic, live, truncated = _collect_logs(
                urls.get("historic_urls"), urls.get("live_url"), c.fetch_url)
        except DOError as e:
            raise ctx.ApiError(502 if e.status >= 500 else e.status, "do_api", e.message) from e
        return {
            "app_id": app_id,
            "deployment_id": deployment_id,
            "type": log_type,
            "content": content,
            "historic": historic,
            "live": live,
            "truncated": truncated,
            "fetched_at": _utc_now(),
        }

    def put_favorites(req):
        body = req.json or {}
        raw = body.get("ids") if "ids" in body else body.get("favorites")
        if raw is None:
            raise ctx.ApiError(400, "invalid", "Envie ids: lista de UUIDs dos apps.")
        if not isinstance(raw, list):
            raise ctx.ApiError(400, "invalid", "ids precisa ser uma lista.")
        return {"favorites": save_favorites(ctx.module_id, raw)}

    return [
        Route("GET", "/status", status, "monitor"),
        Route("GET", "/apps", apps, "monitor"),
        Route("GET", "/deployments", deployments, "monitor"),
        Route("GET", "/logs", logs, "monitor"),
        Route("PUT", "/favorites", put_favorites, "monitor"),
    ]