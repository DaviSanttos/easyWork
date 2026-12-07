"""Testes do modulo Orquestrator (terminais interativos no canvas).

Sem rede e sem processos vazando: cada teste usa EASYWORK_HOME temporario, o
FakeGh do test_core e o manager encerra todos os PTYs no tearDown. Os testes de
shell/PTY sao pulados no Windows.
"""

import json
import os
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
IS_WINDOWS = sys.platform == "win32"
POSIX_ONLY = unittest.skipIf(IS_WINDOWS, "terminal PTY tests need POSIX")
MAX_BUFFER = 200_000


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

    def start(self, cwd=UNSET, cols=UNSET, rows=UNSET):
        payload = {}
        if cwd is not UNSET:
            payload["cwd"] = cwd
        if cols is not UNSET:
            payload["cols"] = cols
        if rows is not UNSET:
            payload["rows"] = rows
        st, body = self.call(
            "POST", "/api/m/orquestrator/start", payload, self.csrf()
        )
        return st, json.loads(body)

    def send(self, sid, data):
        st, body = self.call(
            "POST", "/api/m/orquestrator/input",
            {"id": sid, "data": data}, self.csrf(),
        )
        return st, json.loads(body)

    def resize(self, sid, cols, rows):
        st, body = self.call(
            "POST", "/api/m/orquestrator/resize",
            {"id": sid, "cols": cols, "rows": rows}, self.csrf(),
        )
        return st, json.loads(body)

    def stop(self, sid):
        st, body = self.call(
            "POST", "/api/m/orquestrator/stop", {"id": sid}, self.csrf()
        )
        return st, json.loads(body)

    def terminal(self, sid, after=0, wait=0):
        query = (
            f"?id={urllib.parse.quote(str(sid))}"
            f"&after={urllib.parse.quote(str(after))}"
            f"&wait={urllib.parse.quote(str(wait))}"
        )
        st, body = self.call("GET", f"/api/m/orquestrator/terminal{query}")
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

    def wait_terminal(self, sid, predicate, timeout=15.0, what="saida"):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            st, data = self.terminal(sid, 0, 1)
            self.assertEqual(st, 200, data)
            last = data
            if predicate(data):
                return data
            # O buffer antigo ja retorna na hora; evita um loop apertado.
            time.sleep(0.05)
        snippet = (last or {}).get("data", "")[-500:]
        self.fail(
            f"tempo esgotado esperando {what}; "
            f"status={(last or {}).get('status')} trecho={snippet!r}"
        )

    def read_incremental(self, sid, cursor, needle, timeout=15.0):
        collected = []
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            st, data = self.terminal(sid, cursor, 1)
            self.assertEqual(st, 200, data)
            last = data
            if data["next"] < cursor:
                cursor = data["first"]
            collected.append(data["data"])
            if data["next"] > cursor:
                cursor = data["next"]
            if needle in "".join(collected):
                return data, "".join(collected)
        snippet = (last or {}).get("data", "")[-500:]
        self.fail(
            f"tempo esgotado esperando {needle!r}; "
            f"status={(last or {}).get('status')} trecho={snippet!r}"
        )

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
        self.assertTrue(js.strip())

        st, css = self.call("GET", "/modules/orquestrator/ui/global.css")
        self.assertEqual(st, 200)
        self.assertTrue(css.strip())

    # -- terminal interativo --------------------------------------------

    @POSIX_ONLY
    def test_start_opens_pty_and_long_poll_receives_output(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        session = data["session"]
        self.assertRegex(session["id"], r"^[0-9a-f]{8}$")
        self.assertEqual(session["status"], "running")
        self.assertIsInstance(session["pid"], int)
        self.assertIn(session["shell"], ("bash", "zsh", "sh"))
        self.assertEqual(session["mode"], "pty")
        self.assertIsInstance(session["started_at"], float)
        self.assertIsNone(session["exit_code"])
        self.assertEqual(session["cols"], 80)
        self.assertEqual(session["rows"], 24)
        sid = session["id"]

        row = self.session_row(sid)
        self.assertIsNotNone(row)
        self.assertTrue(row["running"])
        for field in ("id", "status", "pid", "shell", "mode",
                      "started_at", "exit_code", "cols", "rows"):
            self.assertIn(field, row)

        # O offset de caracteres de hoje e o ponto de partida do long-poll.
        st, baseline = self.terminal(sid, 0, 0)
        self.assertEqual(st, 200, baseline)
        cursor = baseline["next"]

        st, body = self.send(sid, "echo oi\n")
        self.assertEqual(st, 200, body)
        self.assertEqual(body, {"ok": True})

        data, text = self.read_incremental(sid, cursor, "oi")
        self.assertEqual(data["id"], sid)
        self.assertTrue(data["running"])
        self.assertIn("oi", text)

        st, future = self.terminal(sid, data["next"] + 1000, 0)
        self.assertEqual(st, 200, future)
        self.assertEqual(future["data"], "")
        self.assertEqual(future["next"], data["next"])

    @POSIX_ONLY
    def test_shell_is_persistent_for_cd_and_export(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]

        st, body = self.send(sid, "cd /tmp\npwd\n")
        self.assertEqual(st, 200, body)

        def saw_pwd(data):
            text = data["data"]
            index = text.rfind("pwd")
            return index >= 0 and "/tmp" in text[index:]

        self.wait_terminal(sid, saw_pwd, what="cd /tmp + pwd")

        st, body = self.send(sid, "export EW_X=42\necho $EW_X\n")
        self.assertEqual(st, 200, body)

        def saw_env(data):
            text = data["data"]
            index = text.rfind("echo $EW_X")
            return index >= 0 and "42" in text[index:]

        self.wait_terminal(sid, saw_env, what="export EW_X + echo")

    @POSIX_ONLY
    def test_resize_updates_session(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]

        st, changed = self.resize(sid, 120, 40)
        self.assertEqual(st, 200, changed)
        self.assertEqual(changed, {"ok": True, "cols": 120, "rows": 40})

        row = self.session_row(sid)
        self.assertEqual(row["cols"], 120)
        self.assertEqual(row["rows"], 40)

    @POSIX_ONLY
    def test_stop_is_idempotent_and_keeps_final_buffer(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        st, body = self.send(sid, "echo __STOP_MARK__\n")
        self.assertEqual(st, 200, body)
        self.wait_terminal(
            sid, lambda d: "__STOP_MARK__" in d["data"], what="marker"
        )

        st, stopped = self.stop(sid)
        self.assertEqual(st, 200, stopped)
        self.assertEqual(stopped["session"]["status"], "stopped")
        self.assertFalse(stopped["session"]["status"] == "running")

        st, again = self.stop(sid)
        self.assertEqual(st, 200, again)
        self.assertEqual(again["session"]["status"], "stopped")

        final = self.wait_terminal(
            sid, lambda d: d["exit_code"] is not None, timeout=12.0,
            what="exit_code depois do stop",
        )
        self.assertEqual(final["status"], "stopped")
        self.assertFalse(final["running"])
        self.assertIsInstance(final["exit_code"], int)
        self.assertIn("__STOP_MARK__", final["data"])

        st, body = self.send(sid, "echo depois\n")
        self.assertEqual(st, 409, body)
        self.assertEqual(body["error"]["code"], "not_running")

    @POSIX_ONLY
    def test_exit_marks_session_as_exited(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]

        st, body = self.send(sid, "exit\n")
        self.assertEqual(st, 200, body)
        final = self.wait_terminal(
            sid, lambda d: d["status"] != "running", what="shell sair"
        )
        self.assertEqual(final["status"], "exited")
        self.assertFalse(final["running"])
        self.assertEqual(final["exit_code"], 0)

    @POSIX_ONLY
    def test_buffer_keeps_only_the_last_200k_characters(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]

        command = "python3 -c \"import sys; sys.stdout.write('x'*210000)\"\n"
        st, body = self.send(sid, command)
        self.assertEqual(st, 200, body)
        final = self.wait_terminal(
            sid,
            lambda d: d["next"] - d["first"] >= MAX_BUFFER and d["first"] > 0,
            timeout=30.0,
            what="buffer girar",
        )
        self.assertTrue(final["truncated"])
        self.assertGreater(final["first"], 0)
        self.assertLessEqual(len(final["data"]), MAX_BUFFER)
        self.assertEqual(final["next"], final["first"] + len(final["data"]))

    # -- validacao -------------------------------------------------------

    @POSIX_ONLY
    def test_rejects_invalid_cwd_and_dimensions(self):
        file_path = Path(self.tmp.name) / "arquivo.txt"
        file_path.write_text("x", encoding="utf-8")
        cases = [
            {"cwd": "relativo"},
            {"cwd": str(Path(self.tmp.name) / "nao-existe")},
            {"cwd": 123},
            {"cwd": str(file_path)},
            {"cwd": self.workdir, "cols": 19},
            {"cwd": self.workdir, "cols": 401},
            {"cwd": self.workdir, "cols": "80"},
            {"cwd": self.workdir, "cols": True},
            {"cwd": self.workdir, "rows": 4},
            {"cwd": self.workdir, "rows": 201},
            {"cwd": self.workdir, "rows": "24"},
        ]
        for payload in cases:
            with self.subTest(payload=str(payload)[:80]):
                st, body = self.call(
                    "POST", "/api/m/orquestrator/start", payload, self.csrf()
                )
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")
        self.assertEqual(self.sessions(), [])

    @POSIX_ONLY
    def test_empty_cwd_uses_home(self):
        st, data = self.start(cwd="")
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        st, body = self.send(sid, "printf 'HOME:%s\\n' \"$PWD\"\n")
        self.assertEqual(st, 200, body)
        home = str(Path.home())
        final = self.wait_terminal(
            sid, lambda d: f"HOME:{home}" in d["data"], what="home"
        )
        self.assertIn(f"HOME:{home}", final["data"])

    @POSIX_ONLY
    def test_input_validation(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        for payload in (
            {"id": sid, "data": 42},
            {"id": sid, "data": "x" * 4001},
        ):
            st, body = self.call(
                "POST", "/api/m/orquestrator/input", payload, self.csrf()
            )
            self.assertEqual(st, 400, body)
            self.assertEqual(json.loads(body)["error"]["code"], "invalid")
        st, body = self.call(
            "GET", "/api/m/orquestrator/terminal?id=" + sid + "&after=-1"
        )
        self.assertEqual(st, 400, body)

    def test_unknown_ids_are_404(self):
        for method, path, payload in (
            ("POST", "/api/m/orquestrator/input",
             {"id": "deadbeef", "data": "x"}),
            ("POST", "/api/m/orquestrator/resize",
             {"id": "deadbeef", "cols": 80, "rows": 24}),
            ("POST", "/api/m/orquestrator/stop", {"id": "deadbeef"}),
        ):
            st, body = self.call(method, path, payload, self.csrf())
            self.assertEqual(st, 404, body)
            self.assertEqual(json.loads(body)["error"]["code"], "not_found")
        st, body = self.call(
            "GET", "/api/m/orquestrator/terminal?id=deadbeef&after=0"
        )
        self.assertEqual(st, 404, body)
        self.assertEqual(json.loads(body)["error"]["code"], "not_found")

    def test_csrf_blocks_post(self):
        st, body = self.call(
            "POST", "/api/m/orquestrator/start", {"cwd": self.workdir}
        )
        self.assertEqual(st, 403, body)
        self.assertEqual(json.loads(body)["error"]["code"], "csrf")
        self.assertEqual(self.sessions(), [])

    # -- arquivos -------------------------------------------------------

    @POSIX_ONLY
    def test_log_directory_and_file_permissions(self):
        st, data = self.start(cwd=self.workdir)
        self.assertEqual(st, 200, data)
        sid = data["session"]["id"]
        st, body = self.send(sid, "echo permissao\n")
        self.assertEqual(st, 200, body)
        self.wait_terminal(sid, lambda d: "permissao" in d["data"])

        directory = self.home() / "orquestrator"
        log = self.log_file(sid)
        self.assertTrue(directory.is_dir())
        self.assertTrue(log.is_file())
        self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)
        self.assertIn("permissao", log.read_text(encoding="utf-8"))


if __name__ == "__main__":
    unittest.main()
