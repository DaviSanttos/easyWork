"""Descobre modulos (modules/*/manifest.json) e guarda o que esta ligado.

Unidades: "<modulo>" nao existe sozinha; liga-se por submodulo: "<modulo>.<sub>".
Ligar uma unidade liga o que ela requer; desligar desliga quem depende dela.
"""

from __future__ import annotations

import json
import os
import re
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import paths

ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,40}$")


class RegistryError(Exception):
    pass


@dataclass
class Sub:
    id: str
    name: str
    default_on: bool
    requires: list[str]
    nav: dict[str, str] | None
    permissions: list[str]
    sensitive: list[str]

    @property
    def unit_suffix(self) -> str:
        return self.id


@dataclass
class Module:
    id: str
    name: str
    version: str
    description: str
    permissions: list[str]
    secrets: list[dict[str, Any]]
    config: list[dict[str, Any]]
    subs: list[Sub]
    directory: Path
    raw: dict[str, Any] = field(default_factory=dict)
    github_scopes: list[str] = field(default_factory=list)  # escopos do gh que o modulo usa
    cli: list[str] = field(default_factory=list)  # programas que o modulo precisa no PATH
    package: str | None = None  # pacote de melhorias a que pertence (ex.: "perfectview")

    def unit(self, sub: Sub) -> str:
        return f"{self.id}.{sub.id}"


def _load_manifest(directory: Path) -> Module:
    data = json.loads((directory / "manifest.json").read_text(encoding="utf-8"))
    mid = data.get("id")
    if not isinstance(mid, str) or not ID_RE.match(mid) or mid != directory.name:
        raise RegistryError(f"{directory.name}: id invalido ou diferente da pasta")
    subs = []
    for s in data.get("submodules", []):
        nav = s.get("nav")
        subs.append(
            Sub(
                id=s["id"],
                name=s["name"],
                default_on=bool(s.get("defaultOn", False)),
                requires=list(s.get("requires", [])),
                nav=nav if isinstance(nav, dict) else None,
                permissions=list(s.get("permissions", [])),
                sensitive=list(s.get("sensitive", [])),
            )
        )
    if not subs:
        raise RegistryError(f"{mid}: sem submodulos")
    pkg = data.get("package")
    if not isinstance(pkg, str) or not ID_RE.match(pkg):
        pkg = None
    return Module(
        id=mid,
        name=data["name"],
        version=data.get("version", "0.0.0"),
        description=data.get("description", ""),
        permissions=list(data.get("permissions", [])),
        secrets=list(data.get("secrets", [])),
        config=list(data.get("config", [])),
        subs=subs,
        directory=directory,
        raw=data,
        github_scopes=list(data.get("github_scopes", [])),
        cli=list(data.get("cli", [])),
        package=pkg,
    )


def discover(modules_dir: Path | None = None) -> dict[str, Module]:
    base = modules_dir or paths.MODULES_DIR
    found: dict[str, Module] = {}
    if not base.is_dir():
        return found
    for d in sorted(base.iterdir()):
        if d.is_dir() and (d / "manifest.json").is_file():
            m = _load_manifest(d)
            found[m.id] = m
    # O modulo raiz de um pacote assume o proprio id como package, mesmo sem
    # declarar a chave no manifesto (ex.: perfectview).
    for pkg in {m.package for m in found.values() if m.package}:
        root = found.get(pkg)
        if root is not None and root.package is None:
            root.package = pkg
    return found


def all_units(mods: dict[str, Module]) -> dict[str, Sub]:
    return {m.unit(s): s for m in mods.values() for s in m.subs}


# --- estado ---------------------------------------------------------------


def load_state() -> dict[str, Any]:
    try:
        data = json.loads(paths.state_file().read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return {}
    return data if isinstance(data, dict) else {}


def save_state(state: dict[str, Any]) -> None:
    path = paths.state_file()
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=".state.")
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(state, fh, indent=2, sort_keys=True)
    os.replace(tmp, path)


def enabled_units(mods: dict[str, Module], state: dict[str, Any] | None = None) -> set[str]:
    state = load_state() if state is None else state
    units = all_units(mods)
    raw = state.get("enabled")
    if raw is None:  # primeira execucao: o que cada submodulo declara como defaultOn
        raw = [u for u, s in units.items() if s.default_on]
    return normalize({u for u in raw if u in units}, units)


def normalize(on: set[str], units: dict[str, Sub]) -> set[str]:
    """Remove unidades cujo requisito nao esta ligado, ate estabilizar."""
    on = set(on)
    changed = True
    while changed:
        changed = False
        for u in list(on):
            if any(r not in on for r in units[u].requires):
                on.discard(u)
                changed = True
    return on


def _closure_requires(unit: str, units: dict[str, Sub], acc: set[str]) -> None:
    if unit in acc:
        return
    if unit not in units:
        raise RegistryError(f"unidade desconhecida: {unit}")
    acc.add(unit)
    for r in units[unit].requires:
        _closure_requires(r, units, acc)


def enable(mods: dict[str, Module], unit: str) -> set[str]:
    units = all_units(mods)
    need: set[str] = set()
    _closure_requires(unit, units, need)
    on = enabled_units(mods) | need
    save_state({**load_state(), "enabled": sorted(on)})
    return on


def disable(mods: dict[str, Module], unit: str) -> set[str]:
    units = all_units(mods)
    if unit not in units:
        raise RegistryError(f"unidade desconhecida: {unit}")
    on = enabled_units(mods)
    on.discard(unit)
    on = normalize(on, units)
    save_state({**load_state(), "enabled": sorted(on)})
    return on


def module_enabled(m: Module, on: set[str]) -> bool:
    return any(m.unit(s) in on for s in m.subs)


# --- config por modulo ----------------------------------------------------


def get_config(m: Module) -> dict[str, Any]:
    stored = load_state().get("config", {}).get(m.id, {})
    out: dict[str, Any] = {}
    for f in m.config:
        key = f["key"]
        out[key] = stored.get(key, f.get("default"))
    return out


def set_config(m: Module, values: dict[str, Any]) -> dict[str, Any]:
    fields = {f["key"]: f for f in m.config}
    state = load_state()
    cur = dict(state.get("config", {}).get(m.id, {}))
    for key, val in values.items():
        f = fields.get(key)
        if f is None:
            raise RegistryError(f"campo desconhecido: {key}")
        if f.get("secret"):
            # Segredo vazio significa "manter o atual": a UI nunca recebe o valor salvo.
            if val is None or val == "":
                continue
            if not isinstance(val, str):
                raise RegistryError(f"{key}: precisa ser texto")
            if val != val.strip() or "\n" in val or "\r" in val:
                raise RegistryError(f"{key}: valor invalido")
            if not 8 <= len(val) <= 500:
                raise RegistryError(f"{key}: precisa ter entre 8 e 500 caracteres")
            cur[key] = val
            continue
        if val in (None, ""):
            cur.pop(key, None)
            continue
        typ = f.get("type")
        if typ == "number":
            try:
                val = int(val)
            except (TypeError, ValueError):
                raise RegistryError(f"{key}: precisa ser numero") from None
        elif typ == "boolean":
            if isinstance(val, bool):
                pass
            elif isinstance(val, str):
                val = val.strip().lower() in ("1", "true", "on", "yes")
            else:
                val = bool(val)
        elif typ == "color":
            val = str(val).strip().lower()
            if not re.match(r"^#[0-9a-f]{6}$", val):
                raise RegistryError(f"{key}: precisa ser uma cor hex (#rrggbb)")
        elif typ == "list":
            val = str(val).strip()
            if not re.match(r"^[\w.@/ :+,\-]{1,2000}$", val):
                raise RegistryError(f"{key}: valor invalido")
        elif typ == "select":
            val = str(val).strip()
            allowed = [str(o.get("value")) for o in f.get("options", []) if isinstance(o, dict)]
            if allowed and val not in allowed:
                raise RegistryError(f"{key}: opcao invalida")
        else:
            val = str(val).strip()
            if not re.match(r"^[\w.@/ :+-]{1,120}$", val):
                raise RegistryError(f"{key}: valor invalido")
        cur[key] = val
    state.setdefault("config", {})[m.id] = cur
    save_state(state)
    return get_config(m)
