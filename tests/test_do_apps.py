"""Testes do modulo do-apps (API DigitalOcean mockada)."""

import gzip
import importlib.util
import json
import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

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


class LogsHelpersTests(unittest.TestCase):
    def test_strip_ansi_colors_osc_and_cr(self):
        raw = (
            "\x1b[31merror\x1b[0m\r\n"
            "\x1b]0;build title\x07ok\r"
            "done\x1b[?25l"
        )
        self.assertEqual(do_mod._strip_ansi(raw), "error\nok\ndone")

    def test_clean_log_keeps_sgr_and_strips_other_escapes(self):
        raw = (
            "\x1b[34mblue\x1b[0m\r\n"
            "\x1b[2Kok\x1b]0;title\x07done\x1b[?25l"
        )
        self.assertEqual(do_mod._clean_log(raw), "\x1b[34mblue\x1b[0m\nokdone")

    def test_collect_logs_keeps_sgr_colors(self):
        content, historic, live, truncated = do_mod._collect_logs(
            ["https://a.digitaloceanspaces.com/1.log"], None,
            lambda url, timeout=20, max_bytes=0: b"\x1b[31mred\x1b[0m\n")
        self.assertEqual(content, "\x1b[31mred\x1b[0m\n")
        self.assertEqual(historic, 1)
        self.assertFalse(live)
        self.assertFalse(truncated)

    def test_decode_log_plain_text(self):
        self.assertEqual(do_mod._decode_log("linha 1\nlinha 2".encode()), "linha 1\nlinha 2")

    def test_decode_log_gzip_by_magic(self):
        raw = gzip.compress("build ok\n\x1b[32mverde\x1b[0m".encode())
        self.assertEqual(do_mod._decode_log(raw), "build ok\n\x1b[32mverde\x1b[0m")

    def test_decode_log_content_encoding_gzip(self):
        raw = gzip.compress(b"deploy ok")
        self.assertEqual(do_mod._decode_log(raw, "gzip"), "deploy ok")

    def test_decode_log_invalid_utf8_replaced(self):
        self.assertIn("\ufffd", do_mod._decode_log(b"ok \xff"))

    def test_collect_logs_order_historic_and_live(self):
        calls = []
        payload = {
            "https://a.digitaloceanspaces.com/1.log": b"build 1\n",
            "https://a.digitaloceanspaces.com/2.log": b"build 2\n",
            "https://live.ondigitalocean.app/logs": b"live tail\n",
        }

        def fake_fetch(url, timeout=20, max_bytes=0):
            calls.append((url, timeout, max_bytes))
            return payload[url]

        content, historic, live, truncated = do_mod._collect_logs(
            list(payload)[:2], "https://live.ondigitalocean.app/logs", fake_fetch)
        self.assertEqual(content, "build 1\nbuild 2\nlive tail\n")
        self.assertEqual(historic, 2)
        self.assertTrue(live)
        self.assertFalse(truncated)
        self.assertEqual([c[0] for c in calls], list(payload))

    def test_collect_logs_wss_live_ignored(self):
        def fake_fetch(url, timeout=20, max_bytes=0):
            return b"historico\n"

        content, historic, live, _ = do_mod._collect_logs(
            ["https://a.digitaloceanspaces.com/1.log"], "wss://live.ondigitalocean.app", fake_fetch)
        self.assertEqual(content, "historico\n")
        self.assertEqual(historic, 1)
        self.assertFalse(live)

    def test_collect_logs_limits_historic_to_8(self):
        calls = []

        def fake_fetch(url, timeout=20, max_bytes=0):
            calls.append(url)
            return b"x"

        do_mod._collect_logs([f"https://a.digitaloceanspaces.com/{i}" for i in range(12)],
                             None, fake_fetch)
        self.assertEqual(len(calls), 8)

    def test_collect_logs_truncates_keeping_tail(self):
        head = "A" * 200_000
        tail = "B" * 200_000
        _, _, _, truncated = do_mod._collect_logs(
            ["https://a.digitaloceanspaces.com/1.log"],
            None,
            lambda url, timeout=20, max_bytes=0: (head + tail).encode(),
        )
        self.assertTrue(truncated)
        content, _, _, _ = do_mod._collect_logs(
            ["https://a.digitaloceanspaces.com/1.log"],
            None,
            lambda url, timeout=20, max_bytes=0: (head + tail).encode(),
        )
        self.assertEqual(len(content), 300_000)
        self.assertEqual(content, (head + tail)[-300_000:])
        self.assertTrue(content.endswith(tail))
        self.assertFalse(content.startswith("A" * 200_000))

    def test_collect_logs_propagates_fetch_errors(self):
        def failing(url, timeout=20, max_bytes=0):
            raise do_mod.DOError(502, "falhou")

        with self.assertRaises(do_mod.DOError):
            do_mod._collect_logs(["https://a.digitaloceanspaces.com/1.log"], None, failing)

    def test_collect_logs_rejects_ssrf_url(self):
        def validating_fetch(url, timeout=20, max_bytes=0):
            do_mod._check_log_url(url)
            return b"ok"

        with self.assertRaises(do_mod.DOError):
            do_mod._collect_logs(["https://evil.example.com/1.log"], None, validating_fetch)

    def test_fetch_url_rejects_non_https_without_network(self):
        client = do_mod.DOClient("token")
        with self.assertRaises(do_mod.DOError):
            client.fetch_url("http://127.0.0.1:8080/secret")

    def test_check_log_url_accepts_digitalocean_hosts(self):
        for url in (
            "https://nyc3.digitaloceanspaces.com/bucket/build.log?token=1",
            "https://app.ondigitalocean.app/logs",
            "https://api.digitalocean.com/v2/logs",
        ):
            self.assertEqual(do_mod._check_log_url(url), url)

    def test_check_log_url_rejects_ssrf(self):
        for url in (
            "http://nyc3.digitaloceanspaces.com/build.log",
            "https://evil.example.com/build.log",
            "https://digitalocean.app.evil.com/build.log",
            "https://nyc3.digitaloceanspaces.com@evil.com/build.log",
            "https://user:pass@nyc3.digitaloceanspaces.com/build.log",
            "wss://live.ondigitalocean.app/logs",
        ):
            with self.assertRaises(do_mod.DOError):
                do_mod._check_log_url(url)

    def test_parse_log_type(self):
        self.assertEqual(do_mod.parse_log_type(None), "BUILD")
        self.assertEqual(do_mod.parse_log_type(""), "BUILD")
        self.assertEqual(do_mod.parse_log_type("deploy"), "DEPLOY")
        self.assertEqual(do_mod.parse_log_type(" run "), "RUN")
        for bad in ("buildx", "logs", "../BUILD"):
            with self.assertRaises(ValueError):
                do_mod.parse_log_type(bad)

    def test_clean_uuid(self):
        good = "11111111-1111-1111-1111-111111111111"
        self.assertEqual(do_mod.clean_uuid(good), good)
        for bad in (None, "", "dep-active", good + "x"):
            with self.assertRaises(ValueError):
                do_mod.clean_uuid(bad)


class LogsRouteTests(unittest.TestCase):
    class ApiError(Exception):
        def __init__(self, status, code, message):
            super().__init__(message)
            self.status, self.code, self.message = status, code, message

    class FakeClient:
        historic_urls = ["https://a.digitaloceanspaces.com/1.log"]
        live_url = "https://live.ondigitalocean.app/logs"

        def __init__(self, token):
            self.token = token

        def log_urls(self, app_id, deployment_id, log_type):
            LogsRouteTests.last_type = log_type
            return {"historic_urls": self.historic_urls, "live_url": self.live_url}

        def fetch_url(self, url, timeout=20, max_bytes=0):
            return b"build ok\n" if "spaces" in url else b"live ok\n"

    def setUp(self):
        self.ctx = SimpleNamespace(
            module_id="do-apps",
            ApiError=self.ApiError,
            config=lambda: {},
        )
        self.routes = {r.path: r for r in do_mod.register(self.ctx)}
        self.env = mock.patch.dict(os.environ, {"DIGITALOCEAN_ACCESS_TOKEN": "fake-token"})
        self.env.start()
        self.client_patch = mock.patch.object(do_mod, "DOClient", self.FakeClient)
        self.client_patch.start()

    def tearDown(self):
        self.client_patch.stop()
        self.env.stop()

    def _call(self, query):
        return self.routes["/logs"].handler(SimpleNamespace(query=query, json={}))

    def test_route_returns_content_without_urls(self):
        app = "11111111-1111-1111-1111-111111111111"
        dep = "22222222-2222-2222-2222-222222222222"
        out = self._call({"app": app, "deployment": dep, "type": "build"})
        self.assertEqual(out["app_id"], app)
        self.assertEqual(out["deployment_id"], dep)
        self.assertEqual(out["type"], "BUILD")
        self.assertEqual(out["historic"], 1)
        self.assertTrue(out["live"])
        self.assertFalse(out["truncated"])
        self.assertIn("build ok", out["content"])
        self.assertIn("live ok", out["content"])
        self.assertNotIn("http", json.dumps(out))
        self.assertNotIn("fake-token", json.dumps(out))
        self.assertTrue(out["fetched_at"].endswith("Z"))

    def test_route_rejects_bad_type(self):
        with self.assertRaises(self.ApiError) as cm:
            self._call({"app": "11111111-1111-1111-1111-111111111111",
                        "deployment": "22222222-2222-2222-2222-222222222222",
                        "type": "TAIL"})
        self.assertEqual(cm.exception.status, 400)

    def test_route_rejects_bad_uuid(self):
        with self.assertRaises(self.ApiError) as cm:
            self._call({"app": "dep-active",
                        "deployment": "22222222-2222-2222-2222-222222222222"})
        self.assertEqual(cm.exception.status, 400)


if __name__ == "__main__":
    unittest.main()