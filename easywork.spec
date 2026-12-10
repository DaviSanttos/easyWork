# -*- mode: python ; coding: utf-8 -*-
"""Build do aplicativo desktop do EasyWork com PyInstaller.

Gera dist/EasyWork/ (onedir) com o launcher, o pacote easywork, a UI web e os
modulos. E o mesmo conteudo servido pelo `./easywork`, sem alteracoes.

    pip install pyinstaller pywebview
    pyinstaller easywork.spec --noconfirm
    ./dist/EasyWork/EasyWork --selftest
"""

import sys

from PyInstaller.building.datastruct import Tree

datas = [("web", "web")]

binaries = []

hiddenimports = ["webview"]

if sys.platform == "win32":
    # pywebview no Windows usa WinForms + WebView2 (Edge).
    hiddenimports += ["webview.platforms.winforms", "clr"]
    # O terminal do Orquestrator usa ConPTY via pywinpty; sem empacotar o
    # pacote nativo o build cai no fallback de pipe.
    hiddenimports += ["winpty", "winpty.ptyprocess"]
    try:
        import winpty  # noqa: F401
    except ImportError:
        pass
    else:
        from PyInstaller.utils.hooks import collect_dynamic_libs

        binaries += collect_dynamic_libs("winpty")
elif sys.platform.startswith("linux"):
    # Modulos carregados dinamicamente pelo backend de terminal (PTY). O
    # PyInstaller nao enxerga os backends dos modulos, entao listamos aqui.
    hiddenimports += ["pty", "fcntl", "termios", "tty", "select"]
    # O backend Qt so entra no build quando o PySide6/QtPy estao instalados.
    # O qtpy resolve o binding em runtime, entao os modulos do QtWebEngine
    # precisam ser listados explicitamente para o PyInstaller.
    try:
        import PySide6  # noqa: F401
        import qtpy  # noqa: F401
    except ImportError:
        pass
    else:
        hiddenimports += [
            "webview.platforms.qt",
            "qtpy",
            "qtpy.QtCore",
            "qtpy.QtGui",
            "qtpy.QtWidgets",
            "qtpy.QtNetwork",
            "qtpy.QtWebChannel",
            "qtpy.QtWebEngineCore",
            "qtpy.QtWebEngineWidgets",
            "PySide6.QtWebEngineCore",
            "PySide6.QtWebEngineWidgets",
            "PySide6.QtWebChannel",
            "PySide6.QtNetwork",
        ]

a = Analysis(
    ["desktop.py"],
    pathex=["server"],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[],
    noarchive=False,
    optimize=0,
)

pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="EasyWork",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=False,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    Tree("modules", prefix="modules", excludes=["__pycache__", "*.pyc", "*.log"]),
    strip=False,
    upx=False,
    upx_exclude=[],
    name="EasyWork",
)
