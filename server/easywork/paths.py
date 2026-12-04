"""Unico lugar que conhece o layout do disco."""

from __future__ import annotations

import os
import sys
from pathlib import Path


def _root() -> Path:
    """Raiz dos recursos (web/ e modules/).

    - EASYWORK_ROOT permite apontar para um checkout ou pasta de dados.
    - Empacotado com PyInstaller, os recursos vao para sys._MEIPASS
      (onedir: dist/EasyWork/_internal; onefile: pasta temporaria).
    - Caso contrario, sobe de server/easywork ate a raiz do repositorio.
    """
    env = os.environ.get("EASYWORK_ROOT")
    if env:
        return Path(env).expanduser().resolve()
    if getattr(sys, "frozen", False):
        return Path(getattr(sys, "_MEIPASS", Path(sys.executable).parent))
    return Path(__file__).resolve().parents[2]


ROOT = _root()  # .../easywork (ou o bundle do executavel)
MODULES_DIR = ROOT / "modules"
WEB_DIR = ROOT / "web"


def home() -> Path:
    # Lido a cada chamada para os testes poderem redirecionar.
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def state_file() -> Path:
    return home() / "state.json"
