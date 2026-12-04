"""Testes do agrupamento de extensoes em pacotes (ex.: perfectView).

Sem rede e sem `gh` real: o servidor roda com o FakeGh do test_core.
"""

import json
import sys
import tempfile
import threading
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from easywork import registry  # noqa: E402
from easywork.app import Core, create_server  # noqa: E402
from easywork.ghclient import GitHub  # noqa: E402
from test_core import Base, FakeGh  # noqa: E402

PACKAGE = "perfectview"
PACKAGE_MODULES = {
    "perfectview",
    "discord-theme",
    "enchance-animations",
    "pegasus-cursor",
    "my-grid",
}
STANDALONE = ("terminals", "daily", "issue-viewer", "ai-providers", "my-prs")


def manifest(module_id, package=None):
    data = {
        "id": module_id,
        "name": module_id,
        "submodules": [{"id": "sub", "name": "Sub", "defaultOn": False}],
    }
    if package is not None:
        data["package"] = package
    return data


class PackageManifestTests(unittest.TestCase):
    def test_member_manifests_declare_package(self):
        for name in PACKAGE_MODULES - {"perfectview"}:
            path = ROOT / "modules" / name / "manifest.json"
            data = json.loads(path.read_text(encoding="utf-8"))
            self.assertEqual(data["id"], name)
            self.assertEqual(data.get("package"), PACKAGE)

    def test_discover_reads_package(self):
        mods = registry.discover()
        self.assertEqual({m.id for m in mods.values() if m.package == PACKAGE}, PACKAGE_MODULES)
        for name in STANDALONE:
            self.assertIsNone(mods[name].package, name)


class PackageDiscoveryTests(unittest.TestCase):
    def write_module(self, base, module_id, package=None):
        directory = base / module_id
        directory.mkdir()
        (directory / "manifest.json").write_text(
            json.dumps(manifest(module_id, package)), encoding="utf-8")

    def test_invalid_package_falls_back_to_none(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            self.write_module(base, "demo-mod", "Pacote Invalido!")
            mods = registry.discover(base)
            self.assertIsNone(mods["demo-mod"].package)

    def test_valid_package_marks_root_and_member(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            self.write_module(base, "demo-pkg")
            self.write_module(base, "demo-member", "demo-pkg")
            mods = registry.discover(base)
            self.assertEqual(mods["demo-pkg"].package, "demo-pkg")
            self.assertEqual(mods["demo-member"].package, "demo-pkg")

    def test_unknown_package_does_not_break_discover(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            self.write_module(base, "demo-orphan", "sem-raiz")
            mods = registry.discover(base)
            self.assertEqual(mods["demo-orphan"].package, "sem-raiz")


class ModulesApiPackageTests(Base):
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
        with urllib.request.urlopen(req) as res:
            return res.status, json.loads(res.read().decode())

    def test_api_exposes_package(self):
        status, data = self.get("/api/modules")
        self.assertEqual(status, 200)
        modules = {m["id"]: m for m in data["modules"]}
        self.assertTrue(all("package" in m for m in data["modules"]))
        self.assertEqual(
            {mid for mid, m in modules.items() if m["package"] == PACKAGE},
            PACKAGE_MODULES,
        )
        for mid in STANDALONE:
            self.assertIsNone(modules[mid]["package"], mid)

    def test_package_modules_expose_units(self):
        _, data = self.get("/api/modules")
        modules = {m["id"]: m for m in data["modules"]}
        units = [s["unit"] for mid in PACKAGE_MODULES for s in modules[mid]["submodules"]]
        self.assertTrue(units)
        self.assertTrue(all("." in unit for unit in units))


if __name__ == "__main__":
    unittest.main()
