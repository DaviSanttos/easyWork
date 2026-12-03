"""Testes do painel de issue (issue-viewer.viewer). Sem rede e sem gh real."""

import json
import sys
import threading
import unittest
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

try:  # discover -s tests importa os modulos como top-level
    from test_core import Base, Core, FakeGh, GitHub, create_server
except ImportError:  # permite rodar de fora da pasta tests
    from tests.test_core import Base, Core, FakeGh, GitHub, create_server

AVATAR = "https://avatars.githubusercontent.com/u/1?v=4"


def at(minute):
    return f"2026-11-20T10:{minute:02d}:00Z"


def issue_payload():
    return {
        "number": 7,
        "title": "Bug no login",
        "url": "https://github.com/acme/api/issues/7",
        "state": "OPEN",
        "stateReason": None,
        "createdAt": at(0),
        "updatedAt": at(30),
        "closedAt": None,
        "author": {"login": "octocat", "avatarUrl": AVATAR},
        "body": "Descricao com **forte** e ![print](https://user-images.githubusercontent.com/1/a.png) e <img alt=\"Image\" src=\"https://github.com/user-attachments/assets/11111111-1111-1111-1111-111111111111\" />",
        "bodyHTML": "<p><img src=\"https://private-user-images.githubusercontent.com/134/699-11111111-1111-1111-1111-111111111111.png?jwt=a&amp;b=c\" /></p>",
        "milestone": {"title": "v1"},
        "labels": {"nodes": [{"name": "bug", "color": "d73a4a"}]},
        "assignees": {"nodes": [{"login": "octocat", "avatarUrl": AVATAR}]},
        "closedByPullRequestsReferences": {
            "nodes": [{
                "number": 9, "title": "Corrige login",
                "url": "https://github.com/acme/api/pull/9", "state": "MERGED",
                "headRefName": "fix/login", "baseRefName": "main",
                "author": {"login": "hubot", "avatarUrl": AVATAR},
                "reviewRequests": {"nodes": [
                    {"requestedReviewer": {"login": "rev1", "avatarUrl": AVATAR}},
                    {"requestedReviewer": {"name": "time-sem-login"}},
                ]},
                "reviews": {"nodes": [{"author": {"login": "rev2", "avatarUrl": AVATAR}}]},
            }]
        },
        "timelineItems": {
            "pageInfo": {"hasNextPage": True},
            "nodes": [
                {"__typename": "LabeledEvent", "createdAt": at(1),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "label": {"name": "bug", "color": "d73a4a"}},
                {"__typename": "UnlabeledEvent", "createdAt": at(2),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "label": {"name": "wip", "color": "ededed"}},
                {"__typename": "AssignedEvent", "createdAt": at(3),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "assignee": {"login": "octocat", "avatarUrl": AVATAR}},
                {"__typename": "UnassignedEvent", "createdAt": at(4),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "assignee": {"login": "hubot", "avatarUrl": AVATAR}},
                {"__typename": "MilestonedEvent", "createdAt": at(5),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "milestoneTitle": "v1"},
                {"__typename": "DemilestonedEvent", "createdAt": at(6),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "milestoneTitle": "v0"},
                {"__typename": "RenamedTitleEvent", "createdAt": at(7),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "previousTitle": "Login quebrado", "currentTitle": "Bug no login"},
                {"__typename": "ClosedEvent", "createdAt": at(8),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "stateReason": "COMPLETED"},
                {"__typename": "ReopenedEvent", "createdAt": at(9),
                 "actor": {"login": "hubot", "avatarUrl": AVATAR}},
                # mesmo PR do closedBy: deve ser deduplicado
                {"__typename": "CrossReferencedEvent", "createdAt": at(10),
                 "actor": {"login": "hubot", "avatarUrl": AVATAR},
                 "source": {"__typename": "PullRequest", "number": 9, "title": "Corrige login",
                            "url": "https://github.com/acme/api/pull/9", "state": "MERGED",
                            "headRefName": "fix/login", "baseRefName": "main",
                            "author": {"login": "hubot", "avatarUrl": AVATAR}}},
                {"__typename": "CrossReferencedEvent", "createdAt": at(11),
                 "actor": {"login": "hubot", "avatarUrl": AVATAR},
                 "source": {"__typename": "PullRequest", "number": 10, "title": "Ajusta sessao",
                            "url": "https://github.com/acme/api/pull/10", "state": "OPEN",
                            "headRefName": "feat/login", "baseRefName": "main",
                            "author": {"login": "hubot", "avatarUrl": AVATAR},
                            "reviews": {"nodes": [{"author": {"login": "rev3", "avatarUrl": AVATAR}}]}}},
                {"__typename": "ReferencedEvent", "createdAt": at(12),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR},
                 "commit": {"oid": "abcdef123456"}},
                {"__typename": "ConnectedEvent", "createdAt": at(13),
                 "actor": {"login": "hubot", "avatarUrl": AVATAR},
                 "subject": {"__typename": "PullRequest", "number": 11, "title": "Hotfix",
                             "url": "https://github.com/acme/api/pull/11", "state": "OPEN",
                             "headRefName": "hotfix/connected", "baseRefName": "main",
                             "author": {"login": "hubot", "avatarUrl": AVATAR}}},
                {"__typename": "DisconnectedEvent", "createdAt": at(14),
                 "actor": {"login": "hubot", "avatarUrl": AVATAR},
                 "subject": {"__typename": "PullRequest", "number": 12, "title": "Antigo",
                             "url": "https://github.com/acme/api/pull/12", "state": "CLOSED",
                             "headRefName": "old/branch", "baseRefName": "main",
                             "author": {"login": "hubot", "avatarUrl": AVATAR}}},
                {"__typename": "LockedEvent", "createdAt": at(15),
                 "actor": {"login": "octocat", "avatarUrl": AVATAR}},  # desconhecido: ignorado
            ],
        },
        "comments": {
            "pageInfo": {"hasNextPage": True},
            "nodes": [
                {"id": "c2", "author": {"login": "hubot", "avatarUrl": AVATAR},
                 "body": "Segundo comentario <img src=\"https://github.com/user-attachments/assets/22222222-2222-2222-2222-222222222222\" />",
                 "bodyHTML": "<img src=\"https://private-user-images.githubusercontent.com/134/700-22222222-2222-2222-2222-222222222222.png?jwt=x&amp;y=z\" />",
                 "createdAt": at(21),
                 "url": "https://github.com/acme/api/issues/7#issuecomment-2",
                 "authorAssociation": "MEMBER"},
                {"id": "c1", "author": {"login": "octocat", "avatarUrl": AVATAR},
                 "body": "Primeiro comentario", "createdAt": at(20),
                 "url": "https://github.com/acme/api/issues/7#issuecomment-1",
                 "authorAssociation": "OWNER"},
            ],
        },
    }


class IssueFakeGh(FakeGh):
    """FakeGh + resposta da query de issue; qualquer escrita continua sendo registrada."""

    def __init__(self):
        super().__init__()
        self.issue = issue_payload()

    def _graphql(self, q):
        if "issue(number" in q:
            return {"data": {"repository": {"issue": self.issue}}}
        return super()._graphql(q)


class IssueServerTests(unittest.TestCase):
    def setUp(self):
        Base.setUp(self)
        self.fake = IssueFakeGh()
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        for mod in ("github-projects", "pr-review", "issue-viewer"):
            st, _ = self.call("PUT", f"/api/modules/{mod}/config", {"org": "acme"}, self.csrf())
            assert st == 200, st

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        Base.tearDown(self)

    def call(self, method, path, body=None, headers=None):
        import urllib.error

        hdrs = {"Host": f"127.0.0.1:{self.port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method, headers=hdrs)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def csrf(self):
        return {"X-EasyWork": "1"}

    def get_issue(self, repo="acme/api", number=7):
        st, body = self.call("GET", f"/api/m/issue-viewer/issue?repo={repo}&number={number}")
        return st, json.loads(body)

    def test_normalizes_issue_labels_assignees_prs_branches_and_timeline(self):
        st, data = self.get_issue()
        self.assertEqual(st, 200)

        issue = data["issue"]
        self.assertEqual((issue["number"], issue["title"], issue["state"]), (7, "Bug no login", "open"))
        self.assertEqual(issue["author"], {"login": "octocat", "avatar_url": AVATAR})
        self.assertEqual(issue["milestone"], "v1")
        self.assertIn("![print]", issue["body"])
        self.assertIn("https://private-user-images.githubusercontent.com/134/699-11111111-1111-1111-1111-111111111111.png?jwt=a&b=c", issue["body"])
        self.assertNotIn("&amp;", issue["body"])
        self.assertIn("private-user-images", data["comments"][1]["body"])
        self.assertEqual(data["labels"], [{"name": "bug", "color": "d73a4a"}])
        self.assertEqual([a["login"] for a in data["assignees"]], ["octocat"])
        self.assertEqual([r["login"] for r in data["reviewers"]], ["rev1", "rev2", "rev3"])

        # PR 9 veio do closedBy e do cross-reference: aparece uma vez so
        self.assertEqual([p["number"] for p in data["pull_requests"]], [9, 10])
        self.assertEqual(data["pull_requests"][0]["head_ref"], "fix/login")
        self.assertEqual(data["pull_requests"][0]["base_ref"], "main")
        self.assertEqual(data["pull_requests"][0]["author"], "hubot")
        self.assertEqual([p["state"] for p in data["pull_requests"]], ["merged", "open"])
        self.assertEqual(data["branches"], ["feat/login", "fix/login", "hotfix/connected", "old/branch"])

        types = [e["type"] for e in data["timeline"]]
        self.assertNotIn("", types)  # LockedEvent desconhecido nao virou evento
        self.assertEqual(types[0], "labeled")
        self.assertEqual(types[-1], "disconnected")
        self.assertEqual(types.count("cross_referenced"), 2)
        self.assertTrue(any("adicionou a label bug" in e["summary"] for e in data["timeline"]))
        self.assertTrue(any(e["type"] == "closed" and "concluida" in e["summary"] for e in data["timeline"]))
        renamed = next(e for e in data["timeline"] if e["type"] == "renamed")
        self.assertEqual((renamed["from"], renamed["to"]), ("Login quebrado", "Bug no login"))
        cross = next(e for e in data["timeline"] if e["type"] == "cross_referenced")
        self.assertEqual(cross["url"], "https://github.com/acme/api/pull/9")

        self.assertEqual([c["id"] for c in data["comments"]], ["c1", "c2"])  # ordenados por data
        self.assertEqual(data["comments"][1]["author_association"], "MEMBER")
        self.assertTrue(data["has_more"])

    def test_rejects_invalid_repo_and_number(self):
        bad = [
            "/api/m/issue-viewer/issue?repo=x&number=1",
            "/api/m/issue-viewer/issue?repo=acme/../x&number=1",
            "/api/m/issue-viewer/issue?repo=acme/api&number=0",
            "/api/m/issue-viewer/issue?repo=acme/api&number=10000000",
            "/api/m/issue-viewer/issue?repo=acme/api&number=abc",
            "/api/m/issue-viewer/issue?repo=acme/api",
        ]
        for path in bad:
            self.assertEqual(self.call("GET", path)[0], 400, path)

    def test_rejects_owner_outside_configured_org(self):
        self.assertEqual(self.get_issue(repo="outra/api")[0], 400)

    def test_returns_404_when_issue_does_not_exist(self):
        self.fake.issue = None
        self.assertEqual(self.get_issue()[0], 404)

    def test_route_is_409_when_views_submodule_is_off(self):
        self.call("PUT", "/api/units/issue-viewer.viewer", {"on": False}, self.csrf())
        self.assertEqual(self.get_issue()[0], 409)

    def test_issue_route_never_writes(self):
        self.get_issue()
        self.assertEqual(self.fake.writes, [])
        for args, stdin in self.fake.calls:
            self.assertNotIn("POST", args)
            self.assertNotIn("DELETE", args)
            if args[:2] == ["api", "graphql"]:
                self.assertNotIn("mutation", json.loads(stdin)["query"].lower())

    def test_static_assets_are_served_with_module_on(self):
        for path, needle in (
            ("/modules/issue-viewer/ui/viewer.js", "installIssueViewer"),
            ("/modules/issue-viewer/ui/viewer.css", ".iv-drawer"),
        ):
            st, body = self.call("GET", path)
            self.assertEqual(st, 200, path)
            self.assertIn(needle, body)

    def test_csp_allows_githubusercontent_images(self):
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}/web/theme.css",
            headers={"Host": f"127.0.0.1:{self.port}"},
        )
        with urllib.request.urlopen(req) as res:
            csp = res.headers.get("Content-Security-Policy", "")
        self.assertIn("https://*.githubusercontent.com", csp)
        self.assertIn("https://github.com", csp)
        self.assertNotIn("'unsafe-inline'", csp)


if __name__ == "__main__":
    unittest.main()
