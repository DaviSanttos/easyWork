"""Unico lugar que conhece o layout do disco."""

from __future__ import annotations

import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]  # .../easywork
MODULES_DIR = ROOT / "modules"
WEB_DIR = ROOT / "web"


def home() -> Path:
    # Lido a cada chamada para os testes poderem redirecionar.
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def state_file() -> Path:
    return home() / "state.json"
