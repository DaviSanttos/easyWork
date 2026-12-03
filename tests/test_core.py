import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server"))

from easywork import registry  # noqa: E402
from easywork.app import Core, create_server  # noqa: E402
from easywork.ghclient import GitHub, GitHubError, _gh_runner  # noqa: E402

AUTH_OK = (
    b"github.com\n  \xe2\x9c\x93 Logged in to github.com account octocat (keyring)\n"
    b"  - Token scopes: 'gist', 'read:org', 'repo'\n"
)


class FakeGh:
    """Simula o `gh`: responde por argumentos e guarda o que foi pedido."""

    def __init__(self, scopes=("gist", "read:org", "repo"), logged_in=True):
        self.calls = []
        self.scopes = scopes
        self.logged_in = logged_in
        self.project_ok = True
        self.writes = []
        self.head = "abc123"

    def __call__(self, args, stdin):
        self.calls.append((list(args), stdin))
        if args[:2] == ["auth", "status"]:
            if not self.logged_in:
                return 1, b"", b"You are not logged into any GitHub hosts."
            line = "  - Token scopes: " + ", ".join(f"'{s}'" for s in self.scopes) + "\n"
            return 0, b"", AUTH_OK.replace(b"  - Token scopes: 'gist', 'read:org', 'repo'\n", line.encode())
        if args[:2] == ["api", "graphql"]:
            q = json.loads(stdin)["query"]
            return 0, json.dumps(self._graphql(q)).encode(), b""
        if args[:3] == ["api", "--method", "GET"]:
            return self._rest(args[-1], with_headers="-i" in args)
        if args[:2] == ["api", "--method"] and args[2] in ("POST", "DELETE"):
            self.writes.append((args[2], args[3], json.loads(stdin) if stdin else None))
            if "pending review" in getattr(self, "write_error", ""):
                return 1, b"", b"gh: Unprocessable Entity: User can only have one pending review per pull request (HTTP 422)"
            return 0, json.dumps({"id": 9, "state": "PENDING",
                                  "html_url": "https://github.com/acme/api/pull/241#pullrequestreview-9"}).encode(), b""
        return 1, b"", b"unexpected"

    def _graphql(self, q):
        if "organizations(" in q:
            return {"data": {"viewer": {"login": "octocat", "organizations": {"nodes": [
                {"login": "acme", "name": "Acme Inc"}, {"login": "globex", "name": None}, None]}}}}
        if "viewer" in q:
            return {"data": {"viewer": {"login": "octocat", "name": "Octo Cat"}}}
        if "projectV2(number" in q:
            if not self.project_ok:
                return {"data": {"organization": {"projectV2": None}}, "errors": [
                    {"type": "INSUFFICIENT_SCOPES",
                     "message": "Your token has not been granted the required scopes to execute this query. "
                                "The 'number' field requires one of the following scopes: ['read:project']."}]}
            return {"data": {"organization": {"projectV2": {
                "title": "Team Board", "url": "https://github.com/orgs/acme/projects/12",
                "views": {"nodes": [{"number": 1, "name": "Sprint", "layout": "TABLE_LAYOUT", "filter": "is:open",
                                     "fields": {"nodes": [
                                         {"databaseId": 1, "name": "Title", "dataType": "TITLE"},
                                         {"databaseId": 5, "name": "Status", "dataType": "SINGLE_SELECT"},
                                         {"databaseId": 6, "name": "Linked pull requests", "dataType": "LINKED_PULL_REQUESTS"},
                                         {}]}}]},
                "fields": {"nodes": [{"databaseId": 5, "name": "Status", "dataType": "SINGLE_SELECT"}, {}]}}}}}
        if "search(" in q:
            return {"data": {"search": {"nodes": [{
                "number": 241, "title": "Timeout", "url": "https://github.com/acme/api/pull/241", "isDraft": False,
                "createdAt": "2026-11-20T10:00:00Z", "updatedAt": "2026-11-29T10:00:00Z", "additions": 120, "deletions": 34,
                "changedFiles": 3, "reviewDecision": None, "author": {"login": "mt"},
                "repository": {"nameWithOwner": "acme/api"},
                "commits": {"nodes": [{"commit": {"statusCheckRollup": {"state": "SUCCESS"}}}]}}]}}}
        return {"errors": [{"message": "nope"}]}

    def _rest(self, endpoint, with_headers=False):
        if "/items" in endpoint:
            second = "after=CUR1" in endpoint
            body = json.dumps([{
                "id": 1, "content_type": "Issue",
                "content": {"number": 7, "title": "Bug <img src=x onerror=alert(1)>",
                            "html_url": "https://github.com/acme/api/issues/7",
                            "repository_url": "https://api.github.com/repos/acme/api",
                            "assignees": [{"login": "octocat"}], "labels": [{"name": "bug", "color": "d73a4a"}]},
                "fields": [
                    {"id": 5, "name": "Status", "value": {"name": {"raw": "Em andamento"}, "color": "BLUE"}},
                    {"id": 6, "name": "Linked pull requests", "value": [
                        {"html_url": "https://github.com/acme/api/pull/9"}]},
                    {"id": 7, "name": "Sub-issues progress", "value": {"total": 3, "completed": 1, "percent_completed": 33}},
                ],
            }])
            if second:
                body = "[]"
            head = "HTTP/2.0 200 OK\r\nContent-Type: application/json\r\n"
            if not second:
                head += 'Link: <https://api.github.com/organizations/1/projectsV2/12/views/1/items?after=CUR1>; rel="next"\r\n'
            out = (head + "\r\n" + body) if with_headers else body
            return 0, out.encode(), b""
        if endpoint == "/repos/acme/api/pulls/241":
            return 0, json.dumps({"state": "open", "title": "Timeout", "head": {"sha": self.head},
                                  "html_url": "https://github.com/acme/api/pull/241"}).encode(), b""
        if endpoint.startswith("/repos/acme/api/pulls/241/files"):
            return 0, json.dumps([{"filename": "src/a.ts",
                                   "patch": "@@ -1,3 +1,4 @@\n a\n+b\n c\n d"}]).encode(), b""
        if endpoint.startswith("/repos/acme/api/pulls/241/reviews"):
            return 0, json.dumps([{"id": 5, "state": "PENDING", "user": {"login": "octocat"}}]).encode(), b""
        return 1, b'{"message":"Not Found"}', b"gh: Not Found (HTTP 404)"


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.environ["EASYWORK_HOME"] = self.tmp.name + "/ew"

    def tearDown(self):
        os.environ.pop("EASYWORK_HOME", None)
        self.tmp.cleanup()


class RegistryTests(Base):
    def setUp(self):
        super().setUp()
        self.mods = registry.discover()

    def test_default_on_and_cascade(self):
        on = registry.enabled_units(self.mods)
        self.assertIn("github-projects.views", on)
        on = registry.disable(self.mods, "github-projects.views")
        self.assertNotIn("github-projects.views", on)
        on = registry.enable(self.mods, "github-projects.views")
        self.assertIn("github-projects.views", on)

    def test_unknown_unit(self):
        with self.assertRaises(registry.RegistryError):
            registry.enable(self.mods, "nao.existe")

    def test_config_validation(self):
        m = self.mods["github-projects"]
        self.assertEqual(registry.set_config(m, {"project": "12"})["project"], 12)
        with self.assertRaises(registry.RegistryError):
            registry.set_config(m, {"project": "abc"})
        with self.assertRaises(registry.RegistryError):
            registry.set_config(m, {"org": "x; DROP"})
        with self.assertRaises(registry.RegistryError):
            registry.set_config(m, {"naoexiste": "1"})

    def test_manifests_declare_gh_scopes_not_tokens(self):
        for m in self.mods.values():
            self.assertFalse(hasattr(m, "secrets") and m.secrets, m.id)
        self.assertIn("read:project", self.mods["github-projects"].github_scopes)


class GitHubClientTests(Base):
    def test_graphql_blocks_mutations_without_calling_gh(self):
        fake = FakeGh()
        gh = GitHub(runner=fake)
        for q in ("mutation { x }", "query { a } mutation { b }", "subscription { x }", "bogus"):
            with self.assertRaises(ValueError):
                gh.graphql(q)
        self.assertEqual(fake.calls, [])

    def test_rest_is_get_only(self):
        fake = FakeGh()
        GitHub(runner=fake).rest_get("/orgs/x/projectsV2/1/items", {"per_page": 5})
        args = fake.calls[-1][0]
        self.assertEqual(args[:3], ["api", "--method", "GET"])
        self.assertIn("per_page=5", args[3])

    def test_missing_scope_is_actionable(self):
        fake = FakeGh()
        fake.project_ok = False
        gh = GitHub(runner=fake)
        with self.assertRaises(GitHubError) as cm:
            gh.graphql("query { organization(login: \"x\") { projectV2(number: 1) { title } } }")
        self.assertEqual(cm.exception.code, "missing_scope")
        self.assertEqual(cm.exception.fix, "gh auth refresh -h github.com -s read:project")

    def test_not_logged_in(self):
        gh = GitHub(runner=FakeGh(logged_in=False))
        st = gh.status()
        self.assertFalse(st["ok"])
        self.assertEqual(st["reason"], "not_logged_in")
        self.assertEqual(st["fix"], "gh auth login")

    def test_status_reports_scopes(self):
        st = GitHub(runner=FakeGh()).status()
        self.assertTrue(st["ok"])
        self.assertEqual(st["viewer"]["login"], "octocat")
        self.assertIn("repo", st["scopes"])

    def test_gh_missing_when_not_installed(self):
        old = os.environ.get("PATH")
        os.environ["PATH"] = ""
        try:
            with self.assertRaises(GitHubError) as cm:
                _gh_runner(["api", "user"], None)
            self.assertEqual(cm.exception.code, "gh_missing")
        finally:
            os.environ["PATH"] = old

    def test_cache(self):
        fake = FakeGh()
        gh = GitHub(runner=fake)
        gh.rest_get("/orgs/x/items")
        gh.rest_get("/orgs/x/items")
        gh.rest_get("/orgs/x/items", refresh=True)
        self.assertEqual(len([c for c in fake.calls if c[0][:2] == ["api", "--method"]]), 2)


class ServerTests(Base):
    def setUp(self):
        super().setUp()
        self.fake = FakeGh()
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        # sem organizacao padrao no codigo: cada instalacao informa a sua
        for mod in ("github-projects", "pr-review"):
            st, _ = self.call("PUT", f"/api/modules/{mod}/config", {"org": "acme"}, self.csrf())
            assert st == 200, st

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        super().tearDown()

    def call(self, method, path, body=None, headers=None, host=None):
        h = {"Host": host or f"127.0.0.1:{self.port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def csrf(self):
        return {"X-EasyWork": "1"}

    def test_modules_and_nav(self):
        data = json.loads(self.call("GET", "/api/modules")[1])
        self.assertEqual({n["path"] for n in data["nav"]}, {"/board", "/reviews", "/my-prs", "/daily", "/do-apps"})
        self.assertTrue(data["github"]["ok"])

    def test_missing_scope_shows_per_module(self):
        self.fake.scopes = ("gist", "read:org", "repo")  # sem read:project
        data = json.loads(self.call("GET", "/api/modules")[1])
        board = next(m for m in data["modules"] if m["id"] == "github-projects")
        self.assertEqual(board["gh_missing"], ["read:project"])
        self.assertIn("read:project", board["gh_fix"])

    def test_toggle_hides_nav_and_blocks_route(self):
        self.call("PUT", "/api/units/pr-review.queue", {"on": False}, self.csrf())
        data = json.loads(self.call("GET", "/api/modules")[1])
        self.assertEqual({n["path"] for n in data["nav"]}, {"/board", "/my-prs", "/daily", "/do-apps"})
        self.assertEqual(self.call("GET", "/api/m/pr-review/queue")[0], 409)
        self.assertEqual(self.call("GET", "/modules/pr-review/ui/main.js")[0], 404)

    def test_rebinding_and_csrf(self):
        self.assertEqual(self.call("GET", "/api/modules", host="evil.com")[0], 403)
        self.assertEqual(self.call("PUT", "/api/units/x.y", {"on": True})[0], 403)
        self.assertEqual(
            self.call("PUT", "/api/units/x.y", {"on": True}, {"X-EasyWork": "1", "Origin": "http://evil.com"})[0], 403)

    def test_no_credential_routes(self):
        self.assertEqual(self.call("GET", "/api/credentials")[0], 404)
        self.assertEqual(self.call("PUT", "/api/credentials/GITHUB_TOKEN", {"value": "x" * 12}, self.csrf())[0], 404)

    def test_token_never_stored_or_returned(self):
        # o EasyWork nao grava nada de credencial: nenhum arquivo em EASYWORK_HOME com token
        self.call("GET", "/api/github/status?refresh=1")
        home = Path(os.environ["EASYWORK_HOME"])
        if home.exists():
            for f in home.rglob("*"):
                if f.is_file():
                    self.assertNotIn("gho_", f.read_text(errors="ignore"))

    def test_board_and_reviews_flow(self):
        st, body = self.call("GET", "/api/m/github-projects/project")
        self.assertEqual(st, 412)  # falta escolher o project
        self.call("PUT", "/api/modules/github-projects/config", {"project": 12}, self.csrf())
        proj = json.loads(self.call("GET", "/api/m/github-projects/project")[1])
        self.assertEqual(proj["title"], "Team Board")
        self.assertEqual([c["name"] for c in proj["views"][0]["columns"]], ["Title", "Status", "Linked pull requests"])
        page = json.loads(self.call("GET", "/api/m/github-projects/items?view=1")[1])
        item = page["items"][0]
        self.assertEqual((item["status"], item["repo"], item["assignees"]), ("Em andamento", "acme/api", ["octocat"]))
        self.assertEqual(item["status_color"], "BLUE")
        self.assertEqual(item["labels"], ["bug"])
        self.assertEqual(item["label_colors"], {"bug": "d73a4a"})
        self.assertEqual(item["prs"], [{"url": "https://github.com/acme/api/pull/9", "repo": "acme/api", "number": 9}])
        self.assertEqual(item["progress"]["completed"], 1)
        self.assertEqual(page["next"], "CUR1")
        nxt = json.loads(self.call("GET", "/api/m/github-projects/items?view=1&after=CUR1")[1])
        self.assertEqual((nxt["items"], nxt["next"]), ([], None))
        self.assertEqual(self.call("GET", "/api/m/github-projects/items?view=1&after=a%20b;rm")[0], 400)
        # pede so os campos que a view mostra (Status/PRs), nunca os embutidos
        asked = [c[0][-1] for c in self.fake.calls if "-i" in c[0]][0]
        self.assertIn("fields=5%2C6", asked)
        q = json.loads(self.call("GET", "/api/m/pr-review/queue")[1])
        self.assertEqual(q["requested"][0]["ci"], "SUCCESS")

    def test_review_queue_date_window(self):
        def searched():
            out = []
            for args, stdin in self.fake.calls:
                if args[:2] == ["api", "graphql"]:
                    v = json.loads(stdin).get("variables", {}).get("q", "")
                    if "is:pr" in v:
                        out.append(v)
            return out

        def get(path):
            self.fake.calls.clear()
            st, body = self.call("GET", path)
            return st, json.loads(body), searched()

        st, data, qs = get("/api/m/pr-review/queue?refresh=1")
        self.assertEqual((st, data["days"]), (200, 30))  # padrao: 30 dias
        since = (date.today() - timedelta(days=30)).isoformat()
        self.assertTrue(qs and len(qs) >= 2, qs)
        req_q = [q for q in qs if "review-requested:@me" in q and "reviewed-by" not in q]
        rev_q = [q for q in qs if "reviewed-by:@me" in q]
        self.assertTrue(req_q and all("updated:" not in q for q in req_q), req_q)
        self.assertTrue(rev_q and all(f"updated:>={since}" in q for q in rev_q), rev_q)
        # a janela e configuravel; 0 = sem limite
        self.call("PUT", "/api/modules/pr-review/config", {"days": 0}, self.csrf())
        st, data, qs = get("/api/m/pr-review/queue?refresh=1")
        self.assertEqual(data["days"], 0)
        self.assertTrue(qs and all("updated:" not in q for q in qs), qs)
        self.call("PUT", "/api/modules/pr-review/config", {"days": 7}, self.csrf())
        self.assertEqual(get("/api/m/pr-review/queue?refresh=1")[1]["days"], 7)
        self.assertEqual(get("/api/m/pr-review/queue?days=90&refresh=1")[1]["days"], 90)  # ?days= vence a config
        self.assertEqual(get("/api/m/pr-review/queue?days=abc")[0], 400)

    def test_list_running_review_runs(self):
        self.assertEqual(self.call("GET", "/api/m/pr-review/runs?status=running")[0], 200)
        body = json.loads(self.call("GET", "/api/m/pr-review/runs?status=running")[1])
        self.assertIsInstance(body["runs"], list)

    def test_review_queue_author_filter(self):
        self.call("PUT", "/api/modules/pr-review/config", {"author": ""}, self.csrf())
        st, all_q = self.call("GET", "/api/m/pr-review/queue?refresh=1")
        self.assertEqual(st, 200)
        body = json.loads(all_q)
        self.assertIn("mt", body["authors"])
        self.call("PUT", "/api/modules/pr-review/config", {"author": "mt"}, self.csrf())
        st2, filtered = self.call("GET", "/api/m/pr-review/queue?refresh=1")
        body2 = json.loads(filtered)
        self.assertTrue(all(r["author"] == "mt" for r in body2["requested"]))
        self.assertEqual(self.call("GET", "/api/m/pr-review/queue?author=bad!user")[0], 400)
        self.call("PUT", "/api/modules/pr-review/config", {"author": ""}, self.csrf())

    def test_org_is_chosen_from_the_users_orgs_and_switching_clears_project(self):
        orgs = json.loads(self.call("GET", "/api/m/github-projects/orgs")[1])["orgs"]
        self.assertEqual([o["login"] for o in orgs], ["acme", "globex"])
        self.call("PUT", "/api/modules/github-projects/config", {"project": 12}, self.csrf())
        self.call("PUT", "/api/modules/github-projects/config", {"org": "globex", "project": ""}, self.csrf())
        cfg = json.loads(self.call("GET", "/api/modules/github-projects/config")[1])
        self.assertEqual(cfg["values"]["org"] if "values" in cfg else cfg["org"], "globex")
        self.assertEqual(self.call("GET", "/api/m/github-projects/project")[0], 412)  # precisa escolher o Project de novo

    def test_no_org_baked_into_manifests(self):
        for m in registry.discover().values():
            for c in m.config:
                if c["key"] == "org":
                    self.assertEqual(c.get("default"), "", m.id)

    def test_scope_error_reaches_browser_with_fix(self):
        self.fake.project_ok = False
        self.call("PUT", "/api/modules/github-projects/config", {"project": 12}, self.csrf())
        st, body = self.call("GET", "/api/m/github-projects/project")
        err = json.loads(body)["error"]
        self.assertEqual(st, 403)
        self.assertEqual(err["code"], "missing_scope")
        self.assertIn("gh auth refresh", err["fix"])

    def test_static_traversal_blocked(self):
        for p in ("/web/../server/easywork/app.py", "/modules/github-projects/ui/../manifest.json"):
            self.assertEqual(self.call("GET", p)[0], 404, p)
        self.assertEqual(self.call("GET", "/web/theme.css")[0], 200)
        self.assertEqual(self.call("GET", "/conexoes")[0], 200)  # SPA fallback


class ReviewFlowTests(ServerTests):
    def setUp(self):
        self.args_file = tempfile.NamedTemporaryFile(delete=False).name
        self.skills = tempfile.mkdtemp()
        (Path(self.skills) / "pr-review").mkdir()
        (Path(self.skills) / "pr-review" / "SKILL.md").write_text("# skill")
        os.environ["EW_FAKE_ARGS"] = self.args_file
        os.environ["EW_FAKE_MODE"] = "ok"
        os.environ["EASYWORK_CLAUDE"] = str(Path(__file__).parent / "fake_claude.py")
        os.environ["EASYWORK_SKILLS"] = self.skills
        super().setUp()

    def tearDown(self):
        super().tearDown()
        for k in ("EW_FAKE_ARGS", "EW_FAKE_MODE", "EASYWORK_CLAUDE", "EASYWORK_SKILLS"):
            os.environ.pop(k, None)

    def run_review(self):
        st, body = self.call("POST", "/api/m/pr-review/review", {"repo": "acme/api", "number": 241}, self.csrf())
        self.assertEqual(st, 200, body)
        run = json.loads(body)
        for _ in range(100):
            st, body = self.call("GET", f"/api/m/pr-review/run?id={run['id']}")
            data = json.loads(body)
            if data["status"] != "running":
                return data
            time.sleep(0.1)
        self.fail("revisao nao terminou")

    def test_review_runs_read_only_and_parses_rcs(self):
        data = self.run_review()
        self.assertEqual(data["status"], "done")
        self.assertEqual(data["cost"], 0.42)
        self.assertIn("Pedir mudancas", data["report"])
        self.assertNotIn("easywork-rcs", data["report"])
        self.assertEqual([r["line"] for r in data["rcs"]], [2, 99])  # caminho com .. descartado
        args = json.load(open(self.args_file))
        self.assertIn("dontAsk", args)
        allowed = args[args.index("--allowedTools") + 1: args.index("--disallowedTools")]
        denied = args[args.index("--disallowedTools") + 1:]
        self.assertTrue(all("gh api" not in a and "Edit" != a for a in allowed))
        self.assertIn("Bash(gh api:*)", denied)
        prompt = args[args.index("-p") + 1]
        self.assertIn("https://github.com/acme/api/pull/241", prompt)
        self.assertIn("NAO crie review pendente", prompt)
        self.assertEqual(self.fake.writes, [])  # revisar nunca escreve no GitHub

    def test_failed_run_reports_error(self):
        os.environ["EW_FAKE_MODE"] = "fail"
        data = self.run_review()
        self.assertEqual(data["status"], "failed")
        self.assertIn("Falhou feio", data["error"])

    def test_validation(self):
        bad = [{"repo": "x/y", "number": 1}, {"repo": "acme/api", "number": "1"},
               {"repo": "acme/../x", "number": 1}, {"repo": "outra-org/api", "number": 1}]
        for b in bad:
            self.assertEqual(self.call("POST", "/api/m/pr-review/review", b, self.csrf())[0], 400, b)
        self.assertEqual(self.call("POST", "/api/m/pr-review/review", {"repo": "acme/api", "number": 241})[0], 403)

    def test_second_run_while_running_is_refused_and_cancel(self):
        os.environ["EW_FAKE_MODE"] = "slow"
        st, body = self.call("POST", "/api/m/pr-review/review", {"repo": "acme/api", "number": 241}, self.csrf())
        run = json.loads(body)
        st2, _ = self.call("POST", "/api/m/pr-review/review", {"repo": "acme/api", "number": 241}, self.csrf())
        self.assertEqual(st2, 409)
        self.call("POST", "/api/m/pr-review/run/cancel", {"id": run["id"]}, self.csrf())
        for _ in range(100):
            d = json.loads(self.call("GET", f"/api/m/pr-review/run?id={run['id']}")[1])
            if d["status"] != "running":
                break
            time.sleep(0.1)
        self.assertEqual(d["status"], "cancelled")

    def test_pending_is_off_by_default_and_never_publishes(self):
        data = self.run_review()
        picked = {"id": data["id"], "comments": [{"index": 0, "body": "Editado por mim"}, {"index": 1, "body": "Linha fora"}]}
        self.assertEqual(self.call("POST", "/api/m/pr-review/pending", picked, self.csrf())[0], 409)  # submodulo desligado
        self.call("PUT", "/api/units/pr-review.pending", {"on": True}, self.csrf())
        st, body = self.call("POST", "/api/m/pr-review/pending", picked, self.csrf())
        self.assertEqual(st, 200, body)
        out = json.loads(body)
        self.assertEqual((out["inline"], out["in_body"]), (1, 1))
        method, path, payload = self.fake.writes[0]
        self.assertEqual((method, path), ("POST", "/repos/acme/api/pulls/241/reviews"))
        self.assertNotIn("event", payload)
        self.assertEqual(payload["commit_id"], "abc123")
        self.assertEqual(payload["comments"], [{"path": "src/a.ts", "side": "RIGHT", "line": 2, "body": "Editado por mim"}])
        self.assertIn("Sem ancora de diff", payload["body"])
        self.assertEqual(len(self.fake.writes), 1)  # nao apagou nada sem pedir

    def test_pending_refuses_stale_head_and_bad_index(self):
        data = self.run_review()
        self.call("PUT", "/api/units/pr-review.pending", {"on": True}, self.csrf())
        self.fake.head = "novo-commit"
        ok = {"id": data["id"], "comments": [{"index": 0, "body": "x"}]}
        st, body = self.call("POST", "/api/m/pr-review/pending", ok, self.csrf())
        self.assertEqual((st, json.loads(body)["error"]["code"]), (409, "stale"))
        bad = {"id": data["id"], "comments": [{"index": 7, "body": "x"}]}
        self.assertEqual(self.call("POST", "/api/m/pr-review/pending", bad, self.csrf())[0], 400)
        self.assertEqual(self.fake.writes, [])

    def test_replace_only_deletes_own_pending_when_asked(self):
        data = self.run_review()
        self.call("PUT", "/api/units/pr-review.pending", {"on": True}, self.csrf())
        body = {"id": data["id"], "comments": [{"index": 0, "body": "x"}], "replace": True}
        self.assertEqual(self.call("POST", "/api/m/pr-review/pending", body, self.csrf())[0], 200)
        self.assertEqual([w[0] for w in self.fake.writes], ["DELETE", "POST"])
        self.assertEqual(self.fake.writes[0][1], "/repos/acme/api/pulls/241/reviews/5")

    def test_existing_pending_gives_actionable_error(self):
        data = self.run_review()
        self.call("PUT", "/api/units/pr-review.pending", {"on": True}, self.csrf())
        self.fake.write_error = "pending review"
        st, body = self.call("POST", "/api/m/pr-review/pending",
                             {"id": data["id"], "comments": [{"index": 0, "body": "x"}]}, self.csrf())
        self.assertEqual((st, json.loads(body)["error"]["code"]), (409, "pending_exists"))


class GhWriteTests(unittest.TestCase):
    def test_only_review_endpoints_are_writable(self):
        from easywork.ghwrite import ReviewDrafts
        d = ReviewDrafts(GitHub(runner=FakeGh()))
        for method, path in (("POST", "/repos/a/b/pulls/1/merge"), ("PUT", "/repos/a/b/pulls/1/reviews"),
                             ("POST", "/repos/a/b/issues/1/comments"), ("DELETE", "/repos/a/b"),
                             ("POST", "/repos/a/b/pulls/1/reviews/3/events")):
            with self.assertRaises(ValueError):
                d._write(method, path, {})

    def test_valid_lines_from_patch(self):
        from easywork.ghwrite import valid_lines
        v = valid_lines([{"filename": "f", "patch": "@@ -10,3 +20,4 @@\n a\n-b\n+c\n+d\n e"}])["f"]
        self.assertEqual(v["RIGHT"], {20, 21, 22, 23})
        self.assertEqual(v["LEFT"], {10, 11, 12})


if __name__ == "__main__":
    unittest.main()
