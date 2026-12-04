"""Testes do modulo Terminais (fluxos). Sem rede, sem gh real e sem processos vazando."""

import json
import os
import re
import shlex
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

_UNSET = object()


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

    def home(self):
        return Path(os.environ["EASYWORK_HOME"])

    def state_file(self):
        return self.home() / "terminals" / "flows.json"

    def log_file(self, fid):
        return self.home() / "terminals" / "flows" / f"{fid}.log"

    def create(self, name="Teste", steps=_UNSET, **overrides):
        if steps is _UNSET:
            steps = [{"name": "Comando", "cwd": self.workdir,
                      "command": "printf 'hello\\n'"}]
        payload = {"name": name, "steps": steps}
        payload.update(overrides)
        st, body = self.call("POST", "/api/m/terminals/flows", payload, self.csrf())
        return st, json.loads(body)

    def start(self, fid):
        st, body = self.call("POST", "/api/m/terminals/flows/start",
                             {"id": fid}, self.csrf())
        return st, json.loads(body)

    def stop(self, fid):
        st, body = self.call("POST", "/api/m/terminals/flows/stop",
                             {"id": fid}, self.csrf())
        return st, json.loads(body)

    def delete(self, fid, headers=None):
        query = "" if fid is None else f"?id={urllib.parse.quote(str(fid))}"
        st, body = self.call("DELETE", f"/api/m/terminals/flows{query}",
                             headers=self.csrf() if headers is None else headers)
        return st, json.loads(body)

    def logs(self, fid, after=0):
        query = f"?id={urllib.parse.quote(str(fid))}"
        if after is not None:
            query += f"&after={urllib.parse.quote(str(after))}"
        st, body = self.call("GET", f"/api/m/terminals/flows/logs{query}")
        return st, json.loads(body)

    def flows(self):
        st, body = self.call("GET", "/api/m/terminals/flows")
        self.assertEqual(st, 200, body)
        return json.loads(body)["flows"]

    def flow_row(self, fid):
        return next(flow for flow in self.flows() if flow["id"] == fid)

    def wait_for(self, what, predicate, timeout=10.0):
        deadline = time.time() + timeout
        last = None
        while time.time() < deadline:
            last = predicate()
            if last:
                return last
            time.sleep(0.05)
        self.fail(f"tempo esgotado esperando {what}; ultimo valor: {last!r}")

    def wait_flow(self, fid, predicate, timeout=10.0):
        return self.wait_for(
            "estado do fluxo",
            lambda: (lambda row: row if predicate(row) else None)(self.flow_row(fid)),
            timeout,
        )

    def wait_status(self, fid, status, timeout=10.0):
        return self.wait_flow(
            fid,
            lambda row: row["run"]["status"] == status and row["run"]["pid"] is None,
            timeout,
        )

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

    def test_flow_crud_private_persistence_and_update(self):
        st, body = self.call("GET", "/api/m/terminals/flows")
        self.assertEqual((st, json.loads(body)), (200, {"flows": []}))

        kept = "abcd1234"
        st, data = self.create(
            name="  Line-Server  ",
            steps=[
                {"id": kept, "name": "  Node 20  ", "cwd": self.workdir,
                 "command": "printf 'a\\n'", "continue_on_error": True},
                {"cwd": self.workdir, "command": "printf 'b\\n'"},
            ],
        )
        self.assertEqual(st, 200, data)
        flow = data["flow"]
        self.assertRegex(flow["id"], r"^[a-f0-9]{8}$")
        self.assertEqual(flow["name"], "Line-Server")
        self.assertEqual(len(flow["steps"]), 2)
        first, second = flow["steps"]
        self.assertEqual(first["id"], kept)
        self.assertEqual(first["name"], "Node 20")
        self.assertEqual(first["cwd"], os.path.realpath(self.workdir))
        self.assertEqual(first["command"], "printf 'a\\n'")
        self.assertTrue(first["continue_on_error"])
        self.assertRegex(second["id"], r"^[a-f0-9]{8}$")
        self.assertNotEqual(second["id"], kept)
        self.assertEqual(second["name"], "Passo 2")
        self.assertFalse(second["continue_on_error"])
        run = flow["run"]
        self.assertEqual(run["status"], "idle")
        self.assertIsNone(run["pid"])
        self.assertIsNone(run["step_id"])
        self.assertIsNone(run["step_index"])
        self.assertIsNone(run["started_at"])
        self.assertIsNone(run["finished_at"])
        self.assertIsNone(run["exit_code"])
        self.assertTrue(flow["created_at"])
        self.assertTrue(flow["updated_at"])

        state_file = self.state_file()
        self.assertTrue(state_file.is_file())
        self.assertEqual(stat.S_IMODE(state_file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(state_file.parent.stat().st_mode), 0o700)
        stored = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertEqual(stored["flows"][0]["id"], flow["id"])
        self.assertEqual(stored["flows"][0]["steps"][0]["id"], kept)

        st, data2 = self.create(name="Segundo")
        self.assertEqual(st, 200, data2)
        second_id = data2["flow"]["id"]
        self.assertEqual([f["id"] for f in self.flows()], [flow["id"], second_id])

        created_at = flow["created_at"]
        st, data = self.create(
            name="Renomeado",
            id=flow["id"],
            steps=[
                {"id": kept, "name": "Novo passo", "cwd": self.workdir,
                 "command": "printf 'x\\n'"},
                {"cwd": self.workdir, "command": "printf 'y\\n'"},
                {"cwd": self.workdir, "command": "printf 'z\\n'"},
            ],
        )
        self.assertEqual(st, 200, data)
        updated = data["flow"]
        self.assertEqual(updated["id"], flow["id"])
        self.assertEqual(updated["name"], "Renomeado")
        self.assertEqual(updated["created_at"], created_at)
        self.assertEqual(len(updated["steps"]), 3)
        self.assertEqual(updated["steps"][0]["id"], kept)
        ids = [step["id"] for step in updated["steps"]]
        self.assertEqual(len(set(ids)), 3)
        self.assertTrue(all(re.match(r"^[a-f0-9]{8}$", sid) for sid in ids))
        self.assertEqual(updated["steps"][2]["name"], "Passo 3")

        self.assertEqual([f["id"] for f in self.flows()], [flow["id"], second_id])
        self.assertEqual(self.flow_row(flow["id"])["name"], "Renomeado")

        st, body = self.delete(second_id)
        self.assertEqual(st, 200, body)
        self.assertTrue(body["deleted"])
        self.assertEqual([f["id"] for f in body["flows"]], [flow["id"]])
        self.assertEqual([f["id"] for f in self.flows()], [flow["id"]])

    def test_validation_of_name_steps_cwd_command_and_continue(self):
        bad_names = ["", "   ", "x" * 81, 7, None]
        for name in bad_names:
            with self.subTest(name=name):
                st, body = self.create(name=name)
                self.assertEqual(st, 400, body)
                self.assertEqual(body["error"]["code"], "invalid")

        arquivo = Path(self.tmp.name) / "arquivo.txt"
        arquivo.write_text("x", encoding="utf-8")
        base_step = {"name": "Ok", "cwd": self.workdir, "command": "true"}
        bad_steps = [
            None,
            [],
            "nao-e-lista",
            [base_step] * 51,
            [{"name": "x", "cwd": self.workdir}],
            [{"name": "x", "cwd": self.workdir, "command": ""}],
            [{"name": "x", "cwd": self.workdir, "command": "   "}],
            [{"name": "x", "cwd": self.workdir, "command": "x" * 20_001}],
            [{"name": "x", "cwd": self.workdir, "command": 7}],
            [{"name": "x", "command": "true"}],
            [{"name": "x", "cwd": "relativo", "command": "true"}],
            [{"name": "x", "cwd": str(Path(self.tmp.name) / "nao-existe"),
              "command": "true"}],
            [{"name": "x", "cwd": str(arquivo), "command": "true"}],
            [{"name": "x" * 81, "cwd": self.workdir, "command": "true"}],
            [{"name": 7, "cwd": self.workdir, "command": "true"}],
            [{"name": "x", "cwd": self.workdir, "command": "true",
              "continue_on_error": "sim"}],
            ["nao-e-objeto"],
        ]
        for steps in bad_steps:
            with self.subTest(steps=steps):
                st, body = self.create(name="Ok", steps=steps)
                self.assertEqual(st, 400, body)
                self.assertEqual(body["error"]["code"], "invalid")
        self.assertEqual(self.flows(), [])

        st, data = self.create(
            name="  Valido  ",
            steps=[
                {"cwd": self.workdir, "command": "true"},
                {"name": "   ", "cwd": self.workdir, "command": "true"},
                {"name": "  Meu passo  ", "cwd": self.workdir, "command": "true",
                 "continue_on_error": True},
            ],
        )
        self.assertEqual(st, 200, data)
        flow = data["flow"]
        self.assertEqual(flow["name"], "Valido")
        self.assertEqual([s["name"] for s in flow["steps"]],
                         ["Passo 1", "Passo 2", "Meu passo"])
        self.assertTrue(flow["steps"][2]["continue_on_error"])

        st, data = self.create(name="Cinquenta", steps=[base_step] * 50)
        self.assertEqual(st, 200, data)
        self.assertEqual(len(data["flow"]["steps"]), 50)

        st, body = self.create(name="Fantasma", id="nao-existe")
        self.assertEqual(st, 404, body)
        self.assertEqual(body["error"]["code"], "not_found")

    def test_boot_never_reuses_pid_and_resets_running_to_stopped(self):
        st, data = self.create(name="Rodava")
        self.assertEqual(st, 200, data)
        running_id = data["flow"]["id"]
        st, data = self.create(name="Nunca rodou")
        self.assertEqual(st, 200, data)
        idle_id = data["flow"]["id"]

        state_file = self.state_file()
        stored = json.loads(state_file.read_text(encoding="utf-8"))
        for flow in stored["flows"]:
            if flow["id"] == running_id:
                flow["run"].update(status="running", pid=999_999,
                                   started_at=1.0, exit_code=0)
        state_file.write_text(json.dumps(stored), encoding="utf-8")

        reloaded = type(self.manager)(ApiError)
        try:
            rows = {f["id"]: f for f in reloaded.list_flows()["flows"]}
            running = rows[running_id]["run"]
            self.assertEqual(running["status"], "stopped")
            self.assertIsNone(running["pid"])
            self.assertEqual(rows[idle_id]["run"]["status"], "idle")
            self.assertIsNone(rows[idle_id]["run"]["pid"])
        finally:
            reloaded.shutdown()

    def test_migration_from_legacy_scripts_runs_only_once(self):
        home = self.home()
        home.mkdir(parents=True, exist_ok=True)
        legacy = home / "terminals.json"
        legacy.write_text(json.dumps([{
            "id": "abc12345",
            "name": "Script antigo",
            "cwd": self.workdir,
            "command": "printf 'antigo\\n'",
            "created_at": "2026-01-01T00:00:00+00:00",
            "updated_at": "2026-01-02T00:00:00+00:00",
            "running": True,
            "pid": 1234,
        }]), encoding="utf-8")

        manager_type = type(self.manager)
        migrated = manager_type(ApiError)
        try:
            flows = migrated.list_flows()["flows"]
            self.assertEqual(len(flows), 1)
            flow = flows[0]
            self.assertRegex(flow["id"], r"^[a-f0-9]{8}$")
            self.assertEqual(flow["name"], "Script antigo")
            self.assertEqual(len(flow["steps"]), 1)
            step = flow["steps"][0]
            self.assertEqual(step["name"], "Comando")
            self.assertEqual(step["cwd"], self.workdir)
            self.assertEqual(step["command"], "printf 'antigo\\n'")
            self.assertEqual(flow["created_at"], "2026-01-01T00:00:00+00:00")
            self.assertEqual(flow["run"]["status"], "idle")
            self.assertIsNone(flow["run"]["pid"])
            self.assertTrue(self.state_file().is_file())
            self.assertTrue(legacy.is_file())
        finally:
            migrated.shutdown()

        legacy.write_text(json.dumps([{
            "id": "def67890", "name": "Nao deve migrar",
            "cwd": self.workdir, "command": "true",
        }]), encoding="utf-8")
        again = manager_type(ApiError)
        try:
            names = [f["name"] for f in again.list_flows()["flows"]]
            self.assertEqual(names, ["Script antigo"])
        finally:
            again.shutdown()

    # -- start / stop / logs -------------------------------------------

    def test_start_logs_and_stop_running_process(self):
        st, data = self.create(steps=[{
            "name": "Servidor", "cwd": self.workdir,
            "command": "printf 'hello\\n'; exec sleep 30",
        }])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]

        st, data = self.start(fid)
        self.assertEqual(st, 200, data)
        running = data["flow"]["run"]
        self.assertEqual(running["status"], "running")
        self.assertIsInstance(running["pid"], int)
        self.assertEqual(running["step_id"], data["flow"]["steps"][0]["id"])
        self.assertEqual(running["step_index"], 0)
        self.assertIsInstance(running["started_at"], float)
        self.assertIsNone(running["finished_at"])
        self.assertIsNone(running["exit_code"])
        pid = running["pid"]

        logs = self.wait_for(
            "a saida hello",
            lambda: (lambda d: d if any("hello" in line for line in d["lines"]) else None)(
                self.logs(fid)[1]),
        )
        self.assertEqual(logs["id"], fid)
        self.assertEqual(logs["name"], "Teste")
        self.assertEqual(logs["status"], "running")
        self.assertTrue(logs["running"])
        self.assertEqual(logs["step_id"], data["flow"]["steps"][0]["id"])
        self.assertEqual(logs["step_index"], 0)
        self.assertIsNone(logs["exit_code"])
        self.assertGreaterEqual(logs["generation"], 1)
        self.assertEqual(logs["first"], 0)
        self.assertFalse(logs["truncated"])
        self.assertIn('▶ fluxo "Teste" iniciado', logs["lines"])
        self.assertIn("▶ passo 1/1: Servidor", logs["lines"])
        self.assertGreaterEqual(logs["next"], len(logs["lines"]))

        tail = self.logs(fid, logs["next"])[1]
        self.assertEqual(tail["lines"], [])
        self.assertFalse(tail["truncated"])
        self.assertEqual(tail["next"], logs["next"])

        far = self.logs(fid, logs["next"] + 100)[1]
        self.assertTrue(far["truncated"])
        self.assertEqual(far["lines"], [])

        st, body = self.create(name="Editar", id=fid, steps=[{
            "cwd": self.workdir, "command": "true"}])
        self.assertEqual(st, 409, body)
        self.assertEqual(body["error"]["code"], "running")

        st, body = self.start(fid)
        self.assertEqual(st, 409, body)
        self.assertEqual(body["error"]["code"], "already_running")

        st, data = self.stop(fid)
        self.assertEqual(st, 200, data)
        self.assertEqual(data["flow"]["run"]["status"], "stopped")

        row = self.wait_flow(
            fid,
            lambda f: f["run"]["status"] == "stopped" and f["run"]["pid"] is None,
        )
        self.assertEqual(row["run"]["status"], "stopped")
        self.assertIsNotNone(row["run"]["finished_at"])
        self.assertIsNotNone(row["run"]["exit_code"])
        self.wait_for("processo sair de vez", lambda: not self.alive(pid))

        logs = self.logs(fid)[1]
        self.assertIn('■ passo "Servidor" saiu com código', "\n".join(logs["lines"]))
        self.assertEqual(logs["lines"][-1], "■ fluxo interrompido")

        st, data = self.stop(fid)
        self.assertEqual(st, 200, data)
        self.assertEqual(data["flow"]["run"]["status"], "stopped")

    def test_two_flows_run_at_the_same_time_with_separate_logs(self):
        st, a = self.create(name="Fluxo A", steps=[{
            "name": "A", "cwd": self.workdir,
            "command": "printf 'AAA\\n'; exec sleep 30",
        }])
        self.assertEqual(st, 200, a)
        st, b = self.create(name="Fluxo B", steps=[{
            "name": "B", "cwd": self.workdir,
            "command": "printf 'BBB\\n'; exec sleep 30",
        }])
        self.assertEqual(st, 200, b)
        a_id, b_id = a["flow"]["id"], b["flow"]["id"]
        self.assertEqual(self.start(a_id)[0], 200)
        self.assertEqual(self.start(b_id)[0], 200)

        row_a = self.flow_row(a_id)
        row_b = self.flow_row(b_id)
        self.assertEqual(row_a["run"]["status"], "running")
        self.assertEqual(row_b["run"]["status"], "running")
        self.assertNotEqual(row_a["run"]["pid"], row_b["run"]["pid"])

        logs_a = self.wait_for(
            "saida de A",
            lambda: (lambda d: d if any("AAA" in line for line in d["lines"]) else None)(
                self.logs(a_id)[1]),
        )
        logs_b = self.wait_for(
            "saida de B",
            lambda: (lambda d: d if any("BBB" in line for line in d["lines"]) else None)(
                self.logs(b_id)[1]),
        )
        self.assertNotIn("BBB", logs_a["lines"])
        self.assertNotIn("AAA", logs_b["lines"])

        pid_a = row_a["run"]["pid"]
        pid_b = row_b["run"]["pid"]
        self.assertEqual(self.stop(a_id)[0], 200)
        self.assertEqual(self.stop(b_id)[0], 200)
        self.wait_for("A parar", lambda: not self.alive(pid_a))
        self.wait_for("B parar", lambda: not self.alive(pid_b))
        self.assertTrue(self.wait_status(a_id, "stopped"))
        self.assertTrue(self.wait_status(b_id, "stopped"))

    def test_short_command_finishes_with_success_and_logs(self):
        st, data = self.create(steps=[{
            "name": "Curto", "cwd": self.workdir, "command": "printf 'bye\\n'",
        }])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        self.assertEqual(self.start(fid)[0], 200)

        row = self.wait_status(fid, "success")
        self.assertEqual(row["run"]["exit_code"], 0)
        self.assertIsNone(row["run"]["pid"])
        self.assertIsNotNone(row["run"]["finished_at"])
        self.assertEqual(row["run"]["step_index"], 0)

        logs = self.logs(fid)[1]
        self.assertIn("bye", logs["lines"])
        self.assertEqual(logs["status"], "success")
        self.assertFalse(logs["running"])
        self.assertEqual(logs["exit_code"], 0)
        self.assertEqual(logs["lines"][-1], "✔ fluxo concluído")

    def test_three_steps_run_in_sequence(self):
        output = Path(self.tmp.name) / "sequencia.txt"
        quoted = shlex.quote(str(output))
        st, data = self.create(steps=[
            {"name": "Um", "cwd": self.workdir,
             "command": f"printf 'um\\n' >> {quoted}"},
            {"name": "Dois", "cwd": self.workdir,
             "command": f"printf 'dois\\n' >> {quoted}"},
            {"name": "Tres", "cwd": self.workdir,
             "command": f"printf 'tres\\n' >> {quoted}"},
        ])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        steps = data["flow"]["steps"]
        self.assertEqual(self.start(fid)[0], 200)

        row = self.wait_status(fid, "success")
        self.assertEqual(row["run"]["exit_code"], 0)
        self.assertEqual(row["run"]["step_id"], steps[2]["id"])
        self.assertEqual(row["run"]["step_index"], 2)
        self.assertEqual(output.read_text(encoding="utf-8"), "um\ndois\ntres\n")

        lines = self.logs(fid)[1]["lines"]
        headers = [line for line in lines if line.startswith("▶ passo ")]
        self.assertEqual(headers, [
            "▶ passo 1/3: Um", "▶ passo 2/3: Dois", "▶ passo 3/3: Tres",
        ])
        self.assertEqual(lines[-1], "✔ fluxo concluído")

    def test_failure_in_middle_stops_flow(self):
        output = Path(self.tmp.name) / "parou.txt"
        quoted = shlex.quote(str(output))
        st, data = self.create(steps=[
            {"name": "Primeiro", "cwd": self.workdir,
             "command": f"printf 'um\\n' >> {quoted}"},
            {"name": "Quebra", "cwd": self.workdir, "command": "exit 7"},
            {"name": "Nunca", "cwd": self.workdir,
             "command": f"printf 'tres\\n' >> {quoted}"},
        ])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        steps = data["flow"]["steps"]
        self.assertEqual(self.start(fid)[0], 200)

        row = self.wait_status(fid, "failed")
        self.assertEqual(row["run"]["exit_code"], 7)
        self.assertEqual(row["run"]["step_id"], steps[1]["id"])
        self.assertEqual(row["run"]["step_index"], 1)
        self.assertEqual(output.read_text(encoding="utf-8"), "um\n")

        lines = self.logs(fid)[1]["lines"]
        self.assertIn('■ passo "Quebra" saiu com código 7', lines)
        self.assertIn('✖ fluxo falhou no passo "Quebra" (código 7)', lines)
        self.assertNotIn("✔ fluxo concluído", lines)
        self.assertEqual(lines[-1], '✖ fluxo falhou no passo "Quebra" (código 7)')

    def test_continue_on_error_goes_to_next_step(self):
        output = Path(self.tmp.name) / "seguiu.txt"
        quoted = shlex.quote(str(output))
        st, data = self.create(steps=[
            {"name": "Erro", "cwd": self.workdir, "command": "exit 3",
             "continue_on_error": True},
            {"name": "Depois", "cwd": self.workdir,
             "command": f"printf 'depois\\n' >> {quoted}"},
        ])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        self.assertEqual(self.start(fid)[0], 200)

        row = self.wait_status(fid, "success")
        self.assertEqual(row["run"]["exit_code"], 0)
        self.assertEqual(row["run"]["step_index"], 1)
        self.assertEqual(output.read_text(encoding="utf-8"), "depois\n")

        lines = self.logs(fid)[1]["lines"]
        self.assertIn('■ passo "Erro" saiu com código 3', lines)
        self.assertIn("▶ passo 2/2: Depois", lines)
        self.assertEqual(lines[-1], "✔ fluxo concluído")

    def test_start_validates_all_cwds_before_executing_anything(self):
        alvo = Path(self.tmp.name) / "nao-deve-existir"
        sub = Path(self.workdir) / "some"
        sub.mkdir()
        st, data = self.create(steps=[
            {"name": "Nao roda", "cwd": self.workdir,
             "command": f"touch {shlex.quote(str(alvo))}"},
            {"name": "Pasta sumiu", "cwd": str(sub), "command": "true"},
        ])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        sub.rmdir()

        st, body = self.start(fid)
        self.assertEqual(st, 400, body)
        self.assertEqual(body["error"]["code"], "invalid_cwd")
        time.sleep(0.15)
        self.assertFalse(alvo.exists())
        self.assertEqual(self.flow_row(fid)["run"]["status"], "idle")

        self.assertEqual(self.start("nao-existe")[0], 404)
        st, body = self.call("POST", "/api/m/terminals/flows/start", {}, self.csrf())
        self.assertEqual(st, 400, body)
        self.assertEqual(self.stop("nao-existe")[0], 404)
        self.assertEqual(
            self.call("POST", "/api/m/terminals/flows/stop", {}, self.csrf())[0], 400)

    def test_delete_stops_running_flow_and_removes_log(self):
        st, data = self.create(steps=[{
            "name": "Longo", "cwd": self.workdir, "command": "exec sleep 30",
        }])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        self.assertEqual(self.start(fid)[0], 200)
        pid = self.flow_row(fid)["run"]["pid"]
        self.assertIsInstance(pid, int)
        self.assertTrue(self.log_file(fid).is_file())

        st, body = self.delete(fid)
        self.assertEqual(st, 200, body)
        self.assertTrue(body["deleted"])
        self.assertEqual(body["flows"], [])
        self.wait_for("processo do fluxo excluido sair", lambda: not self.alive(pid))
        self.assertFalse(self.log_file(fid).exists())
        self.assertEqual(self.flows(), [])
        self.assertNotIn(fid, self.state_file().read_text(encoding="utf-8"))

        st, body = self.delete(fid)
        self.assertEqual(st, 404, body)
        self.assertEqual(body["error"]["code"], "not_found")
        st, body = self.delete(None)
        self.assertEqual(st, 400, body)

    def test_logs_are_incremental_and_generation_changes_between_runs(self):
        st, data = self.create(steps=[{
            "name": "Saida", "cwd": self.workdir,
            "command": "printf 'a\\nb\\nc\\n'",
        }])
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        self.assertEqual(self.start(fid)[0], 200)
        self.wait_status(fid, "success")

        first = self.logs(fid, 0)[1]
        for text in ("a", "b", "c"):
            self.assertIn(text, first["lines"])
        self.assertEqual(first["first"], 0)
        self.assertFalse(first["truncated"])
        self.assertEqual(first["next"], len(first["lines"]))
        self.assertGreaterEqual(first["generation"], 1)
        generation = first["generation"]

        tail = self.logs(fid, first["next"])[1]
        self.assertEqual(tail["lines"], [])
        self.assertFalse(tail["truncated"])
        self.assertEqual(tail["next"], first["next"])

        below = self.logs(fid, -1)[1]
        self.assertTrue(below["truncated"])
        self.assertEqual(below["lines"], first["lines"])

        beyond = self.logs(fid, first["next"] + 50)[1]
        self.assertTrue(beyond["truncated"])
        self.assertEqual(beyond["lines"], [])

        self.assertEqual(self.start(fid)[0], 200)
        self.wait_status(fid, "success")
        second = self.logs(fid, 0)[1]
        self.assertGreater(second["generation"], generation)
        self.assertEqual(second["lines"].count("a"), 1)
        self.assertEqual(second["lines"][-1], "✔ fluxo concluído")

        lines_on_disk = self.log_file(fid).read_text(encoding="utf-8").splitlines()
        self.assertEqual(lines_on_disk.count("a"), 1)
        self.assertEqual(lines_on_disk[0], '▶ fluxo "Teste" iniciado')

    # -- permissoes / CSRF ----------------------------------------------

    def test_permissions_csrf_and_module_gate(self):
        self.assertEqual(self.core.modules["terminals"].permissions, ["terminal:run"])

        st, _ = self.call("POST", "/api/m/terminals/flows",
                          {"name": "x", "steps": [{
                              "cwd": self.workdir, "command": "true"}]})
        self.assertEqual(st, 403)
        self.assertEqual(self.call("DELETE", "/api/m/terminals/flows?id=x")[0], 403)
        self.assertEqual(self.call("POST", "/api/m/terminals/flows/start", {"id": "x"})[0], 403)
        self.assertEqual(
            self.call("PUT", "/api/units/terminals.terminals", {"on": False})[0], 403)

        st, body = self.call("PUT", "/api/units/terminals.terminals",
                             {"on": False}, self.csrf())
        self.assertEqual(st, 200, body)
        st, body = self.call("GET", "/api/m/terminals/flows")
        self.assertEqual(st, 409, body)
        self.assertEqual(json.loads(body)["error"]["code"], "disabled")
        st, body = self.call("PUT", "/api/units/terminals.terminals",
                             {"on": True}, self.csrf())
        self.assertEqual(st, 200, body)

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

    # -- 404s -----------------------------------------------------------

    def test_logs_and_unknown_ids_return_clear_errors(self):
        st, body = self.call("GET", "/api/m/terminals/flows/logs")
        self.assertEqual(st, 400, body)
        st, body = self.call("GET", "/api/m/terminals/flows/logs?id=nao-existe")
        self.assertEqual(st, 404, body)
        self.assertEqual(json.loads(body)["error"]["code"], "not_found")

        st, data = self.create()
        self.assertEqual(st, 200, data)
        fid = data["flow"]["id"]
        st, body = self.call(
            "GET", f"/api/m/terminals/flows/logs?id={fid}&after=abc")
        self.assertEqual(st, 400, body)
        st, body = self.call(
            "GET", f"/api/m/terminals/flows/logs?id={fid}&after=-2")
        self.assertEqual(st, 200, body)
        self.assertTrue(json.loads(body)["truncated"])

        self.assertEqual(self.delete("nao-existe")[0], 404)


if __name__ == "__main__":
    unittest.main()
