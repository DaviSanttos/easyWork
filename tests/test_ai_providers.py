"""Testes de provedores de IA e da integracao com o pr-review (sem internet)."""

import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace

TESTS_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(TESTS_DIR.parent / "server"))
sys.path.insert(0, str(TESTS_DIR))

from easywork import registry  # noqa: E402
from easywork.app import Core, create_server  # noqa: E402
from easywork.ghclient import GitHub  # noqa: E402
from test_core import Base, FakeGh  # noqa: E402

SECRET = "fake-key-for-tests-123456"


class FakeOpenAI(BaseHTTPRequestHandler):
    """Servidor local compativel com OpenAI: registra a requisicao e responde JSON."""

    def log_message(self, fmt, *args):  # silencia o log do http.server
        pass

    def do_POST(self):
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n)
        self.server.calls.append({
            "path": self.path,
            "authorization": self.headers.get("Authorization"),
            "content_type": self.headers.get("Content-Type"),
            "body": json.loads(body or b"{}"),
        })
        if self.server.status != 200:
            payload = {"error": {"message": "invalid api key"}}
            return self._json(self.server.status, payload)
        self._json(200, {
            "choices": [{"message": {"role": "assistant", "content": self.server.content}}],
            "usage": {"prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15},
        })

    def _json(self, status, data):
        raw = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


def openai_server(content="ok"):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), FakeOpenAI)
    srv.content = content
    srv.status = 200
    srv.calls = []
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class ProviderUnitTests(Base):
    def setUp(self):
        super().setUp()
        os.environ.pop("EASYWORK_AI_KEY", None)
        self.core = Core(github=GitHub(runner=FakeGh()))
        self.module = self.core.modules["ai-providers"]
        self.ai = self.core.services["ai"]

    def test_configured_and_env_precedence(self):
        self.assertFalse(self.ai.configured())
        registry.set_config(self.module, {"provider": "deepseek", "model": "deepseek-chat"})
        self.assertFalse(self.ai.configured())  # falta chave
        os.environ["EASYWORK_AI_KEY"] = "env-key-123456"
        self.assertTrue(self.ai.configured())
        self.assertTrue(self.ai.key_from_env())
        self.assertEqual(self.ai.key(), "env-key-123456")
        self.assertEqual(self.ai.base_url(), "https://api.deepseek.com/v1")
        self.assertEqual(self.ai.label(), "deepseek/deepseek-chat")
        registry.set_config(self.module, {"api_key": SECRET})
        self.assertEqual(self.ai.key(), "env-key-123456")  # ambiente vence
        os.environ.pop("EASYWORK_AI_KEY", None)
        self.assertEqual(self.ai.key(), SECRET)

    def test_custom_requires_url(self):
        registry.set_config(self.module, {"provider": "custom", "model": "m", "api_key": SECRET})
        self.assertFalse(self.ai.configured())
        registry.set_config(self.module, {"base_url": "http://127.0.0.1:9/v1"})
        self.assertTrue(self.ai.configured())


class ApiBase(Base):
    def setUp(self):
        super().setUp()
        os.environ.pop("EASYWORK_AI_KEY", None)
        self.fake = FakeGh()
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
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", data=data, method=method, headers=h)
        try:
            with urllib.request.urlopen(req) as r:
                return r.status, r.read().decode()
        except urllib.error.HTTPError as e:
            return e.code, e.read().decode()

    def csrf(self):
        return {"X-EasyWork": "1"}


class ProviderApiTests(ApiBase):
    def test_modules_view_masks_secret(self):
        registry.set_config(self.core.modules["ai-providers"],
                            {"provider": "deepseek", "model": "deepseek-chat", "api_key": SECRET})
        st, body = self.call("GET", "/api/modules")
        self.assertEqual(st, 200)
        self.assertNotIn(SECRET, body)
        data = json.loads(body)
        ai = next(m for m in data["modules"] if m["id"] == "ai-providers")
        key = next(f for f in ai["config"] if f["key"] == "api_key")
        self.assertEqual((key["value"], key["has_value"], key["type"]), ("", True, "password"))
        self.assertEqual(next(f for f in ai["config"] if f["key"] == "model")["value"], "deepseek-chat")
        # a rota antiga de config tambem nao pode devolver a chave
        st, body = self.call("GET", "/api/modules/ai-providers/config")
        self.assertNotIn(SECRET, body)
        self.assertEqual(json.loads(body)["api_key"], "")

    def test_put_secret_empty_keeps_value_and_validation(self):
        path = "/api/modules/ai-providers/config"
        self.assertEqual(self.call("PUT", path, {"model": "deepseek-chat", "api_key": SECRET},
                                   self.csrf())[0], 200)
        self.assertEqual(self.call("PUT", path, {"api_key": ""}, self.csrf())[0], 200)
        st, body = self.call("GET", "/api/m/ai-providers/provider")
        self.assertEqual(st, 200, body)
        state = json.loads(body)
        self.assertTrue(state["configured"])
        self.assertTrue(state["has_key"])
        self.assertNotIn(SECRET, body)
        for bad in ("curta", "fake-abc\ndef", "  fake-abcdefgh  ", "x" * 501):
            self.assertEqual(self.call("PUT", path, {"api_key": bad}, self.csrf())[0], 400, bad)
        state = json.loads(self.call("GET", "/api/m/ai-providers/provider")[1])
        self.assertTrue(state["has_key"])  # valor anterior preservado

    def test_env_key_is_reported_but_never_persisted(self):
        os.environ["EASYWORK_AI_KEY"] = "env-secret-abcdef"
        try:
            registry.set_config(self.core.modules["ai-providers"], {"model": "deepseek-chat"})
            st, body = self.call("GET", "/api/modules")
            self.assertNotIn("env-secret-abcdef", body)
            data = json.loads(body)
            ai = next(m for m in data["modules"] if m["id"] == "ai-providers")
            key = next(f for f in ai["config"] if f["key"] == "api_key")
            self.assertEqual((key["has_value"], key["env"], key["value"]), (True, True, ""))
            home = Path(os.environ["EASYWORK_HOME"])
            if home.exists():
                for f in home.rglob("*"):
                    if f.is_file():
                        self.assertNotIn("env-secret-abcdef", f.read_text(errors="ignore"))
            state = json.loads(self.call("GET", "/api/m/ai-providers/provider")[1])
            self.assertTrue(state["configured"])
            self.assertTrue(state["key_from_env"])
        finally:
            os.environ.pop("EASYWORK_AI_KEY", None)

    def test_provider_state_never_leaks_headers_or_key(self):
        registry.set_config(self.core.modules["ai-providers"], {"api_key": SECRET})
        st, body = self.call("GET", "/api/m/ai-providers/provider")
        self.assertEqual(st, 200)
        self.assertNotIn(SECRET, body)
        self.assertNotIn("Authorization", body)


class ChatTests(ApiBase):
    def setUp(self):
        super().setUp()
        self.provider_srv = openai_server("resposta ok")
        self.ai = self.core.services["ai"]
        registry.set_config(self.core.modules["ai-providers"], {
            "provider": "deepseek",
            "base_url": f"http://127.0.0.1:{self.provider_srv.server_address[1]}/v1",
            "model": "deepseek-chat",
            "api_key": SECRET,
        })

    def tearDown(self):
        self.provider_srv.shutdown()
        self.provider_srv.server_close()
        super().tearDown()

    def test_chat_uses_openai_compatible_contract(self):
        content, cost = self.ai.chat([{"role": "user", "content": "oi"}])
        self.assertEqual(content, "resposta ok")
        self.assertIsNone(cost)
        self.assertEqual(len(self.provider_srv.calls), 1)
        req = self.provider_srv.calls[0]
        self.assertEqual(req["path"], "/v1/chat/completions")
        self.assertEqual(req["authorization"], f"Bearer {SECRET}")
        self.assertEqual(req["content_type"], "application/json")
        self.assertEqual(req["body"]["model"], "deepseek-chat")
        self.assertEqual(req["body"]["messages"], [{"role": "user", "content": "oi"}])
        self.assertEqual(req["body"]["temperature"], 0.2)
        self.assertFalse(req["body"]["stream"])

    def test_test_route_uses_the_configured_provider(self):
        st, body = self.call("POST", "/api/m/ai-providers/test", {}, self.csrf())
        self.assertEqual(st, 200, body)
        data = json.loads(body)
        self.assertTrue(data["ok"])
        self.assertEqual((data["provider"], data["model"]), ("deepseek", "deepseek-chat"))
        self.assertNotIn(SECRET, body)
        self.assertIn("responda ok", self.provider_srv.calls[0]["body"]["messages"][0]["content"])

    def test_chat_reports_clear_errors(self):
        self.provider_srv.status = 401
        with self.assertRaises(Exception) as cm:
            self.ai.chat([{"role": "user", "content": "oi"}])
        self.assertEqual(type(cm.exception).__name__, "AIProviderError")
        self.assertIn("401", str(cm.exception))
        self.assertIn("Chave", str(cm.exception))


class ExternalReviewTests(ApiBase):
    def setUp(self):
        self.skills = tempfile.mkdtemp()
        (Path(self.skills) / "pr-review").mkdir()
        (Path(self.skills) / "pr-review" / "SKILL.md").write_text("# Skill de teste\nRevise o diff.")
        os.environ["EASYWORK_SKILLS"] = self.skills
        os.environ.pop("EASYWORK_CLAUDE", None)
        os.environ.pop("EW_FAKE_ARGS", None)
        os.environ.pop("EW_FAKE_MODE", None)
        self.reply = ("# Review\n\n**Verdict:** Pedir mudancas\n\n```easywork-rcs\n"
                      + json.dumps([{"path": "src/a.ts", "line": 2, "side": "RIGHT",
                                     "severity": "blocker", "title": "Timeout", "body": "Falta timeout."}])
                      + "\n```")
        self.provider_srv = openai_server(self.reply)
        super().setUp()
        registry.set_config(self.core.modules["ai-providers"], {
            "provider": "deepseek",
            "base_url": f"http://127.0.0.1:{self.provider_srv.server_address[1]}/v1",
            "model": "deepseek-chat",
            "api_key": SECRET,
        })

    def tearDown(self):
        self.provider_srv.shutdown()
        self.provider_srv.server_close()
        for k in ("EASYWORK_SKILLS", "EASYWORK_CLAUDE", "EW_FAKE_ARGS", "EW_FAKE_MODE"):
            os.environ.pop(k, None)
        super().tearDown()

    def wait_run(self, run_id):
        for _ in range(100):
            st, body = self.call("GET", f"/api/m/pr-review/run?id={run_id}")
            data = json.loads(body)
            if data["status"] != "running":
                return data
            time.sleep(0.05)
        self.fail("revisao externa nao terminou")

    def start_review(self):
        st, body = self.call("POST", "/api/m/pr-review/review", {"repo": "acme/api", "number": 241}, self.csrf())
        self.assertEqual(st, 200, body)
        return json.loads(body)

    def test_external_provider_runs_and_parses_rcs(self):
        run = self.start_review()
        data = self.wait_run(run["id"])
        self.assertEqual(data["status"], "done", data)
        self.assertEqual(data["provider"], "ai-providers/deepseek-chat")
        self.assertIn("Pedir mudancas", data["report"])
        self.assertNotIn("easywork-rcs", data["report"])
        self.assertEqual(data["rcs"][0]["line"], 2)
        req = self.provider_srv.calls[0]["body"]
        prompt = req["messages"][0]["content"]
        self.assertIn("Timeout", prompt)
        self.assertIn("src/a.ts", prompt)
        self.assertIn("NAO tem ferramentas", prompt)
        self.assertIn("easywork-rcs", prompt)
        self.assertEqual(req["model"], "deepseek-chat")
        self.assertEqual(self.fake.writes, [])  # nada foi escrito no GitHub

    def test_claude_provider_still_uses_the_cli(self):
        args_file = tempfile.NamedTemporaryFile(delete=False).name
        os.environ["EW_FAKE_ARGS"] = args_file
        os.environ["EW_FAKE_MODE"] = "ok"
        os.environ["EASYWORK_CLAUDE"] = str(TESTS_DIR / "fake_claude.py")
        self.call("PUT", "/api/modules/pr-review/config", {"provider": "claude"}, self.csrf())
        run = self.start_review()
        data = self.wait_run(run["id"])
        self.assertEqual(data["status"], "done", data)
        self.assertEqual(data["provider"], "claude")
        self.assertEqual(data["cost"], 0.42)
        self.assertEqual(self.provider_srv.calls, [])  # nao chamou a API externa
        os.unlink(args_file)


if __name__ == "__main__":
    unittest.main()
