"""Backend do modulo do-apps — leitura do App Platform da DigitalOcean."""

from __future__ import annotations

import json
import os
import re
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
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
            "User-Agent": "EasyWork-do-apps/0.1",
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
        Route("PUT", "/favorites", put_favorites, "monitor"),
    ]