"""Backend do modulo temas: catalogo de temas e estado escolhido.

Rotas (todas sob /api/m/temas, submodulo themes):
- GET /themes   catalogo + tema salvo + fallback do nucleo
- GET /theme    tema salvo (leitura rapida no boot da UI)
- PUT /theme    valida e salva o tema e a cor de acento

Persistencia:
- ~/.easywork/themes.json
  {"theme": "<id>", "accent": "" | "#rrggbb", "updated_at": "<ISO>"}

A escrita e atomica (tmp no mesmo diretorio + os.replace) e o arquivo fica
com permissao 0600 quando o sistema permite. A leitura e tolerante: arquivo
ausente, corrompido ou com valores invalidos cai nos defaults. O catalogo
(themes/themes.json) e a fonte de verdade dos temas; para temas que nao sao
do nucleo, o arquivo themes/<id>.css precisa existir.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from easywork.app import Route

try:  # caminho oficial do nucleo; fallback para versoes antigas
    from easywork import paths as _paths
except ImportError:  # pragma: no cover - apenas compatibilidade
    _paths = None

DEFAULT_THEME = "discord"
FALLBACK_THEME = "dark"
ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,40}$")
ACCENT_RE = re.compile(r"^#[0-9a-f]{6}$")

_LOCK = threading.RLock()

# Catalogo minimo usado se themes/themes.json estiver ausente ou corrompido.
_FALLBACK_CATALOG = [
    {
        "id": "dark",
        "label": "Escuro",
        "description": "Tema escuro do nucleo.",
        "mode": "dark",
        "colors": ["#0b0d12", "#12151c", "#e6e8ee", "#7c93ff"],
        "builtin": True,
    },
    {
        "id": "light",
        "label": "Claro",
        "description": "Tema claro do nucleo.",
        "mode": "light",
        "colors": ["#f5f6f8", "#ffffff", "#1a1d24", "#3b5bdb"],
        "builtin": True,
    },
    {
        "id": "discord",
        "label": "Discord",
        "description": "Tema padrao, inspirado no Discord.",
        "mode": "dark",
        "colors": ["#313338", "#2b2d31", "#f2f3f5", "#5865f2"],
        "builtin": False,
    },
]


def _home() -> Path:
    """Casa do EasyWork, respeitando EASYWORK_HOME quando o nucleo existe."""
    if _paths is not None:
        return _paths.home()
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def _state_path() -> Path:
    return _home() / "themes.json"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _themes_dir(ctx: Any) -> Path:
    return Path(ctx.module.directory) / "ui" / "themes"


def _clean_entry(item: Any) -> dict[str, Any] | None:
    if not isinstance(item, dict):
        return None
    tid = item.get("id")
    if not isinstance(tid, str) or not ID_RE.match(tid):
        return None
    colors = item.get("colors")
    if not isinstance(colors, list) or len(colors) < 4:
        return None
    clean_colors = []
    for color in colors[:4]:
        value = str(color or "").strip().lower()
        clean_colors.append(value if ACCENT_RE.match(value) else "")
    mode = item.get("mode")
    if mode not in ("dark", "light"):
        mode = "dark"
    return {
        "id": tid,
        "label": str(item.get("label") or tid),
        "description": str(item.get("description") or ""),
        "mode": mode,
        "colors": clean_colors,
        "builtin": bool(item.get("builtin")),
    }


def _read_catalog(ctx: Any) -> list[dict[str, Any]]:
    path = _themes_dir(ctx) / "themes.json"
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return [dict(item) for item in _FALLBACK_CATALOG]
    items = raw.get("themes") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        return [dict(item) for item in _FALLBACK_CATALOG]
    catalog: list[dict[str, Any]] = []
    seen: set[str] = set()
    for item in items:
        entry = _clean_entry(item)
        if entry is None or entry["id"] in seen:
            continue
        seen.add(entry["id"])
        catalog.append(entry)
    return catalog or [dict(item) for item in _FALLBACK_CATALOG]


def _find(catalog: list[dict[str, Any]], theme_id: Any) -> dict[str, Any] | None:
    if not isinstance(theme_id, str):
        return None
    return next((entry for entry in catalog if entry["id"] == theme_id), None)


def _has_css(ctx: Any, theme_id: str) -> bool:
    return (_themes_dir(ctx) / f"{theme_id}.css").is_file()


def _usable(ctx: Any, catalog: list[dict[str, Any]], theme_id: Any) -> bool:
    entry = _find(catalog, theme_id)
    if entry is None:
        return False
    return bool(entry["builtin"]) or _has_css(ctx, entry["id"])


def _resolve_theme(ctx: Any, catalog: list[dict[str, Any]], theme_id: Any) -> str:
    if _usable(ctx, catalog, theme_id):
        return str(theme_id)
    if _usable(ctx, catalog, DEFAULT_THEME):
        return DEFAULT_THEME
    for entry in catalog:
        if bool(entry["builtin"]) or _has_css(ctx, entry["id"]):
            return entry["id"]
    return FALLBACK_THEME


def _clean_accent(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    accent = value.strip().lower()
    return accent if ACCENT_RE.match(accent) else ""


def _read_state(ctx: Any, catalog: list[dict[str, Any]]) -> dict[str, Any]:
    try:
        raw = json.loads(_state_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = None
    if not isinstance(raw, dict):
        raw = {}
    state = {
        "theme": _resolve_theme(ctx, catalog, raw.get("theme")),
        "accent": _clean_accent(raw.get("accent")),
    }
    updated = raw.get("updated_at")
    if isinstance(updated, str) and updated:
        state["updated_at"] = updated
    return state


def _write_state(state: dict[str, Any]) -> None:
    directory = _home()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass

    path = _state_path()
    fd, tmp = tempfile.mkstemp(dir=str(directory), prefix=".themes.", suffix=".tmp", text=True)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, ensure_ascii=False, indent=2, sort_keys=True)
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def register(ctx):
    def catalog() -> list[dict[str, Any]]:
        return _read_catalog(ctx)

    def get_themes(req):
        themes = catalog()
        state = _read_state(ctx, themes)
        return {
            "themes": themes,
            "selected": {"theme": state["theme"], "accent": state["accent"]},
            "fallback": FALLBACK_THEME,
        }

    def get_theme(req):
        state = _read_state(ctx, catalog())
        return {"theme": state["theme"], "accent": state["accent"]}

    def put_theme(req):
        body = req.json if isinstance(req.json, dict) else {}
        themes = catalog()
        theme_id = body.get("theme")
        entry = _find(themes, theme_id)
        if entry is None:
            raise ctx.ApiError(400, "invalid", "Tema desconhecido.")
        if not entry["builtin"] and not _has_css(ctx, entry["id"]):
            raise ctx.ApiError(400, "invalid", "Tema sem arquivo CSS.")
        accent = body.get("accent", "")
        if not isinstance(accent, str):
            raise ctx.ApiError(400, "invalid", "Cor de acento invalida. Use #rrggbb.")
        accent = accent.strip().lower()
        if accent and not ACCENT_RE.match(accent):
            raise ctx.ApiError(400, "invalid", "Cor de acento invalida. Use #rrggbb.")

        state = {"theme": entry["id"], "accent": accent, "updated_at": _now_iso()}
        with _LOCK:
            _write_state(state)
        return state

    return [
        Route("GET", "/themes", get_themes, "themes"),
        Route("GET", "/theme", get_theme, "themes"),
        Route("PUT", "/theme", put_theme, "themes"),
    ]
