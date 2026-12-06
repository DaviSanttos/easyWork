"""Testes do modulo temas: catalogo, validacao e persistencia do tema escolhido.

Sem rede e sem `gh` real: o servidor roda com um FakeGh local. A persistencia
grava em EASYWORK_HOME temporario (nunca no ~/.easywork real).
"""

import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from test_core import Base, Core, FakeGh, GitHub, create_server  # noqa: E402

CATALOG_IDS = [
    "dark",
    "light",
    "discord",
    "discord-dracula",
    "discord-light",
    "discord-high-contrast",
    "midnight",
]


class TemasTests(Base):
    def setUp(self):
        super().setUp()
        self.servers = []
        self.core, self.srv, self.port = self.new_server()

    def tearDown(self):
        for srv in self.servers:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        super().tearDown()

    def new_server(self, modules_dir=None):
        core = Core(github=GitHub(runner=FakeGh()), modules_dir=modules_dir)
        srv = create_server(core, 0)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.servers.append(srv)
        return core, srv, port

    def call(self, method, path, body=None, headers=None, port=None):
        port = port or self.port
        hdrs = {"Host": f"127.0.0.1:{port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data,
            method=method,
            headers=hdrs,
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.read().decode()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read().decode()

    @staticmethod
    def csrf():
        return {"X-EasyWork": "1"}

    def enable(self, port=None):
        status, body = self.call(
            "PUT", "/api/units/temas.themes", {"on": True}, self.csrf(), port=port)
        self.assertEqual(status, 200, body)

    def get_themes(self, port=None):
        return self.call("GET", "/api/m/temas/themes", port=port)

    def get_theme(self, port=None):
        return self.call("GET", "/api/m/temas/theme", port=port)

    def put_theme(self, theme, accent=None, headers=None):
        body = {"theme": theme}
        if accent is not None:
            body["accent"] = accent
        return self.call(
            "PUT", "/api/m/temas/theme", body,
            headers if headers is not None else self.csrf())

    def home(self):
        return Path(os.environ["EASYWORK_HOME"])

    def test_disabled_submodule_returns_409(self):
        status, body = self.get_themes()
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "disabled")

    def test_catalog_and_default_state(self):
        self.enable()
        status, body = self.get_themes()
        self.assertEqual(status, 200, body)
        data = json.loads(body)
        self.assertEqual([theme["id"] for theme in data["themes"]], CATALOG_IDS)
        self.assertEqual(data["selected"], {"theme": "discord", "accent": ""})
        self.assertEqual(data["fallback"], "dark")
        for theme in data["themes"]:
            self.assertEqual(len(theme["colors"]), 4, theme["id"])
            self.assertIn(theme["mode"], ("dark", "light"))

        status, body = self.get_theme()
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body), {"theme": "discord", "accent": ""})

    def test_put_persists_and_survives_new_core(self):
        self.enable()
        status, body = self.put_theme("discord-dracula", "#AABBCC")
        self.assertEqual(status, 200, body)
        saved = json.loads(body)
        self.assertEqual(saved["theme"], "discord-dracula")
        self.assertEqual(saved["accent"], "#aabbcc")
        self.assertTrue(saved["updated_at"])

        path = self.home() / "themes.json"
        self.assertTrue(path.is_file())
        stored = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(stored["theme"], "discord-dracula")
        self.assertEqual(stored["accent"], "#aabbcc")
        self.assertEqual(list(path.parent.glob(".themes.*.tmp")), [])

        _core, _srv, port = self.new_server()
        status, body = self.get_theme(port=port)
        self.assertEqual(status, 200, body)
        self.assertEqual(
            json.loads(body), {"theme": "discord-dracula", "accent": "#aabbcc"})

    def test_put_rejects_unknown_theme_and_bad_accent(self):
        self.enable()
        for theme in ("neon", "", None, 42):
            with self.subTest(theme=theme):
                status, body = self.put_theme(theme)
                self.assertEqual(status, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")
        for accent in ("azul", "#12345", "#1234567", "#gggggg", 5):
            with self.subTest(accent=accent):
                status, body = self.put_theme("dark", accent)
                self.assertEqual(status, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")

        # Estado salvo nao muda com tentativas invalidas.
        self.assertEqual(json.loads(self.get_theme()[1]),
                         {"theme": "discord", "accent": ""})

    def test_put_requires_csrf_header(self):
        self.enable()
        status, body = self.put_theme("dark", headers={})
        self.assertEqual(status, 403, body)
        self.assertEqual(json.loads(body)["error"]["code"], "csrf")

    def test_theme_without_css_file_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            modules = Path(tmp) / "modules"
            modules.mkdir()
            shutil.copytree(ROOT / "modules" / "temas", modules / "temas")
            (modules / "temas" / "ui" / "themes" / "midnight.css").unlink()
            _core, _srv, port = self.new_server(modules_dir=modules)
            self.enable(port=port)

            status, body = self.get_themes(port=port)
            self.assertEqual(status, 200, body)
            status, body = self.call(
                "PUT", "/api/m/temas/theme", {"theme": "midnight"},
                self.csrf(), port=port)
            self.assertEqual(status, 400, body)
            self.assertEqual(json.loads(body)["error"]["code"], "invalid")

            # Tema do nucleo continua valido.
            status, body = self.call(
                "PUT", "/api/m/temas/theme", {"theme": "dark"},
                self.csrf(), port=port)
            self.assertEqual(status, 200, body)

    def test_corrupt_state_falls_back_without_500(self):
        self.enable()
        path = self.home() / "themes.json"
        path.write_text("{ isso nao e json", encoding="utf-8")

        status, body = self.get_themes()
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["selected"], {"theme": "discord", "accent": ""})
        self.assertEqual(json.loads(self.get_theme()[1]),
                         {"theme": "discord", "accent": ""})

        path.write_text(json.dumps({
            "theme": 42,
            "accent": ["nao", "e", "cor"],
            "updated_at": 99,
        }), encoding="utf-8")
        status, body = self.get_themes()
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body)["selected"], {"theme": "discord", "accent": ""})

        path.write_text(json.dumps({"theme": "dark", "accent": "#AABBCC"}),
                        encoding="utf-8")
        self.assertEqual(json.loads(self.get_theme()[1]),
                         {"theme": "dark", "accent": "#aabbcc"})

    def test_unknown_saved_theme_falls_back_to_discord(self):
        self.enable()
        path = self.home() / "themes.json"
        path.write_text(json.dumps({"theme": "tema-removido", "accent": "#123456"}),
                        encoding="utf-8")
        status, body = self.get_theme()
        self.assertEqual(status, 200, body)
        self.assertEqual(json.loads(body),
                         {"theme": "discord", "accent": "#123456"})


if __name__ == "__main__":
    unittest.main()
