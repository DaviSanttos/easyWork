"""Testes do modulo daily: autocomplete de issues via GraphQL e REST.

Sem rede e sem `gh` real: o servidor roda com um FakeGh local.
Inclui tambem os testes da persistencia da daily por dia no servidor.
"""

import json
import os
import stat
import sys
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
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


class DailyPersistenceTests(Base):
    """Persistencia em ~/.easywork/daily/<date>.json e historico de dias."""

    def setUp(self):
        super().setUp()
        self.servers = []
        self.core, self.srv, self.port = self.new_server()

    def tearDown(self):
        for srv in self.servers:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        super().tearDown()

    def new_server(self):
        core = Core(github=GitHub(runner=FakeGh()))
        srv = create_server(core, 0)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.servers.append(srv)
        return core, srv, port

    def call(self, method, path, body=None, headers=None, port=None):
        port = port or self.port
        hdrs = {"Host": f"127.0.0.1:{port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}{path}",
            data=data,
            method=method,
            headers=hdrs,
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.read().decode()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read().decode()

    @staticmethod
    def csrf():
        return {"X-EasyWork": "1"}

    def put_day(self, day, sections, headers=None):
        return self.call(
            "PUT",
            "/api/m/daily/day",
            {"date": day, "sections": sections},
            headers if headers is not None else self.csrf(),
        )

    def get_day(self, day, port=None):
        return self.call(
            "GET",
            f"/api/m/daily/day?date={urllib.parse.quote(day)}",
            port=port,
        )

    def get_days(self, port=None):
        return self.call("GET", "/api/m/daily/days", port=port)

    @staticmethod
    def sections(yesterday=None, today=None, blockers=None):
        return {
            "yesterday": yesterday if yesterday is not None else [],
            "today": today if today is not None else [],
            "blockers": blockers if blockers is not None else [],
        }

    def test_put_and_get_day_with_updated_at(self):
        st, body = self.get_day("2026-12-04")
        self.assertEqual(st, 200, body)
        missing = json.loads(body)
        self.assertEqual(missing["date"], "2026-12-04")
        self.assertFalse(missing["exists"])
        self.assertIsNone(missing["updated_at"])
        self.assertEqual(
            missing["sections"],
            {"yesterday": [], "today": [], "blockers": []},
        )

        sections = self.sections(
            yesterday=["Revisar PR"],
            today=["Corrigir bug", ""],
            blockers=["Aguardando deploy"],
        )
        st, body = self.put_day("2026-12-04", sections)
        self.assertEqual(st, 200, body)
        saved = json.loads(body)
        self.assertTrue(saved["exists"])
        self.assertEqual(saved["date"], "2026-12-04")
        self.assertEqual(saved["sections"], sections)
        self.assertTrue(saved["updated_at"])
        datetime.fromisoformat(saved["updated_at"])

        st, body = self.get_day("2026-12-04")
        self.assertEqual(st, 200, body)
        fetched = json.loads(body)
        self.assertEqual(fetched, saved)

    def test_day_survives_new_core_and_server(self):
        sections = self.sections(today=["Fica no disco"], blockers=[])
        self.assertEqual(self.put_day("2026-12-03", sections)[0], 200)

        _core, _srv, port = self.new_server()
        st, body = self.get_day("2026-12-03", port=port)
        self.assertEqual(st, 200, body)
        data = json.loads(body)
        self.assertTrue(data["exists"])
        self.assertEqual(data["sections"]["today"], ["Fica no disco"])

    def test_date_and_section_validation(self):
        bad_dates = ["2026-13-01", "2026-02-30", "04/12/2026", "2026-1-1", "", 20261204]
        for day in bad_dates:
            with self.subTest(date=day):
                st, body = self.put_day(day, self.sections())
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")
                st, body = self.call(
                    "GET",
                    f"/api/m/daily/day?date={urllib.parse.quote(str(day))}",
                )
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")

        bad_sections = [
            None,
            [],
            {"today": "nao e lista"},
            {"today": [1, 2]},
            {"today": ["x" * 2001]},
            {"today": ["ok"] * 101},
            {"desconhecida": []},
        ]
        for sections in bad_sections:
            with self.subTest(sections=sections):
                st, body = self.put_day("2026-12-05", sections)
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")

        # Limites exatos continuam validos (o corpo HTTP tem limite proprio de 64 KB).
        st, body = self.put_day("2026-12-05", self.sections(today=["ok"] * 100))
        self.assertEqual(st, 200, body)
        self.assertEqual(len(json.loads(body)["sections"]["today"]), 100)

        st, body = self.put_day("2026-12-05", self.sections(today=["x" * 2000]))
        self.assertEqual(st, 200, body)
        self.assertEqual(json.loads(body)["sections"]["today"], ["x" * 2000])

    def test_days_history_is_sorted_and_has_preview(self):
        self.assertEqual(self.put_day("2026-01-01", self.sections(
            today=["", "   ", "Primeiro item"], blockers=["nada"]))[0], 200)
        self.assertEqual(self.put_day("2026-01-03", self.sections(
            today=["x" * 200]))[0], 200)
        self.assertEqual(self.put_day("2026-01-02", self.sections(today=[]))[0], 200)

        st, body = self.get_days()
        self.assertEqual(st, 200, body)
        days = json.loads(body)["days"]
        self.assertEqual([d["date"] for d in days], ["2026-01-03", "2026-01-02", "2026-01-01"])
        self.assertEqual(days[0]["preview"], "x" * 120)
        self.assertEqual(days[1]["preview"], "")
        self.assertEqual(days[2]["preview"], "Primeiro item")
        for item in days:
            self.assertTrue(item["updated_at"])
            datetime.fromisoformat(item["updated_at"])

    def test_put_requires_csrf_header(self):
        st, body = self.put_day(
            "2026-12-04",
            self.sections(today=["sem csrf"]),
            headers={},
        )
        self.assertEqual(st, 403, body)
        self.assertEqual(json.loads(body)["error"]["code"], "csrf")

    def test_files_are_private_and_written_atomically(self):
        self.assertEqual(self.put_day("2026-12-06", self.sections(today=["segredo"]))[0], 200)

        home = Path(os.environ["EASYWORK_HOME"])
        directory = home / "daily"
        path = directory / "2026-12-06.json"
        self.assertTrue(path.is_file())
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(list(directory.glob(".*.tmp")), [])

        stored = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(stored["date"], "2026-12-06")
        self.assertEqual(stored["sections"]["today"], ["segredo"])


if __name__ == "__main__":
    unittest.main()
