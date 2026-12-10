"""Widgets de dashboard no canvas e rename Terminais -> Scripts."""

import json
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

WIDGETS = {
    "daily": "daily",
    "do-apps": "do-apps",
    "terminals": "scripts",
}


class DashboardWidgetTests(unittest.TestCase):
    def test_widgets_are_registered_by_their_modules(self):
        for module, kind in WIDGETS.items():
            with self.subTest(module=module):
                manifest = json.loads((ROOT / "modules" / module / "manifest.json").read_text())
                self.assertEqual(manifest.get("global"), "ui/global.js")
                js = (ROOT / "modules" / module / "ui" / "global.js").read_text()
                self.assertIn(f'__easyworkCanvasExt["{kind}"]', js)
                self.assertNotRegex(js, r"\.innerHTML\s*=")
                css = ROOT / "modules" / module / "ui" / "global.css"
                self.assertTrue(css.is_file(), css)

    def test_canvas_exposes_the_extension_registry(self):
        canvas = (ROOT / "modules" / "canvas" / "ui" / "main.js").read_text()
        self.assertIn("__easyworkCanvasExt", canvas)
        self.assertIn('element.type === "ext"', canvas)

    def test_scripts_tab_renamed_from_terminals(self):
        manifest = json.loads((ROOT / "modules" / "terminals" / "manifest.json").read_text())
        self.assertEqual(manifest["name"], "Scripts")
        sub = manifest["submodules"][0]
        self.assertEqual(sub["name"], "Scripts")
        self.assertEqual(sub["nav"]["label"], "Scripts")
        self.assertEqual(sub["nav"]["path"], "/scripts")
        # O id/API continuam "terminals" para preservar estado e rotas.
        self.assertEqual(manifest["id"], "terminals")

    def test_legacy_terminals_route_redirects(self):
        core = (ROOT / "web" / "core.js").read_text()
        self.assertIn('path === "/terminals"', core)
        self.assertIn('history.replaceState({}, "", "/scripts")', core)

    def test_scripts_page_title_is_scripts(self):
        page = (ROOT / "modules" / "terminals" / "ui" / "main.js").read_text()
        self.assertIn('h("h1", null, "Scripts")', page)


if __name__ == "__main__":
    unittest.main()
