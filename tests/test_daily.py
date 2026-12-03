"""Testes do modulo daily: autocomplete de issues via GraphQL e REST.

Sem rede e sem `gh` real: o servidor roda com um FakeGh local.
"""

import json
import sys
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from test_core import Base, Core, FakeGh, GitHub, create_server  # noqa: E402


def issue_node(number, *, title, state="OPEN", repo="acme/api"):
    return {
        "number": number,
        "title": title,
        "url": f"https://github.com/{repo}/issues/{number}",
        "state": state,
        "repository": {"nameWithOwner": repo},
    }


class DailyFakeGh(FakeGh):
    """FakeGh para a busca GraphQL e para a resolucao REST por numero exato."""

    def __init__(self, nodes=(), **kwargs):
        super().__init__(**kwargs)
        self.nodes = list(nodes)

    def _graphql(self, q):
        if "search(" in q:
            return {"data": {"search": {"nodes": self.nodes}}}
        return super()._graphql(q)

    def _rest(self, endpoint, with_headers=False):
        if endpoint == "/repos/acme/api/issues/2403":
            return 0, json.dumps({
                "number": 2403,
                "title": "Corrigir login",
                "html_url": "https://github.com/acme/api/issues/2403",
                "state": "open",
            }).encode(), b""
        if endpoint == "/repos/acme/api/issues/999":
            # A API REST de issues tambem devolve PRs; o backend deve ignora-los.
            return 0, json.dumps({
                "number": 999,
                "title": "Um pull request",
                "html_url": "https://github.com/acme/api/pull/999",
                "state": "open",
                "pull_request": {"url": "https://api.github.com/repos/acme/api/pulls/999"},
            }).encode(), b""
        return super()._rest(endpoint, with_headers=with_headers)


class DailyTests(Base):
    def setUp(self):
        super().setUp()
        self.fake = DailyFakeGh([
            issue_node(42, title="BHS timeout"),
            issue_node(43, title="BHS antigo", state="CLOSED"),
            {"title": "sem numero"},
            None,
        ])
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        st, body = self.call("PUT", "/api/modules/daily/config",
                             {"org": "acme", "repo": "acme/api"}, self.csrf())
        self.assertEqual(st, 200, body)

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        super().tearDown()

    def call(self, method, path, body=None, headers=None):
        h = {"Host": f"127.0.0.1:{self.port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data,
                                     method=method, headers=h)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            with e:
                return e.code, e.read().decode()

    def csrf(self):
        return {"X-EasyWork": "1"}

    def search(self, q, extra=""):
        return self.call("GET", "/api/m/daily/search?refresh=1&q="
                         + urllib.parse.quote(q) + extra)

    def graphql_payloads(self):
        out = []
        for args, stdin in self.fake.calls:
            if args[:2] == ["api", "graphql"]:
                out.append(json.loads(stdin))
        return out

    def rest_calls(self):
        return [args[-1] for args, _ in self.fake.calls
                if args[:3] == ["api", "--method", "GET"]]

    def test_exact_number_resolves_via_rest_with_title_url_and_repo(self):
        for query in ("@Issue 2403", "Issue 2403", "2403", "#2403"):
            with self.subTest(query=query):
                self.fake.calls.clear()
                st, body = self.search(query)
                self.assertEqual(st, 200, body)
                items = json.loads(body)["items"]
                self.assertEqual(len(items), 1, query)
                self.assertEqual(items[0], {
                    "number": 2403,
                    "title": "Corrigir login",
                    "url": "https://github.com/acme/api/issues/2403",
                    "state": "open",
                    "repo": "acme/api",
                })
                self.assertEqual(self.rest_calls(), ["/repos/acme/api/issues/2403"])
                self.assertEqual(self.graphql_payloads(), [])

    def test_exact_number_ignores_pull_requests(self):
        self.fake.calls.clear()
        st, body = self.search("999")
        self.assertEqual(st, 200, body)
        self.assertEqual(json.loads(body)["items"], [])
        self.assertEqual(self.rest_calls(), ["/repos/acme/api/issues/999"])
        self.assertEqual(self.graphql_payloads(), [])

    def test_text_search_uses_graphql_with_org_scope_and_default_limit(self):
        self.fake.calls.clear()
        st, body = self.search("bhs")
        self.assertEqual(st, 200, body)
        items = json.loads(body)["items"]
        self.assertEqual([i["number"] for i in items], [42, 43])
        self.assertEqual(items[0]["repo"], "acme/api")
        self.assertEqual(items[0]["state"], "open")
        self.assertEqual(items[1]["state"], "closed")

        payloads = [p for p in self.graphql_payloads() if "search(" in p["query"]]
        self.assertEqual(len(payloads), 1)
        payload = payloads[0]
        self.assertEqual(payload["variables"]["n"], 8)
        self.assertEqual(
            payload["variables"]["q"],
            "is:issue in:title bhs org:acme sort:updated-desc",
        )
        self.assertIn("first: $n", payload["query"])

    def test_empty_or_invalid_query_is_rejected_without_calling_gh(self):
        for path in (
            "/api/m/daily/search",
            "/api/m/daily/search?q=",
            "/api/m/daily/search?q=" + urllib.parse.quote("x;rm -rf /"),
        ):
            with self.subTest(path=path):
                self.fake.calls.clear()
                st, body = self.call("GET", path)
                self.assertEqual(st, 400, path)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")
                self.assertEqual(self.fake.calls, [])

    def test_single_character_query_returns_empty_without_calling_gh(self):
        self.fake.calls.clear()
        st, body = self.call("GET", "/api/m/daily/search?q=a")
        self.assertEqual(st, 200, body)
        self.assertEqual(json.loads(body)["items"], [])
        self.assertEqual(self.fake.calls, [])

    def test_disabled_submodule_returns_409_and_never_writes(self):
        st, _ = self.call("PUT", "/api/units/daily.daily", {"on": False}, self.csrf())
        self.assertEqual(st, 200)
        self.fake.calls.clear()
        st, body = self.call("GET", "/api/m/daily/search?q=bhs")
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "disabled")
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.fake.writes, [])


if __name__ == "__main__":
    unittest.main()
