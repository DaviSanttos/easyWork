"""Testes do modulo do-apps (API DigitalOcean mockada)."""

import importlib.util
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))

_spec = importlib.util.spec_from_file_location(
    "ewmod_do_apps", ROOT / "modules" / "do-apps" / "backend.py")
do_mod = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(do_mod)  # type: ignore[union-attr]

SAMPLE_APP = {
    "id": "11111111-1111-1111-1111-111111111111",
    "spec": {"name": "core-hml-server", "region": "nyc"},
    "region": "nyc",
    "tier_slug": "basic",
    "live_url": "https://core-hml.example.com",
    "active_deployment": {
        "id": "dep-active",
        "phase": "ACTIVE",
        "created_at": "2026-12-01T10:00:00Z",
        "updated_at": "2026-12-01T10:05:00Z",
        "cause": "manual",
        "progress": {"success_steps": 6, "total_steps": 6, "steps": []},
    },
}

BUILDING_APP = {
    "id": "22222222-2222-2222-2222-222222222222",
    "spec": {"name": "indiky-jobs", "region": "nyc"},
    "region": "nyc",
    "tier_slug": "professional",
    "in_progress_deployment": {
        "id": "dep-run",
        "phase": "BUILDING",
        "created_at": "2026-12-03T10:00:00Z",
        "cause": "commit abc pushed",
        "progress": {"success_steps": 1, "total_steps": 6, "steps": [
            {"name": "build", "status": "RUNNING", "message_base": "Building service"},
        ]},
    },
    "active_deployment": {"id": "dep-old", "phase": "SUPERSEDED"},
}


class DoAppsTests(unittest.TestCase):
    def test_normalize_app(self):
        row = do_mod.normalize_app(BUILDING_APP)
        self.assertTrue(row["building"])
        self.assertEqual(row["phase"], "BUILDING")
        self.assertEqual(row["current"]["step"], "Building service")

    def test_parse_favorites(self):
        raw = "11111111-1111-1111-1111-111111111111, bad,22222222-2222-2222-2222-222222222222"
        self.assertEqual(do_mod.parse_favorites(raw), [
            "11111111-1111-1111-1111-111111111111",
            "22222222-2222-2222-2222-222222222222",
        ])

    def test_parse_favorites_list_preserves_order(self):
        ids = [
            "22222222-2222-2222-2222-222222222222",
            "11111111-1111-1111-1111-111111111111",
        ]
        self.assertEqual(do_mod.parse_favorites(ids), ids)

    def test_active_app_not_building(self):
        row = do_mod.normalize_app(SAMPLE_APP)
        self.assertFalse(row["building"])
        self.assertEqual(row["phase"], "ACTIVE")

    def test_fetch_apps_by_ids_order(self):
        class FakeClient:
            def get_app(self, app_id: str):
                return {"id": app_id, "spec": {"name": app_id[:8], "region": "nyc"}}

        ids = [
            "11111111-1111-1111-1111-111111111111",
            "22222222-2222-2222-2222-222222222222",
        ]
        rows = do_mod.fetch_apps_by_ids(FakeClient(), ids)
        self.assertEqual([r["id"] for r in rows], ids)

    def test_region_object_from_api(self):
        app = {
            **SAMPLE_APP,
            "region": {"slug": "nyc", "label": "New York"},
            "spec": {**SAMPLE_APP["spec"], "region": "nyc"},
        }
        row = do_mod.normalize_app(app)
        self.assertEqual(row["region"], "nyc")


if __name__ == "__main__":
    unittest.main()