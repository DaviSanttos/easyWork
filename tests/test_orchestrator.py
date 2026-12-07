"""Testes do modulo Orquestrator (blocos de terminal no canvas).

Sem rede e sem processos vazando: cada teste usa EASYWORK_HOME temporario, o
FakeGh do test_core e o manager encerra tudo no tearDown.
"""

import json
import os
import re
import stat
import sys
import threading
import time
import unittest
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "server"))
sys.path.insert(0, str(ROOT / "tests"))

from test_core import Base, Core, FakeGh, GitHub, create_server  # noqa: E402

UNSET = object()


class OrquestratorTests(Base):
    def setUp(self):
        super().setUp()
        self.core = Core(github=GitHub(runner=FakeGh()))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.manager = self.core.services["orquestrator"]
        self.workdir = str(Path(self.tmp.name) / "work")
        os.makedirs(self.workdir, exist_ok=True)
        st, body = self.call(
            "PUT", "/api/units/orquestrator.terminals", {"on": True}, self.csrf()
        )
        self.assertEqual(st, 200, body)

    def tearDown(self):
        try:
            self.manager.shutdown()
        finally:
            self.srv.shutdown()
            self.srv.server_close()
            super().tearDown()

    # -- infraestrutura -------------------------------------------------

    def call(self, method, path, body=None, headers=None):
        hdrs = {"Host": f"127.0.0.1:{self.port}", **(headers or {})}
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            hdrs["Content-Type"] = "application/json"
        req = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}",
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

    def home(self):
        return Path(os.environ["EASYWORK_HOME"])

    def log_file(self, sid):
        return self.home() / "orquestrator" / f"{sid}.log"

    def start(self, command="echo oi", cwd=UNSET):
        payload = {"command": command}
        if cwd is not UNSET:
            payload["cwd"] = cwd
        else:
            payload["cwd"] = self.workdir
        st, body = self.call("POST", "/api/m/orquestrator/run", payload, self.csrf())
        return st, json.loads(body)

    def stop(self, sid):
        st, body = self.call("POST", "/api/m/orquestrator/stop",
                             {"id": sid}, self.csrf())
        return st, json.loads(body)

    def logs(self, sid, after=0):
        query = f"?id={urllib.parse.quote(str(sid))}"
        if after is not None:
            query += f"&after={urllib.parse.quote(str(after))}"
        st, body = self.call("GET", f"/api/m/orquestrator/logs{query}")
        return st, json.loads(body)

    def sessions(self):
        st, body = self.call("GET", "/api/m/orquestrator/sessions")
        self.assertEqual(st, 200, body)
        return json.loads(body)["sessions"]

    def session_row(self, sid):
        return next((row for row in self.sessions() if row["id"] == sid), None)

    def wait_for(self, what, predicate, timeout=10.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = predicate()
            if last:
                return last
            time.sleep(0.05)
        self.fail(f"tempo esgotado esperando {what}; ultimo valor: {last!r}")

    def wait_done(self, sid, timeout=10.0):
        return self.wait_for(
            "sessao terminar",
            lambda: (lambda row: row if row and row["status"] != "running" else None)(
                self.session_row(sid)
            ),
            timeout,
        )

    def wait_logs(self, sid, needle, timeout=10.0):
        def check():
            st, data = self.logs(sid)
            self.assertEqual(st, 200, data)
            if any(needle in line for line in data["lines"]):
                return data
            return None
        return self.wait_for(f"log {needle!r}", check, timeout)

    # -- manifesto e assets ---------------------------------------------

    def test_manifest_is_a_canvas_extension(self):
        path = ROOT / "modules" / "orquestrator" / "manifest.json"
        data = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(data["id"], "orquestrator")
        self.assertEqual(data["name"], "Orquestrator")
        self.assertEqual(data["backend"], "backend.py")
        self.assertEqual(data["global"], "ui/global.js")
        self.assertIn("terminal:run", data["permissions"])
        self.assertNotIn("nav", data)
        sub = data["submodules"][0]
        self.assertEqual(sub["id"], "terminals")
        self.assertFalse(sub["defaultOn"])
        self.assertNotIn("nav", sub)

    def test_assets_served_and_global_registers_block(self):
        st, mods = self.call("GET", "/api/modules")
        self.assertEqual(st, 200)
        module = next(m for m in json.loads(mods)["modules"] if m["id"] == "orquestrator")
        self.assertTrue(module["enabled"])
        self.assertEqual(module["global"], "/modules/orquestrator/ui/global.js")
        self.assertFalse(module["submodules"][0]["nav"])

        st, js = self.call("GET", "/modules/orquestrator/ui/global.js")
        self.assertEqual(st, 200)
        self.assertIn("__easyworkCanvasExt", js)
        self.assertIn('"terminal"', js)

        st, css = self.call("GET", "/modules/orquestrator/ui/global.css")
        self.assertEqual(st, 200)
        self.assertIn(".cv-ext-terminal", css)
        self.assertIn(".orc-log", css)

    # -- run/logs -------------------------------------------------------

    def test_short_command_finishes_successfully(self):
        st, data = self.start("echo oi")
        self.assertEqual(st, 200, data)
        session = data["session"]
        self.assertRegex(session["id"], r"^[0-9a-f]{8}$")
        self.assertEqual(session["status"], "running")
        self.assertIsInstance(session["pid"], int)
        self.assertIsInstance(session["started_at"], float)
        self.assertIsNone(session["exit_code"])

        row = self.wait_done(session["id"])
        self.assertEqual(row["status"], "success")
        self.assertFalse(row["running"])
        self.assertEqual(row["exit_code"], 0)

        st, logs = self.logs(session["id"])
        self.assertEqual(st, 200)
        self.assertEqual(logs["status"], "success")
        self.assertFalse(logs["running"])
        self.assertEqual(logs["exit_code"], 0)
        self.assertTrue(any("oi" in line for line in logs["lines"]), logs)

        # Stop e idempotente: repetir numa sessao ja encerrada nao erra.
        st, again = self.stop(session["id"])
        self.assertEqual(st, 200, again)
        self.assertEqual(again["session"]["status"], "success")

    def test_long_command_stop_and_incremental_logs(self):
        command = "printf 'L1\\nL2\\n'; sleep 30"
        st, data = self.start(command)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        self.wait_logs(sid, "L2")

        st, page0 = self.logs(sid, 0)
        self.assertEqual(st, 200)
        self.assertEqual(page0["first"], 0)
        self.assertFalse(page0["truncated"])
        self.assertEqual(page0["lines"][:2], ["L1", "L2"])
        self.assertEqual(page0["next"], 2)

        st, page1 = self.logs(sid, 1)
        self.assertEqual(st, 200)
        self.assertEqual(page1["lines"], ["L2"])
        self.assertEqual(page1["next"], 2)

        st, future = self.logs(sid, 999999)
        self.assertEqual(st, 200)
        self.assertTrue(future["truncated"])
        self.assertEqual(future["lines"], [])
        self.assertEqual(future["next"], page0["next"])

        st, stopped = self.stop(sid)
        self.assertEqual(st, 200, stopped)
        self.assertEqual(stopped["session"]["status"], "stopped")
        st, stopped_again = self.stop(sid)
        self.assertEqual(st, 200, stopped_again)
        self.assertEqual(stopped_again["session"]["status"], "stopped")
        row = self.wait_done(sid)
        self.assertEqual(row["status"], "stopped")
        self.assertFalse(row["running"])

        st, final = self.logs(sid, 0)
        self.assertEqual(st, 200)
        self.assertEqual(final["status"], "stopped")
        self.assertFalse(final["running"])

    def test_log_buffer_clamps_at_2000_lines(self):
        st, data = self.start("seq 1 2500")
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        self.wait_done(sid)

        st, logs = self.logs(sid, 0)
        self.assertEqual(st, 200)
        self.assertTrue(logs["truncated"])
        self.assertEqual(logs["first"], 500)
        self.assertEqual(len(logs["lines"]), 2000)
        self.assertEqual(logs["lines"][0], "501")
        self.assertEqual(logs["lines"][-1], "2500")
        self.assertEqual(logs["next"], 2500)

    # -- validacao ------------------------------------------------------

    def test_rejects_invalid_cwd_and_command(self):
        cases = [
            {"cwd": "relativo", "command": "echo oi"},
            {"cwd": str(Path(self.tmp.name) / "nao-existe"), "command": "echo oi"},
            {"cwd": 123, "command": "echo oi"},
            {"cwd": self.workdir, "command": ""},
            {"cwd": self.workdir, "command": "   "},
            {"cwd": self.workdir, "command": 42},
            {"cwd": self.workdir, "command": "x" * 20001},
        ]
        for payload in cases:
            with self.subTest(payload=str(payload)[:80]):
                st, body = self.call(
                    "POST", "/api/m/orquestrator/run", payload, self.csrf()
                )
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")
        self.assertEqual(self.sessions(), [])

    def test_file_as_cwd_is_rejected(self):
        path = Path(self.tmp.name) / "arquivo.txt"
        path.write_text("x", encoding="utf-8")
        st, body = self.call(
            "POST", "/api/m/orquestrator/run",
            {"cwd": str(path), "command": "echo oi"}, self.csrf(),
        )
        self.assertEqual(st, 400, body)
        self.assertEqual(json.loads(body)["error"]["code"], "invalid")

    def test_empty_cwd_uses_home(self):
        st, data = self.start("printf '%s' \"$PWD\"", cwd="")
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        self.wait_done(sid)
        st, logs = self.logs(sid, 0)
        self.assertEqual(st, 200)
        self.assertIn(str(Path.home()), "\n".join(logs["lines"]))

    def test_unknown_ids_are_404(self):
        st, body = self.stop("deadbeef")
        self.assertEqual(st, 404, body)
        self.assertEqual(body["error"]["code"], "not_found")
        st, body = self.logs("deadbeef", 0)
        self.assertEqual(st, 404, body)
        self.assertEqual(body["error"]["code"], "not_found")

    def test_csrf_blocks_post(self):
        st, body = self.call(
            "POST", "/api/m/orquestrator/run",
            {"cwd": self.workdir, "command": "echo oi"},
        )
        self.assertEqual(st, 403, body)
        self.assertEqual(json.loads(body)["error"]["code"], "csrf")
        self.assertEqual(self.sessions(), [])

    # -- arquivos -------------------------------------------------------

    def test_log_directory_and_file_permissions(self):
        st, data = self.start("printf 'permissao\\n'")
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        self.wait_done(sid)

        directory = self.home() / "orquestrator"
        log = self.log_file(sid)
        self.assertTrue(directory.is_dir())
        self.assertTrue(log.is_file())
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)
        self.assertIn("permissao", log.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
