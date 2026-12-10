"""Testes das extensoes do MVP: assets, gating e configuracao segura.

Sem rede e sem `gh` real: o servidor roda com o FakeGh do test_core.
"""

import json
import re
import shutil
import subprocess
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

from easywork.app import Core, create_server  # noqa: E402
from easywork.ghclient import GitHub  # noqa: E402
from test_core import Base, FakeGh  # noqa: E402

BOARD_UI = ROOT / "modules" / "github-projects" / "ui"


class ExtensionAssetTests(Base):
    def setUp(self):
        super().setUp()
        self.core = Core(github=GitHub(runner=FakeGh()))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        super().tearDown()

    def get(self, path):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            headers={"Host": f"127.0.0.1:{self.port}"},
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.headers.get("Content-Type", ""), res.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type", ""), e.read().decode()

    def get_raw(self, path):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            headers={"Host": f"127.0.0.1:{self.port}"},
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.headers.get("Content-Type", ""), res.read()
        except urllib.error.HTTPError as e:
            return e.code, e.headers.get("Content-Type", ""), e.read()

    def put(self, path, body):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
            data=json.dumps(body).encode(),
            method="PUT",
            headers={"Host": f"127.0.0.1:{self.port}", "Content-Type": "application/json", "X-EasyWork": "1"},
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, json.loads(res.read().decode())
        except urllib.error.HTTPError as e:
            return e.code, json.loads(e.read().decode())

    def view(self):
        return json.loads(self.get("/api/modules")[2])

    def test_each_feature_is_an_extension_card_without_nav(self):
        mods = {m["id"]: m for m in self.view()["modules"]}
        for mid in ("perfectview", "issue-viewer", "ai-providers", "pegasus-cursor", "enchance-animations", "my-grid"):
            self.assertIn(mid, mods)
            self.assertTrue(all(not sub["nav"] for sub in mods[mid]["submodules"]), mid)
        perfect = mods["perfectview"]
        self.assertTrue(perfect["enabled"])
        self.assertEqual(
            [s["id"] for s in perfect["submodules"]],
            ["cache", "priority", "sort", "cards", "order", "search"],
        )
        for mid in ("perfectview", "issue-viewer", "ai-providers", "pegasus-cursor"):
            self.assertTrue(mods[mid]["enabled"], mid)
        self.assertFalse(mods["enchance-animations"]["enabled"])
        self.assertFalse(mods["my-grid"]["enabled"])
        self.assertIn("temas", mods)
        self.assertFalse(mods["temas"]["enabled"])
        self.assertTrue(mods["temas"]["submodules"][0]["nav"])
        for mid in ("my-prs", "daily"):
            self.assertIn(mid, mods)
            self.assertTrue(mods[mid]["enabled"], mid)
            self.assertTrue(mods[mid]["submodules"][0]["nav"], mid)
        self.assertIn("terminals", mods)
        self.assertFalse(mods["terminals"]["enabled"])
        terminal_nav = mods["terminals"]["submodules"][0]["nav"]
        self.assertTrue(terminal_nav)
        self.assertEqual(terminal_nav["label"], "Scripts")
        self.assertEqual(terminal_nav["path"], "/scripts")
        # Extensoes de recurso nao criam item no menu lateral.
        self.assertEqual({n["path"] for n in self.view()["nav"]}, {"/board", "/reviews", "/my-prs", "/daily", "/do-apps"})

    def test_feature_assets_are_served_from_their_modules(self):
        self.put("/api/units/temas.themes", {"on": True})
        self.put("/api/units/enchance-animations.animations", {"on": True})
        self.put("/api/units/my-grid.nav-order", {"on": True})
        self.put("/api/units/terminals.terminals", {"on": True})
        for path, needle in (
            ("/modules/perfectview/ui/cache.css", ".refresh-dot"),
            ("/modules/perfectview/ui/sort.css", ".sort-arrow"),
            ("/modules/perfectview/ui/cards.css", ".board-card"),
            ("/modules/perfectview/ui/cards.js", "renderCards"),
            ("/modules/perfectview/ui/global.js", "4Speed"),
            ("/modules/perfectview/ui/search.css", ".fs-modal"),
            ("/modules/my-prs/ui/main.js", "Meus PRs"),
            ("/modules/my-prs/ui/main.css", ".pr-card"),
            ("/modules/daily/ui/main.js", "Daily"),
            ("/modules/daily/ui/main.css", ".daily-suggest"),
            ("/modules/issue-viewer/ui/viewer.js", "installIssueViewer"),
            ("/modules/issue-viewer/ui/viewer.css", ".iv-drawer"),
            ("/modules/pegasus-cursor/ui/global.js", "Pegasus"),
            ("/modules/pegasus-cursor/ui/cursor.css", "--ew-cursor"),
            ("/modules/temas/ui/global.js", "initTemas"),
            ("/modules/temas/ui/theme.js", "applyTheme"),
            ("/modules/temas/ui/main.js", "Restaurar padrão"),
            ("/modules/temas/ui/main.css", ".tm-grid"),
            ("/modules/temas/ui/temas.css", "ew-side-toggle"),
            ("/modules/temas/ui/themes/themes.json", '"discord"'),
            ("/modules/temas/ui/themes/discord.css", "--accent: #5865f2"),
            ("/modules/temas/ui/themes/midnight.css", "--accent: #38d6ff"),
            ("/modules/enchance-animations/ui/global.js", "EnchanceAnimations"),
            ("/modules/enchance-animations/ui/animations.css", "prefers-reduced-motion"),
            ("/modules/my-grid/ui/global.js", "MyGrid"),
            ("/modules/my-grid/ui/main.css", "ew-mygrid-nav"),
            ("/modules/terminals/ui/main.js", "Scripts"),
            ("/modules/terminals/ui/main.css", None),
            ("/modules/terminals/ui/global.js", "__easyworkCanvasExt[\"scripts\"]"),
            ("/modules/terminals/ui/global.css", ".cv-ext-scripts"),
        ):
            status, ctype, body = self.get(path)
            self.assertEqual(status, 200, path)
            if needle:
                self.assertIn(needle, body)
        status, ctype, body = self.get_raw("/modules/pegasus-cursor/ui/pegasus-cursor.png")
        self.assertEqual(status, 200)
        self.assertIn("image/png", ctype)
        self.assertTrue(body.startswith(b"\x89PNG"))
        self.assertEqual(self.get("/modules/github-projects/ui/board.css")[0], 404)

    def test_board_main_js_delegates_features_to_extensions(self):
        status, ctype, body = self.get("/modules/github-projects/ui/main.js")
        self.assertEqual(status, 200)
        self.assertIn("javascript", ctype)
        self.assertNotIn("innerHTML", body)
        for needle in (
            "perfectview.cache",
            "perfectview.priority",
            "perfectview.sort",
            "perfectview.cards",
            "perfectview.order",
            "/modules/perfectview/ui/cards.js",
        ):
            self.assertIn(needle, body)
        self.assertNotIn("/modules/issue-viewer/ui/viewer.js", body)
        self.assertNotIn("/modules/github-projects/ui/board.css", body)

    def test_aparencia_route_was_removed_from_core(self):
        core = (ROOT / "web" / "core.js").read_text()
        self.assertNotIn("/aparencia", core)
        index = (ROOT / "web" / "index.html").read_text()
        self.assertNotIn("/web/cursor.js", index)
        theme = (ROOT / "web" / "theme.css").read_text()
        self.assertNotIn("--ew-cursor", theme)

    def test_legacy_terminals_route_redirects_to_scripts(self):
        core = (ROOT / "web" / "core.js").read_text()
        self.assertIn('path === "/terminals"', core)
        self.assertIn('history.replaceState({}, "", "/scripts")', core)
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["terminals"]["submodules"][0]["nav"]["path"], "/scripts")

    def test_pegasus_config_roundtrip_and_validation(self):
        status, _, raw = self.get("/api/modules/pegasus-cursor/config")
        body = json.loads(raw)
        self.assertEqual(status, 200)
        self.assertEqual(body, {"on": True, "color": "#e6edf3", "rainbow": True})

        status, body = self.put("/api/modules/pegasus-cursor/config", {"color": "#ABCDEF", "rainbow": False, "on": True})
        self.assertEqual(status, 200)
        self.assertEqual(body["color"], "#abcdef")
        self.assertFalse(body["rainbow"])

        self.assertEqual(self.put("/api/modules/pegasus-cursor/config", {"color": "vermelho"})[0], 400)
        self.assertEqual(self.put("/api/modules/pegasus-cursor/config", {"rainbow": "talvez"})[0], 200)
        self.assertFalse(json.loads(self.get("/api/modules/pegasus-cursor/config")[2])["rainbow"])

    def test_global_modules_are_exposed_only_while_enabled(self):
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["pegasus-cursor"]["global"], "/modules/pegasus-cursor/ui/global.js")
        self.assertEqual(mods["issue-viewer"]["global"], "/modules/issue-viewer/ui/viewer.js")
        self.assertEqual(mods["perfectview"]["global"], "/modules/perfectview/ui/global.js")
        self.assertIsNone(mods["temas"]["global"])
        self.put("/api/units/pegasus-cursor.cursor", {"on": False})
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertIsNone(mods["pegasus-cursor"]["global"])
        self.assertEqual(self.get("/modules/pegasus-cursor/ui/global.js")[0], 404)
        self.put("/api/units/temas.themes", {"on": True})
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["temas"]["global"], "/modules/temas/ui/global.js")
        self.assertIsNone(mods["enchance-animations"]["global"])
        self.put("/api/units/enchance-animations.animations", {"on": True})
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["enchance-animations"]["global"], "/modules/enchance-animations/ui/global.js")
        self.assertIsNone(mods["my-grid"]["global"])
        self.put("/api/units/my-grid.nav-order", {"on": True})
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["my-grid"]["global"], "/modules/my-grid/ui/global.js")
        self.assertIsNone(mods["terminals"]["global"])
        self.put("/api/units/terminals.terminals", {"on": True})
        mods = {m["id"]: m for m in self.view()["modules"]}
        self.assertEqual(mods["terminals"]["global"], "/modules/terminals/ui/global.js")

    def test_temas_theme_state_routes(self):
        self.put("/api/units/temas.themes", {"on": True})
        status, _, raw = self.get("/api/m/temas/themes")
        self.assertEqual(status, 200)
        data = json.loads(raw)
        self.assertEqual(
            [t["id"] for t in data["themes"]],
            ["dark", "light", "discord", "discord-dracula", "discord-light",
             "discord-high-contrast", "midnight"],
        )
        self.assertEqual(data["selected"], {"theme": "discord", "accent": ""})
        self.assertEqual(data["fallback"], "dark")
        status, body = self.put("/api/m/temas/theme", {"theme": "midnight", "accent": "#ABCDEF"})
        self.assertEqual(status, 200)
        self.assertEqual(body["theme"], "midnight")
        self.assertEqual(body["accent"], "#abcdef")
        self.assertEqual(self.put("/api/m/temas/theme", {"theme": "neon"})[0], 400)
        self.assertEqual(self.put("/api/m/temas/theme", {"theme": "dark", "accent": "azul"})[0], 400)

    def test_perfectview_config_defaults(self):
        status, _, raw = self.get("/api/modules/perfectview/config")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(raw), {"org": "", "repo": "", "preferViewer": True, "status_order": ""})
        status, body = self.put("/api/modules/perfectview/config", {"status_order": "Em Andamento, Revisão de PR"})
        self.assertEqual(status, 200)
        self.assertEqual(body["status_order"], "Em Andamento, Revisão de PR")
        self.assertEqual(self.put("/api/modules/perfectview/config", {"status_order": "x; rm -rf"})[0], 400)

    def test_every_extension_asset_parses_as_es_module(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("node indisponivel; validacao fica para o navegador")
        for path in (
            BOARD_UI / "main.js",
            ROOT / "modules" / "perfectview" / "ui" / "cards.js",
            ROOT / "modules" / "perfectview" / "ui" / "global.js",
            ROOT / "modules" / "my-prs" / "ui" / "main.js",
            ROOT / "modules" / "daily" / "ui" / "main.js",
            ROOT / "modules" / "issue-viewer" / "ui" / "viewer.js",
            ROOT / "modules" / "pegasus-cursor" / "ui" / "global.js",
            ROOT / "modules" / "temas" / "ui" / "global.js",
            ROOT / "modules" / "temas" / "ui" / "theme.js",
            ROOT / "modules" / "temas" / "ui" / "main.js",
            ROOT / "modules" / "enchance-animations" / "ui" / "global.js",
            ROOT / "modules" / "my-grid" / "ui" / "global.js",
            ROOT / "modules" / "terminals" / "ui" / "main.js",
            ROOT / "modules" / "terminals" / "ui" / "global.js",
        ):
            with tempfile.NamedTemporaryFile("w", suffix=".mjs", delete=False, encoding="utf-8") as tmp:
                tmp.write(path.read_text(encoding="utf-8"))
                name = tmp.name
            try:
                proc = subprocess.run([node, "--check", name], capture_output=True, text=True)
            finally:
                Path(name).unlink(missing_ok=True)
            self.assertEqual(proc.returncode, 0, f"{path}: {proc.stderr}")

    def test_no_private_paths_or_hardcoded_org(self):
        for path in (
            BOARD_UI / "main.js",
            ROOT / "modules" / "pegasus-cursor" / "ui" / "global.js",
            ROOT / "modules" / "issue-viewer" / "backend.py",
        ):
            body = path.read_text()
            self.assertIsNone(re.search(r"/home/[\w.-]+", body), path)
            self.assertNotIn("github.com/acme", body)


if __name__ == "__main__":
    unittest.main()
