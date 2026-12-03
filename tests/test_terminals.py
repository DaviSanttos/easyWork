"""Testes do modulo Terminais. Sem rede, sem gh real e sem processos vazando."""

import json
import os
import shlex
import shutil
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

try:  # discover -s tests importa os modulos como top-level
    from test_core import Base, Core, FakeGh, GitHub, create_server
except ImportError:  # permite rodar de fora da pasta tests
    from tests.test_core import Base, Core, FakeGh, GitHub, create_server

from easywork.app import ApiError  # noqa: E402


class TerminalTests(Base):
    def setUp(self):
        super().setUp()
        self.fake = FakeGh()
        self.core = Core(github=GitHub(runner=self.fake))
        self.srv = create_server(self.core, 0)
        self.port = self.srv.server_address[1]
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.manager = self.core.services["terminals"]
        self.workdir = str(Path(self.tmp.name) / "work")
        os.makedirs(self.workdir, exist_ok=True)
        st, body = self.call("PUT", "/api/units/terminals.terminals",
                             {"on": True}, self.csrf())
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
            f"http://127.0.0.1:{self.port}{path}", data=data,
            method=method, headers=hdrs,
        )
        try:
            with urllib.request.urlopen(req) as res:
                return res.status, res.read().decode()
        except urllib.error.HTTPError as err:
            with err:
                return err.code, err.read().decode()

    def csrf(self):
        return {"X-EasyWork": "1"}

    def create(self, **overrides):
        payload = {
            "name": "Teste",
            "cwd": self.workdir,
            "command": "printf 'hello\\n'",
        }
        payload.update(overrides)
        st, body = self.call("POST", "/api/m/terminals/scripts", payload, self.csrf())
        return st, json.loads(body)

    def start(self, sid):
        st, body = self.call("POST", "/api/m/terminals/start", {"id": sid}, self.csrf())
        return st, json.loads(body)

    def stop(self, sid):
        st, body = self.call("POST", "/api/m/terminals/stop", {"id": sid}, self.csrf())
        return st, json.loads(body)

    def logs(self, sid, after=0):
        st, body = self.call(
            "GET", f"/api/m/terminals/logs?id={urllib.parse.quote(sid)}&after={after}")
        return st, json.loads(body)

    def script_row(self, sid):
        st, body = self.call("GET", "/api/m/terminals/scripts")
        self.assertEqual(st, 200, body)
        return next(s for s in json.loads(body)["scripts"] if s["id"] == sid)

    def wait_for(self, what, predicate, timeout=5.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = predicate()
            if last:
                return last
            time.sleep(0.05)
        self.fail(f"tempo esgotado esperando {what}; ultimo valor: {last!r}")

    @staticmethod
    def alive(pid):
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return False
        except PermissionError:
            return True
        return True

    # -- CRUD / persistencia -------------------------------------------

    def test_scripts_crud_and_private_persistence(self):
        st, body = self.call("GET", "/api/m/terminals/scripts")
        self.assertEqual((st, json.loads(body)), (200, {"scripts": []}))

        st, data = self.create()
        self.assertEqual(st, 200, data)
        script = data["script"]
        self.assertRegex(script["id"], r"^[a-z0-9]{8}$")
        self.assertEqual(script["name"], "Teste")
        self.assertEqual(script["cwd"], os.path.realpath(self.workdir))
        self.assertEqual(script["command"], "printf 'hello\\n'")
        self.assertFalse(script["running"])
        self.assertIsNone(script["pid"])
        self.assertIsNone(script["exit_code"])
        self.assertEqual(script["status"], "stopped")
        self.assertTrue(script["created_at"])
        self.assertTrue(script["updated_at"])

        state_file = Path(os.environ["EASYWORK_HOME"]) / "terminals.json"
        self.assertTrue(state_file.is_file())
        self.assertEqual(stat.S_IMODE(state_file.stat().st_mode), 0o600)
        stored = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertIsInstance(stored, list)
        self.assertEqual(stored[0]["id"], script["id"])
        self.assertFalse(stored[0]["running"])

        original_created = script["created_at"]
        st, data = self.create(id=script["id"], name="Outro nome",
                               command="printf 'bye\\n'")
        self.assertEqual(st, 200, data)
        updated = data["script"]
        self.assertEqual(updated["id"], script["id"])
        self.assertEqual(updated["name"], "Outro nome")
        self.assertEqual(updated["command"], "printf 'bye\\n'")
        self.assertEqual(updated["created_at"], original_created)

        st, body = self.call("GET", "/api/m/terminals/scripts")
        rows = json.loads(body)["scripts"]
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["name"], "Outro nome")

        st, body = self.call("DELETE", f"/api/m/terminals/scripts?id={script['id']}",
                             headers=self.csrf())
        self.assertEqual(st, 200, body)
        deleted = json.loads(body)
        self.assertTrue(deleted["deleted"])
        self.assertEqual(deleted["scripts"], [])
        self.assertEqual(self.call("GET", "/api/m/terminals/scripts")[0], 200)
        self.assertFalse(state_file.read_text(encoding="utf-8").find(script["id"]) >= 0)

    def test_name_command_and_cwd_are_validated(self):
        bad = [
            {"name": "", "cwd": self.workdir, "command": "true"},
            {"name": "   ", "cwd": self.workdir, "command": "true"},
            {"name": "x" * 81, "cwd": self.workdir, "command": "true"},
            {"name": 7, "cwd": self.workdir, "command": "true"},
            {"name": "ok", "cwd": self.workdir},
            {"name": "ok", "cwd": self.workdir, "command": ""},
            {"name": "ok", "cwd": self.workdir, "command": "   "},
            {"name": "ok", "cwd": self.workdir, "command": "x" * 20_001},
            {"name": "ok", "command": "true"},
            {"name": "ok", "cwd": "relativo", "command": "true"},
            {"name": "ok", "cwd": str(Path(self.tmp.name) / "nao-existe"), "command": "true"},
        ]
        arquivo = Path(self.tmp.name) / "arquivo.txt"
        arquivo.write_text("x", encoding="utf-8")
        bad.append({"name": "ok", "cwd": str(arquivo), "command": "true"})

        for payload in bad:
            with self.subTest(payload=payload):
                st, body = self.call("POST", "/api/m/terminals/scripts",
                                     payload, self.csrf())
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")

        st, body = self.create(name="ok", id="nao-existe")
        self.assertEqual(st, 404, body)
        self.assertEqual(body["error"]["code"], "not_found")

        st, body = self.call("GET", "/api/m/terminals/scripts")
        self.assertEqual(json.loads(body)["scripts"], [])

    def test_boot_loads_scripts_stopped_and_never_reuses_pid(self):
        st, data = self.create(name="Boot")
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]
        state_file = Path(os.environ["EASYWORK_HOME"]) / "terminals.json"
        stored = json.loads(state_file.read_text(encoding="utf-8"))
        stored[0].update(running=True, pid=999_999, status="running",
                         started_at=1.0, exit_code=0)
        state_file.write_text(json.dumps(stored), encoding="utf-8")

        reloaded = type(self.manager)(ApiError)
        try:
            row = next(s for s in reloaded.list_scripts()["scripts"] if s["id"] == sid)
            self.assertFalse(row["running"])
            self.assertIsNone(row["pid"])
            self.assertIsNone(row["exit_code"])
            self.assertIsNone(row["started_at"])
            self.assertEqual(row["status"], "stopped")
        finally:
            reloaded.shutdown()

    # -- start / logs / stop -------------------------------------------

    def test_start_logs_and_stop_running_process(self):
        st, data = self.create(command="printf 'hello\\n'; exec sleep 30")
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]

        st, data = self.start(sid)
        self.assertEqual(st, 200, data)
        running = data["script"]
        self.assertTrue(running["running"])
        self.assertEqual(running["status"], "running")
        self.assertIsInstance(running["pid"], int)
        pid = running["pid"]

        logs = self.wait_for(
            "a saida hello",
            lambda: (lambda d: d if any("hello" in line for line in d["lines"]) else None)(
                self.logs(sid)[1]),
        )
        self.assertEqual(logs["id"], sid)
        self.assertEqual(logs["name"], "Teste")
        self.assertTrue(logs["running"])
        self.assertEqual(logs["status"], "running")
        self.assertIsNone(logs["exit_code"])
        self.assertGreaterEqual(logs["next"], 1)

        tail = self.logs(sid, logs["next"])[1]
        self.assertEqual(tail["lines"], [])
        self.assertEqual(tail["next"], logs["next"])

        st, body = self.start(sid)
        self.assertEqual(st, 409, body)
        self.assertEqual(body["error"]["code"], "running")

        st, data = self.stop(sid)
        self.assertEqual(st, 200, data)
        self.assertTrue(data["stopped"])
        stopped = self.wait_for(
            "processo parar",
            lambda: (lambda row: row if not row["running"] else None)(self.script_row(sid)),
        )
        self.assertEqual(stopped["status"], "stopped")
        self.assertIsNone(stopped["pid"])
        self.assertIsNotNone(stopped["exit_code"])
        self.wait_for("processo sair de vez", lambda: not self.alive(pid))

        st, data = self.stop(sid)
        self.assertEqual(st, 200, data)
        self.assertFalse(data["stopped"])

    def test_short_command_exits_naturally_with_status_exited(self):
        st, data = self.create(command="printf 'bye\\n'")
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]
        self.assertEqual(self.start(sid)[0], 200)

        row = self.wait_for(
            "processo terminar",
            lambda: (lambda r: r if not r["running"] else None)(self.script_row(sid)),
        )
        self.assertEqual(row["status"], "exited")
        self.assertEqual(row["exit_code"], 0)
        logs = self.logs(sid)[1]
        self.assertIn("bye", logs["lines"])
        self.assertFalse(logs["running"])

    def test_start_rejects_invalid_cwd_and_does_not_execute(self):
        alvo = Path(self.tmp.name) / "nao-deve-existir"
        sub = Path(self.workdir) / "some"
        sub.mkdir()
        st, data = self.create(cwd=str(sub), command=f"touch {shlex.quote(str(alvo))}")
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]
        shutil.rmtree(sub)

        st, body = self.start(sid)
        self.assertEqual(st, 400, body)
        self.assertEqual(body["error"]["code"], "invalid_cwd")
        time.sleep(0.1)
        self.assertFalse(alvo.exists())

        self.assertEqual(self.start("nao-existe")[0], 404)
        self.assertEqual(self.call("POST", "/api/m/terminals/start", {}, self.csrf())[0], 400)

    def test_delete_stops_running_process_and_removes_log(self):
        st, data = self.create(command="exec sleep 30")
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]
        self.assertEqual(self.start(sid)[0], 200)
        pid = self.script_row(sid)["pid"]

        st, body = self.call("DELETE", f"/api/m/terminals/scripts?id={sid}",
                             headers=self.csrf())
        self.assertEqual(st, 200, body)
        deleted = json.loads(body)
        self.assertTrue(deleted["deleted"])
        self.assertEqual(deleted["scripts"], [])
        self.wait_for("processo do script excluido sair", lambda: not self.alive(pid))
        self.assertFalse((Path(os.environ["EASYWORK_HOME"]) / "terminals" / f"{sid}.log").exists())

        self.assertEqual(
            self.call("DELETE", f"/api/m/terminals/scripts?id={sid}", headers=self.csrf())[0], 404)
        self.assertEqual(
            self.call("DELETE", "/api/m/terminals/scripts", headers=self.csrf())[0], 400)

    def test_logs_validates_id_and_after(self):
        self.assertEqual(self.call("GET", "/api/m/terminals/logs")[0], 400)
        self.assertEqual(self.call("GET", "/api/m/terminals/logs?id=nao-existe")[0], 404)
        st, data = self.create()
        self.assertEqual(st, 200, data)
        sid = data["script"]["id"]
        self.assertEqual(self.call("GET", f"/api/m/terminals/logs?id={sid}&after=abc")[0], 400)
        self.assertEqual(self.call("GET", f"/api/m/terminals/logs?id={sid}&after=-1")[0], 400)
        st, body = self.call("GET", f"/api/m/terminals/logs?id={sid}&after=999")
        self.assertEqual(st, 200, body)
        self.assertEqual(json.loads(body)["lines"], [])

    def test_post_requires_csrf_header(self):
        st, _ = self.call("POST", "/api/m/terminals/scripts",
                          {"name": "x", "cwd": self.workdir, "command": "true"})
        self.assertEqual(st, 403)

    # -- browse ---------------------------------------------------------

    def test_browse_lists_directories_first_and_never_reads_contents(self):
        base = Path(self.tmp.name) / "browse"
        base.mkdir()
        (base / "zdir").mkdir()
        (base / "adir").mkdir()
        (base / "segredo.txt").write_text("conteudo-secreto", encoding="utf-8")
        (base / "arquivo.txt").write_text("outro-conteudo", encoding="utf-8")
        (base / ".oculto").write_text("x", encoding="utf-8")

        path = urllib.parse.quote(str(base))
        st, raw = self.call("GET", f"/api/m/terminals/browse?path={path}")
        self.assertEqual(st, 200, raw)
        data = json.loads(raw)
        self.assertEqual(data["path"], str(base.resolve()))
        self.assertEqual(data["parent"], str(base.resolve().parent))
        self.assertEqual([e["name"] for e in data["entries"]],
                         ["adir", "zdir", ".oculto", "arquivo.txt", "segredo.txt"])
        self.assertEqual([e["type"] for e in data["entries"]],
                         ["dir", "dir", "file", "file", "file"])
        for entry in data["entries"]:
            self.assertEqual(set(entry), {"name", "path", "type"})
            self.assertTrue(entry["path"].startswith(str(base.resolve())))
        self.assertNotIn("conteudo-secreto", raw)
        self.assertNotIn("outro-conteudo", raw)

    def test_browse_rejects_files_relative_and_missing_paths(self):
        base = Path(self.tmp.name) / "browse"
        base.mkdir()
        file_path = base / "arquivo.txt"
        file_path.write_text("x", encoding="utf-8")

        for raw_path in (str(file_path), "relativo", str(base / "nao-existe")):
            with self.subTest(path=raw_path):
                st, body = self.call(
                    "GET", f"/api/m/terminals/browse?path={urllib.parse.quote(raw_path)}")
                self.assertEqual(st, 400, body)
                self.assertEqual(json.loads(body)["error"]["code"], "invalid")

        st, body = self.call("GET", "/api/m/terminals/browse")
        self.assertEqual(st, 200, body)
        self.assertEqual(json.loads(body)["path"], str(Path.home().resolve()))


if __name__ == "__main__":
    unittest.main()
