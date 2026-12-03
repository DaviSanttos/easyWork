"""Testes do modulo my-prs: normalizacao, query e gating.

Sem rede e sem `gh` real: o servidor roda com um FakeGh local.
"""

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

from test_core import Base, Core, FakeGh, GitHub, create_server  # noqa: E402


def pr_node(number, *, title, state, draft=False, merged=False, merged_at=None,
            repo="acme/api", author="octocat", review=None, additions=10, deletions=2):
    return {
        "number": number,
        "title": title,
        "url": f"https://github.com/{repo}/pull/{number}",
        "state": state,
        "isDraft": draft,
        "merged": merged,
        "mergedAt": merged_at,
        "createdAt": "2026-11-20T10:00:00Z",
        "updatedAt": "2026-11-29T10:00:00Z",
        "reviewDecision": review,
        "additions": additions,
        "deletions": deletions,
        "changedFiles": 4,
        "author": {"login": author},
        "repository": {"nameWithOwner": repo},
    }


class MyPrsFakeGh(FakeGh):
    """FakeGh que responde a busca GraphQL com os PullRequests informados."""

    def __init__(self, nodes=(), **kwargs):
        super().__init__(**kwargs)
        self.nodes = list(nodes)

    def _graphql(self, q):
        if "search(" in q:
            return {"data": {"search": {"nodes": self.nodes}}}
        return super()._graphql(q)


class MyPrsTests(Base):
    def setUp(self):
        super().setUp()
        self.fake = MyPrsFakeGh([
            pr_node(101, title="Aberto", state="OPEN", author="octocat",
                    review="APPROVED", additions=12, deletions=3),
            pr_node(102, title="Rascunho", state="OPEN", draft=True,
                    review="REVIEW_REQUIRED", additions=7, deletions=0),
            pr_node(103, title="Fechado", state="CLOSED", author="hubot",
                    review=None, additions=1, deletions=9),
            pr_node(104, title="Mergeado", state="MERGED", merged=True,
                    merged_at="2026-11-30T12:00:00Z", author="mona",
                    review="APPROVED", additions=40, deletions=5),
            {"title": "sem numero"},
            None,
        ])
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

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

    def graphql_payloads(self):
        out = []
        for args, stdin in self.fake.calls:
            if args[:2] == ["api", "graphql"]:
                out.append(json.loads(stdin))
        return out

    def test_normalizes_statuses_repo_author_and_diff(self):
        st, body = self.call("GET", "/api/m/my-prs/prs?refresh=1")
        self.assertEqual(st, 200, body)
        items = json.loads(body)["items"]
        # nós inválidos (sem numero) nao entram na resposta
        self.assertEqual([i["number"] for i in items], [101, 102, 103, 104])
        by = {i["number"]: i for i in items}

        aberto = by[101]
        self.assertEqual(
            (aberto["state"], aberto["draft"], aberto["merged"], aberto["merged_at"]),
            ("open", False, False, None),
        )
        self.assertEqual((aberto["repo"], aberto["author"]), ("acme/api", "octocat"))
        self.assertEqual(
            (aberto["review_decision"], aberto["additions"], aberto["deletions"], aberto["files"]),
            ("APPROVED", 12, 3, 4),
        )

        draft = by[102]
        self.assertTrue(draft["draft"])
        self.assertFalse(draft["merged"])
        self.assertEqual(draft["state"], "open")

        fechado = by[103]
        self.assertEqual((fechado["state"], fechado["merged"]), ("closed", False))
        self.assertEqual(fechado["author"], "hubot")

        mergeado = by[104]
        self.assertEqual(
            (mergeado["state"], mergeado["merged"], mergeado["merged_at"]),
            ("merged", True, "2026-11-30T12:00:00Z"),
        )
        self.assertEqual(mergeado["repo"], "acme/api")

    def test_query_is_scoped_to_my_non_archived_prs_and_asks_100(self):
        self.fake.calls.clear()
        self.assertEqual(self.call("GET", "/api/m/my-prs/prs?refresh=1")[0], 200)
        payloads = [p for p in self.graphql_payloads() if "search(" in p["query"]]
        self.assertEqual(len(payloads), 1)
        payload = payloads[0]
        q = payload["variables"]["q"]
        for needle in ("is:pr", "author:@me", "archived:false", "sort:updated-desc"):
            self.assertIn(needle, q)
        # o limite e embutido na query (nao no texto de busca)
        self.assertIn("first: 100", payload["query"])
        self.assertIn("type: ISSUE", payload["query"])

    def test_disabled_submodule_returns_409_and_never_calls_gh(self):
        st, _ = self.call("PUT", "/api/units/my-prs.list", {"on": False}, self.csrf())
        self.assertEqual(st, 200)
        self.fake.calls.clear()
        st, body = self.call("GET", "/api/m/my-prs/prs")
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "disabled")
        self.assertEqual(self.fake.calls, [])
        self.assertEqual(self.fake.writes, [])


if __name__ == "__main__":
    unittest.main()
