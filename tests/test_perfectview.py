"""Testes do backend de busca do perfectView (4Speed). Sem rede."""

import json
import sys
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


class SearchFake(FakeGh):
    def __init__(self):
        super().__init__()
        self.last_query = ""
        self.last_vars = {}

    def __call__(self, args, stdin):
        if args[:2] == ["api", "graphql"]:
            payload = json.loads(stdin)
            self.last_query = payload.get("query") or ""
            self.last_vars = payload.get("variables") or {}
        return super().__call__(args, stdin)

    def _graphql(self, q):
        if "search(" in q and "... on Issue" in q:
            nodes = []
            for i in range(12):
                nodes.append({
                    "number": 2400 + i,
                    "title": f"BHS issue {i}",
                    "url": f"https://github.com/acme/api/issues/{2400 + i}",
                    "state": "OPEN" if i % 2 == 0 else "CLOSED",
                    "updatedAt": "2026-11-30T10:00:00Z",
                    "repository": {"nameWithOwner": "acme/api"},
                    "__typename": "Issue",
                })
            return {"data": {"search": {"nodes": nodes}}}
        return super()._graphql(q)


class PerfectViewSearchTests(unittest.TestCase):
    def setUp(self):
        Base.setUp(self)
        self.fake = SearchFake()
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        st, _ = self.call("PUT", "/api/modules/perfectview/config", {"org": "acme", "repo": "acme/api"})
        assert st == 200, st

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        Base.tearDown(self)

    def call(self, method, path, body=None):
        data = None
        headers = {"Host": f"127.0.0.1:{self.port}"}
        if body is not None:
            data = json.dumps(body).encode()
            headers.update({"Content-Type": "application/json", "X-EasyWork": "1"})
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def test_searches_issue_titles_scoped_to_org(self):
        st, body = self.call("GET", "/api/m/perfectview/search?q=bhs&limit=10")
        self.assertEqual(st, 200, body)
        data = json.loads(body)
        self.assertEqual(data["q"], "bhs")
        self.assertEqual(len(data["items"]), 10)  # limite maximo
        first = data["items"][0]
        self.assertEqual(first["number"], 2400)
        self.assertEqual(first["repo"], "acme/api")
        self.assertEqual(first["state"], "open")
        self.assertIn("BHS", first["title"])
        query = self.fake.last_vars["q"]
        self.assertIn("is:issue", query)
        self.assertIn("in:title", query)
        self.assertIn("org:acme", query)
        self.assertEqual(self.fake.last_vars["n"], 10)

    def test_limit_is_capped_and_invalid_queries_rejected(self):
        st, body = self.call("GET", "/api/m/perfectview/search?q=bhs&limit=999")
        self.assertEqual(st, 200)
        self.assertEqual(len(json.loads(body)["items"]), 10)
        for path in (
            "/api/m/perfectview/search",
            "/api/m/perfectview/search?q=",
            "/api/m/perfectview/search?q=" + ("x" * 121),
            "/api/m/perfectview/search?q=bhs%22%20is:pr",
        ):
            self.assertEqual(self.call("GET", path)[0], 400, path)

    def test_route_is_disabled_when_search_submodule_is_off(self):
        self.call("PUT", "/api/units/perfectview.search", {"on": False})
        self.assertEqual(self.call("GET", "/api/m/perfectview/search?q=bhs")[0], 409)

    def test_search_never_writes(self):
        self.call("GET", "/api/m/perfectview/search?q=bhs")
        self.assertEqual(self.fake.writes, [])
        for args, _ in self.fake.calls:
            self.assertNotIn("POST", args)
            self.assertNotIn("DELETE", args)


if __name__ == "__main__":
    unittest.main()
