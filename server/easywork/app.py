"""Servidor HTTP local: API do nucleo + roteador dos modulos + estaticos."""

from __future__ import annotations

import importlib.util
import json
import mimetypes
import os
import re
import shutil
import sys
from dataclasses import dataclass
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable
from urllib.parse import parse_qs, urlparse

from . import __version__, agentrun, paths, registry
from .ghwrite import ReviewDrafts
from .ghclient import GitHub, GitHubError, fix_for_scopes

CORE_BODY_LIMIT = 64_000
MODULE_API_BODY_LIMIT = 2_000_000  # rotas de modulo aceitam payloads maiores


class ApiError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra: Any):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, extra


@dataclass
class Route:
    method: str
    path: str
    handler: Callable[[SimpleNamespace], Any]
    sub: str  # submodulo dono da rota (so responde se ligado)


def _has_secret_value(f: dict[str, Any], cfg: dict[str, Any]) -> bool:
    if cfg.get(f["key"]):
        return True
    env = f.get("env")
    return bool(env and os.environ.get(str(env)))


def _config_item(f: dict[str, Any], cfg: dict[str, Any]) -> dict[str, Any]:
    """Campo de config para o navegador; segredo nunca leva o valor real."""
    if f.get("secret"):
        env = bool(f.get("env") and os.environ.get(str(f["env"])))
        return {
            "key": f["key"], "label": f.get("label", f["key"]),
            "type": "password", "secret": True, "value": "",
            "has_value": _has_secret_value(f, cfg), "env": env,
        }
    return {**f, "value": cfg.get(f["key"])}


def _config_values(m: registry.Module) -> dict[str, Any]:
    cfg = registry.get_config(m)
    out: dict[str, Any] = {}
    for f in m.config:
        # Segredo sai sempre vazio; vazio no PUT significa "manter".
        out[f["key"]] = "" if f.get("secret") else cfg.get(f["key"])
    return out


class Core:
    """Estado compartilhado do processo (modulos, cliente GitHub via gh)."""

    def __init__(self, github: GitHub | None = None, modules_dir: Path | None = None,
                 runs: "agentrun.RunStore | None" = None):
        self.github = github or GitHub()
        self.runs = runs or agentrun.RunStore()
        self.drafts = ReviewDrafts(self.github)
        self.modules_dir = modules_dir
        self.services: dict[str, object] = {}
        self.reload()

    def reload(self) -> None:
        self.modules = registry.discover(self.modules_dir)
        self.routes: dict[str, list[Route]] = {}
        for m in self.modules.values():
            backend = m.directory / m.raw.get("backend", "backend.py")
            if not backend.is_file():
                continue
            spec = importlib.util.spec_from_file_location(f"ewmod_{m.id.replace('-', '_')}", backend)
            mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
            spec.loader.exec_module(mod)  # type: ignore[union-attr]
            ctx = SimpleNamespace(
                module_id=m.id,
                module=m,
                modules_dir=self.modules_dir,
                github=self.github,
                runs=self.runs,
                drafts=self.drafts,
                services=self.services,
                config=lambda m=m: registry.get_config(m),
                ApiError=ApiError,
            )
            self.routes[m.id] = list(mod.register(ctx))

    # -- gh --------------------------------------------------------------
    def gh_status(self, refresh: bool = False) -> dict[str, Any]:
        try:
            return self.github.status(refresh=refresh)
        except GitHubError as e:
            return {"ok": False, "reason": e.code, "message": e.message, "fix": e.fix}

    # -- vistas ----------------------------------------------------------
    def modules_view(self) -> dict[str, Any]:
        on = registry.enabled_units(self.modules)
        gh = self.gh_status()
        scopes = set(gh.get("scopes") or [])
        out = []
        for m in self.modules.values():
            missing = [s for s in m.github_scopes if gh.get("ok") and s not in scopes]
            cli_missing = [c for c in m.cli if not (agentrun.claude_bin() if c == "claude" else shutil.which(c))]
            cfg = registry.get_config(m)
            enabled = registry.module_enabled(m, on)
            global_rel = m.raw.get("global")
            global_url = None
            if (enabled and isinstance(global_rel, str) and global_rel.startswith("ui/")
                    and ".." not in global_rel and GLOBAL_RE.match(global_rel)):
                global_url = f"/modules/{m.id}/{global_rel}"
            out.append({
                "id": m.id, "name": m.name, "version": m.version,
                "description": m.description, "enabled": enabled,
                "package": m.package,
                "global": global_url,
                "permissions": m.permissions,
                "github_scopes": m.github_scopes,
                "gh_missing": missing,
                "gh_fix": fix_for_scopes(missing) if missing else None,
                "cli": m.cli, "cli_missing": cli_missing,
                "config": [_config_item(f, cfg) for f in m.config],
                "submodules": [{
                    "id": s.id, "unit": m.unit(s), "name": s.name,
                    "enabled": m.unit(s) in on, "requires": s.requires,
                    "sensitive": s.sensitive, "permissions": s.permissions,
                    "nav": s.nav,
                    "blocked_by": [r for r in s.requires if r not in on],
                } for s in m.subs],
            })
        nav = []
        for m in self.modules.values():
            for s in m.subs:
                if m.unit(s) in on and s.nav:
                    nav.append({**s.nav, "module": m.id, "sub": s.id, "unit": m.unit(s)})
        return {"version": __version__, "modules": out, "nav": nav, "github": gh}


NAME_RE = re.compile(r"^[A-Za-z0-9_-]+$")
GLOBAL_RE = re.compile(r"^ui/[A-Za-z0-9_./-]+\.js$")


def make_handler(core: Core, port_getter: Callable[[], int]):
    class Handler(BaseHTTPRequestHandler):
        server_version = "EasyWork/" + __version__
        _body_limit = CORE_BODY_LIMIT

        def log_message(self, fmt: str, *args: Any) -> None:  # nunca loga query/corpo
            # Em app windowed (PyInstaller console=False) sys.stderr pode ser None.
            if sys.stderr is None:
                return
            sys.stderr.write("%s %s\n" % (self.command, self.path.split("?")[0]))

        # -- util --------------------------------------------------------
        def _send(self, status: int, body: bytes, ctype: str) -> None:
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("X-Content-Type-Options", "nosniff")
            self.send_header("Referrer-Policy", "no-referrer")
            self.send_header(
                "Content-Security-Policy",
                "default-src 'self'; img-src 'self' https://avatars.githubusercontent.com https://*.githubusercontent.com https://github.com data:; "
                "style-src 'self'; script-src 'self'; frame-ancestors 'none'",
            )
            self.end_headers()
            self.wfile.write(body)

        def _json(self, status: int, data: Any) -> None:
            self._send(status, json.dumps(data).encode(), "application/json; charset=utf-8")

        def _error(self, status: int, code: str, message: str, **extra: Any) -> None:
            self._json(status, {"error": {"code": code, "message": message, **extra}})

        def _host_ok(self) -> bool:
            port = port_getter()
            return self.headers.get("Host", "") in {f"127.0.0.1:{port}", f"localhost:{port}"}

        def _body(self) -> dict[str, Any]:
            n = int(self.headers.get("Content-Length") or 0)
            if n > self._body_limit:
                raise ApiError(413, "too_large", "Corpo muito grande")
            if not n:
                return {}
            try:
                data = json.loads(self.rfile.read(n))
            except ValueError:
                raise ApiError(400, "bad_json", "JSON invalido") from None
            if not isinstance(data, dict):
                raise ApiError(400, "bad_json", "Esperava um objeto JSON")
            return data

        # -- despacho ----------------------------------------------------
        def _dispatch(self, method: str) -> None:
            if not self._host_ok():  # bloqueia DNS rebinding
                return self._error(403, "bad_host", "Host nao permitido")
            url = urlparse(self.path)
            path = url.path
            self._body_limit = (
                MODULE_API_BODY_LIMIT if path.startswith("/api/m/") else CORE_BODY_LIMIT
            )
            if method != "GET":
                if self.headers.get("X-EasyWork") != "1":
                    return self._error(403, "csrf", "Cabecalho X-EasyWork ausente")
                origin = self.headers.get("Origin")
                if origin and origin not in {f"http://127.0.0.1:{port_getter()}", f"http://localhost:{port_getter()}"}:
                    return self._error(403, "csrf", "Origin nao permitido")
            try:
                if path.startswith("/api/"):
                    data = self._api(method, path, parse_qs(url.query))
                    return self._json(200, data)
                if method != "GET":
                    return self._error(405, "method", "Metodo nao permitido")
                return self._static(path)
            except ApiError as e:
                self._error(e.status, e.code, e.message, **e.extra)
            except GitHubError as e:
                extra = {"fix": e.fix} if e.fix else {}
                self._error(e.status, e.code, e.message, **extra)
            except registry.RegistryError as e:
                self._error(400, "registry", str(e))
            except ValueError as e:
                self._error(400, "invalid", str(e))
            except Exception:  # noqa: BLE001 - nao vaza traceback para o navegador
                import traceback
                traceback.print_exc()
                self._error(500, "internal", "Erro interno (veja o terminal do servidor)")

        def do_GET(self) -> None: self._dispatch("GET")
        def do_PUT(self) -> None: self._dispatch("PUT")
        def do_POST(self) -> None: self._dispatch("POST")
        def do_DELETE(self) -> None: self._dispatch("DELETE")

        # -- API ---------------------------------------------------------
        def _api(self, method: str, path: str, query: dict[str, list[str]]) -> Any:
            parts = path.strip("/").split("/")[1:]  # sem "api"
            if parts == ["modules"] and method == "GET":
                return core.modules_view()
            if len(parts) == 2 and parts[0] == "units" and method == "PUT":
                unit = parts[1]
                on = bool(self._body().get("on"))
                registry.enable(core.modules, unit) if on else registry.disable(core.modules, unit)
                return core.modules_view()
            if len(parts) == 3 and parts[0] == "modules" and parts[2] == "power" and method == "PUT":
                m = self._module(parts[1])
                on = bool(self._body().get("on"))
                if on:
                    for s in m.subs:
                        if s.default_on:
                            registry.enable(core.modules, m.unit(s))
                else:
                    for s in m.subs:
                        registry.disable(core.modules, m.unit(s))
                return core.modules_view()
            if len(parts) == 3 and parts[0] == "modules" and parts[2] == "config":
                m = self._module(parts[1])
                if method == "GET":
                    return _config_values(m)
                if method == "PUT":
                    registry.set_config(m, self._body())
                    return _config_values(m)
            if parts == ["github", "status"] and method == "GET":
                return core.gh_status(refresh=query.get("refresh", ["0"])[0] == "1")
            if len(parts) >= 3 and parts[0] == "m":
                return self._module_route(method, parts[1], "/" + "/".join(parts[2:]), query)
            raise ApiError(404, "not_found", "Rota inexistente")

        def _module(self, mid: str) -> registry.Module:
            m = core.modules.get(mid)
            if not m:
                raise ApiError(404, "unknown_module", "Modulo inexistente")
            return m

        def _module_route(self, method: str, mid: str, rpath: str, query: dict[str, list[str]]) -> Any:
            self._module(mid)
            on = registry.enabled_units(core.modules)
            for r in core.routes.get(mid, []):
                if r.method == method and r.path == rpath:
                    if f"{mid}.{r.sub}" not in on:
                        raise ApiError(409, "disabled", "Submodulo desligado")
                    req = SimpleNamespace(
                        query={k: v[0] for k, v in query.items()},
                        json=self._body() if method != "GET" else {},
                        refresh=query.get("refresh", ["0"])[0] == "1",
                    )
                    return r.handler(req)
            raise ApiError(404, "not_found", "Rota do modulo inexistente")

        # -- estaticos ---------------------------------------------------
        def _static(self, path: str) -> None:
            if path in ("/", ""):
                return self._file(paths.WEB_DIR / "index.html")
            m = re.match(r"^/modules/([a-z0-9-]+)/ui/([\w./-]+)$", path)
            if m:
                mod = core.modules.get(m.group(1))
                on = registry.enabled_units(core.modules)
                if not mod or not registry.module_enabled(mod, on):
                    return self._error(404, "not_found", "Modulo desligado")
                return self._file(mod.directory / "ui" / m.group(2), root=mod.directory / "ui")
            if path.startswith("/web/"):
                return self._file(paths.WEB_DIR / path[5:], root=paths.WEB_DIR)
            # rotas do SPA (/board, /modules...) caem no index
            return self._file(paths.WEB_DIR / "index.html")

        def _file(self, p: Path, root: Path | None = None) -> None:
            try:
                p = p.resolve()
                if root is not None and root.resolve() not in p.parents:
                    raise FileNotFoundError
                body = p.read_bytes()
            except (FileNotFoundError, IsADirectoryError, OSError):
                return self._error(404, "not_found", "Arquivo nao encontrado")
            ctype = mimetypes.guess_type(p.name)[0] or "application/octet-stream"
            if p.suffix in (".js", ".css", ".html"):
                ctype += "; charset=utf-8"
            self._send(HTTPStatus.OK, body, ctype)

    return Handler


def create_server(core: Core, port: int = 8787) -> ThreadingHTTPServer:
    holder: dict[str, ThreadingHTTPServer] = {}
    handler = make_handler(core, lambda: holder["s"].server_address[1])
    srv = ThreadingHTTPServer(("127.0.0.1", port), handler)
    holder["s"] = srv
    return srv
