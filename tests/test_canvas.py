"""Testes do modulo canvas: persistencia local e validacao dos documentos.

Sem rede e sem `gh` real: o servidor roda com um FakeGh local. Cada teste usa
um EASYWORK_HOME temporario (Base) e liga a unidade canvas.board no setUp.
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

EMPTY_DOC = {
    "version": 1,
    "view": {"x": 0, "y": 0, "zoom": 1, "grid": True, "snap": False},
    "elements": [],
}


def note_element(element_id="note_001", text="oi", **extra):
    element = {"id": element_id, "type": "note", "data": {"text": text}}
    element.update(extra)
    return element


class CanvasTests(Base):
    def setUp(self):
        super().setUp()
        self.servers = []
        self.core, self.srv, self.port = self.new_server()
        st, body = self.call(
            "PUT", "/api/units/canvas.board", {"on": True}, self.csrf()
        )
        self.assertEqual(st, 200, body)

    def tearDown(self):
        for srv in self.servers:
            try:
                srv.shutdown()
                srv.server_close()
            except Exception:
                pass
        super().tearDown()

    # -- infraestrutura --------------------------------------------------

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

    def home(self):
        return Path(os.environ["EASYWORK_HOME"])

    def create(self, title=None, port=None):
        body = {} if title is None else {"title": title}
        st, raw = self.call("POST", "/api/m/canvas/create", body, self.csrf(), port=port)
        self.assertEqual(st, 200, raw)
        return json.loads(raw)

    def list_canvases(self, port=None):
        return self.call("GET", "/api/m/canvas/list", port=port)

    def get_doc(self, canvas_id, port=None):
        quoted = urllib.parse.quote(canvas_id)
        return self.call("GET", f"/api/m/canvas/doc?id={quoted}", port=port)

    def put_doc(self, canvas_id, doc, title=None, port=None):
        body = {"id": canvas_id, "doc": doc}
        if title is not None:
            body["title"] = title
        return self.call("PUT", "/api/m/canvas/doc", body, self.csrf(), port=port)

    def delete_doc(self, canvas_id):
        quoted = urllib.parse.quote(canvas_id)
        return self.call(
            "DELETE", f"/api/m/canvas/doc?id={quoted}", None, self.csrf()
        )

    # -- rota desligada --------------------------------------------------

    def test_disabled_submodule_blocks_api_and_static(self):
        st, body = self.call("PUT", "/api/units/canvas.board", {"on": False}, self.csrf())
        self.assertEqual(st, 200, body)

        st, body = self.call("GET", "/api/m/canvas/list")
        self.assertEqual(st, 409)
        self.assertEqual(json.loads(body)["error"]["code"], "disabled")

        self.assertEqual(self.call("GET", "/modules/canvas/ui/main.js")[0], 404)
        self.assertEqual(
            self.call("GET", "/modules/canvas/ui/qualquer.js")[0], 404
        )

    # -- CRUD ------------------------------------------------------------

    def test_create_list_get_delete(self):
        first = self.create("Notas")
        self.assertEqual(
            set(first), {"id", "title", "created_at", "updated_at", "doc"}
        )
        self.assertRegex(first["id"], r"^[a-z0-9]{16}$")
        self.assertEqual(first["title"], "Notas")
        self.assertEqual(first["created_at"], first["updated_at"])
        self.assertEqual(first["doc"], EMPTY_DOC)
        datetime.fromisoformat(first["created_at"])

        default = self.create()
        self.assertEqual(default["title"], "Novo canvas")
        self.assertNotEqual(default["id"], first["id"])

        st, raw = self.get_doc(first["id"])
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw), first)

        st, raw = self.list_canvases()
        self.assertEqual(st, 200, raw)
        listed = json.loads(raw)["canvases"]
        self.assertEqual({c["id"] for c in listed}, {first["id"], default["id"]})

        doc = {
            "version": 1,
            "view": {},
            "elements": [note_element(text="Primeiro texto")],
        }
        st, raw = self.put_doc(first["id"], doc)
        self.assertEqual(st, 200, raw)
        updated = json.loads(raw)
        self.assertEqual(updated["title"], "Notas")
        self.assertEqual(updated["created_at"], first["created_at"])
        self.assertEqual(updated["doc"]["elements"][0]["data"], {"text": "Primeiro texto"})

        st, raw = self.list_canvases()
        listed = json.loads(raw)["canvases"]
        self.assertEqual(listed[0]["id"], first["id"])
        self.assertEqual(listed[0]["title"], "Notas")
        self.assertEqual(listed[0]["element_count"], 1)
        self.assertEqual(listed[0]["preview"], "Primeiro texto")
        self.assertEqual(listed[1]["preview"], "")

        st, raw = self.delete_doc(default["id"])
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw), {"ok": True, "deleted": default["id"]})
        self.assertEqual(self.get_doc(default["id"])[0], 404)
        self.assertEqual(self.delete_doc(default["id"])[0], 404)

        st, raw = self.list_canvases()
        self.assertEqual([c["id"] for c in json.loads(raw)["canvases"]], [first["id"]])

    def test_put_returns_canonical_doc(self):
        canvas = self.create("Canonico")
        doc = {
            "version": 1,
            "extra": "descartado",
            "view": {"x": 10, "y": -5, "zoom": 1.5, "grid": False,
                     "snap": True, "lixo": True},
            "elements": [
                {"id": "note_001", "type": "note", "x": 1, "y": 2, "w": 300,
                 "h": 200, "z": 3, "color": "#AABBCC", "title": "Nota",
                 "locked": True, "data": {"text": "oi", "extra": 1}, "extra": 2},
                {"id": "text_001", "type": "text", "x": 0, "y": 0,
                 "data": {"text": "Titulo"}},
                {"id": "frame_001", "type": "frame", "data": {"x": 1}},
                {"id": "kanban01", "type": "kanban", "data": {"columns": [
                    {"id": "col_0001", "title": "A fazer",
                     "cards": [{"id": "card_001", "text": "um"}]}]}},
                {"id": "sheet_001", "type": "sheet", "data": {
                    "cols": 2, "rows": 2,
                    "cells": {"0,0": "a", "1,1": "b", "5,5": "fora"}}},
            ],
        }
        st, raw = self.put_doc(canvas["id"], doc, title="  Renomeado  ")
        self.assertEqual(st, 200, raw)
        saved = json.loads(raw)
        self.assertEqual(saved["title"], "Renomeado")

        canon = saved["doc"]
        self.assertEqual(set(canon), {"version", "view", "elements"})
        self.assertEqual(canon["version"], 1)
        self.assertEqual(
            canon["view"], {"x": 10, "y": -5, "zoom": 1.5, "grid": False, "snap": True}
        )

        note, text_el, frame, kanban, sheet = canon["elements"]

        self.assertEqual(set(note), {
            "id", "type", "x", "y", "w", "h", "z", "color", "title", "locked", "data",
        })
        self.assertEqual(note["data"], {"text": "oi"})
        self.assertEqual(note["color"], "#aabbcc")
        self.assertEqual((note["x"], note["y"], note["w"], note["h"], note["z"]),
                         (1, 2, 300, 200, 3))
        self.assertTrue(note["locked"])

        self.assertEqual(text_el["data"], {"text": "Titulo", "size": "body"})
        self.assertEqual(
            (text_el["w"], text_el["h"], text_el["z"], text_el["color"],
             text_el["title"], text_el["locked"]),
            (320, 200, 0, "#ffffff", "", False),
        )
        self.assertEqual(frame["data"], {})
        self.assertEqual(kanban["data"], {"columns": [
            {"id": "col_0001", "title": "A fazer",
             "cards": [{"id": "card_001", "text": "um"}]}]})
        self.assertEqual(sheet["data"], {
            "cols": 2, "rows": 2, "header": True,
            "cells": {"0,0": "a", "1,1": "b"},
        })

        st, raw = self.get_doc(canvas["id"])
        self.assertEqual(json.loads(raw), saved)

        # documento vazio valido: tudo cai nos defaults
        st, raw = self.put_doc(canvas["id"], {})
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw)["doc"], EMPTY_DOC)

    def test_create_validates_title_and_generates_id(self):
        for title in ("", "   ", "x" * 81, 123, None):
            with self.subTest(title=title):
                st, raw = self.call(
                    "POST", "/api/m/canvas/create", {"title": title}, self.csrf()
                )
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        st, raw = self.call(
            "POST", "/api/m/canvas/create", {"title": "  Espacos  "}, self.csrf()
        )
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw)["title"], "Espacos")

        # id enviado pelo cliente e ignorado: o servidor sempre gera o seu
        st, raw = self.call(
            "POST", "/api/m/canvas/create",
            {"id": "deadbeefdeadbeef", "title": "Cliente"},
            self.csrf(),
        )
        self.assertEqual(st, 200, raw)
        self.assertNotEqual(json.loads(raw)["id"], "deadbeefdeadbeef")

    # -- validacao -------------------------------------------------------

    def test_doc_validation(self):
        canvas = self.create()
        canvas_id = canvas["id"]

        def element(**overrides):
            base = {"id": "elem_001", "type": "note", "x": 0, "y": 0, "w": 300,
                    "h": 200, "z": 1, "color": "#ffffff", "title": "",
                    "locked": False, "data": {"text": ""}}
            base.update(overrides)
            return base

        def doc(elements=None, **view):
            base_view = {"x": 0, "y": 0, "zoom": 1, "grid": True, "snap": False}
            base_view.update(view)
            return {"version": 1, "view": base_view, "elements": elements or []}

        bad_docs = [
            (None, "doc nulo"),
            ([], "doc em lista"),
            ({"version": 2, "elements": []}, "versao"),
            ({"view": "x", "elements": []}, "visao"),
            (doc(elements=[element(type="video")]), "tipo"),
            (doc(elements=[{"type": "note"}]), "sem id"),
            (doc(elements=[element(id="abc")]), "id curto"),
            (doc(elements=[element(id="a" * 41)]), "id longo"),
            (doc(elements=[element(x=1_000_001)]), "x"),
            (doc(elements=[element(y=-1_000_001)]), "y"),
            (doc(elements=[element(w=119)]), "w"),
            (doc(elements=[element(h=4001)]), "h"),
            (doc(elements=[element(z=-1)]), "z negativo"),
            (doc(elements=[element(z=True)]), "z booleano"),
            (doc(elements=[element(color="#fff")]), "cor"),
            (doc(elements=[element(data=["x"])]), "data"),
            (doc(elements=[element(data={"text": "x" * 20_001})]), "texto grande"),
            (doc(elements=[{"id": "text_001", "type": "text",
                            "data": {"text": "x", "size": "gigante"}}]), "size"),
            (doc(zoom=0.1), "zoom baixo"),
            (doc(zoom=2.6), "zoom alto"),
            (doc(x=1_000_001), "view x"),
            (doc(grid="sim"), "grid"),
            (doc(elements=[element(type="sheet", data={"cols": 31})]), "cols"),
            (doc(elements=[element(type="sheet", data={"rows": 301})]), "rows"),
            (doc(elements=[element(type="sheet",
                                   data={"cells": {"a,b": "x"}})]), "chave celula"),
            (doc(elements=[element(type="sheet",
                                   data={"cells": {"1": "x"}})]), "chave celula 2"),
            (doc(elements=[element(type="sheet", data={"cells": {
                f"{i // 6},{i % 6}": "x" for i in range(4_001)}})]), "celulas"),
            (doc(elements=[element(type="kanban", data={"columns": [
                {"id": f"col_{i:04d}"} for i in range(9)]})]), "colunas"),
            (doc(elements=[element(type="kanban", data={"columns": [
                {"id": "col_0001", "cards": [
                    {"id": f"card{i:04d}"} for i in range(61)]}]})]),
             "cartoes por coluna"),
            (doc(elements=[element(type="kanban", data={"columns": [
                {"id": f"col_{i:04d}", "cards": [
                    {"id": f"card_{i}_{j:03d}"} for j in range(41)]}
                for i in range(6)]})]), "cartoes no total"),
            (doc(elements=[
                {"id": f"e{i:07d}", "type": "note"} for i in range(1001)]),
             "elementos demais"),
        ]
        for bad_doc, label in bad_docs:
            with self.subTest(label=label):
                st, raw = self.put_doc(canvas_id, bad_doc)
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        # PUT sem doc e PUT com doc ausente nao gravam nada
        st, raw = self.call(
            "PUT", "/api/m/canvas/doc", {"id": canvas_id}, self.csrf()
        )
        self.assertEqual(st, 400, raw)
        self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        st, raw = self.get_doc(canvas_id)
        self.assertEqual(json.loads(raw)["doc"], EMPTY_DOC)

        # doc inexistente (id valido) responde 404
        st, raw = self.put_doc("deadbeefdeadbeef", EMPTY_DOC)
        self.assertEqual(st, 404)
        self.assertEqual(json.loads(raw)["error"]["code"], "not_found")

    def test_draw_and_shape_elements(self):
        canvas = self.create()
        canvas_id = canvas["id"]

        def doc(*elements):
            return {"version": 1, "elements": list(elements)}

        def draw(**data):
            base = {"points": [[0, 0], [10.04, 5.06, 0.555], [20, 2]]}
            base.update(data)
            return {"id": "draw_001", "type": "draw", "x": 10, "y": 20,
                    "w": 20, "h": 6, "color": "#7C93FF", "data": base}

        def shape(**data):
            base = {"kind": "rect"}
            base.update(data)
            return {"id": "shape_01", "type": "shape", "x": -5, "y": 0,
                    "w": 1, "h": 40, "data": base}

        st, raw = self.put_doc(canvas_id, doc(
            draw(size="xl", dash="dotted", opacity=0.5),
            shape(fill="semi", dash="dashed"),
            {"id": "arrow_01", "type": "shape", "w": 100, "h": 1,
             "data": {"kind": "arrow", "points": [[0, 0.04], [100, 1]],
                      "fill": "solid"}},
        ))
        self.assertEqual(st, 200, raw)
        elements = json.loads(raw)["doc"]["elements"]
        self.assertEqual(elements[0]["data"], {
            "points": [[0.0, 0.0], [10.0, 5.1, 0.56], [20.0, 2.0]],
            "size": "xl", "dash": "dotted", "opacity": 0.5,
        })
        self.assertEqual(elements[0]["color"], "#7c93ff")
        self.assertEqual(elements[1]["data"], {
            "kind": "rect", "fill": "semi", "dash": "dashed",
            "size": "m", "opacity": 1.0,
        })
        self.assertEqual(elements[1]["w"], 1)
        # linha/seta guarda dois pontos e nao tem preenchimento
        self.assertEqual(elements[2]["data"], {
            "kind": "arrow", "points": [[0.0, 0.0], [100.0, 1.0]],
            "size": "m", "dash": "solid", "opacity": 1.0,
        })

        # tracos longos ate o limite passam; acima dele nao
        many = [[i % 100, i % 50] for i in range(5_000)]
        st, raw = self.put_doc(canvas_id, doc(draw(points=many)))
        self.assertEqual(st, 200, raw)

        bad = [
            (draw(points=many + [[1, 1]]), "pontos demais"),
            (draw(points=[]), "sem pontos"),
            (draw(points="0,0"), "pontos em texto"),
            ({"id": "draw_001", "type": "draw", "data": {}}, "pontos ausentes"),
            (draw(points=[["1", 2]]), "ponto nao numerico"),
            (draw(points=[[True, 2]]), "ponto booleano"),
            (draw(points=[[1]]), "ponto curto"),
            (draw(points=[[1, 2, 0.5, 9]]), "ponto longo"),
            (draw(points=[[-1, 2]]), "ponto negativo"),
            (draw(points=[[1, 20_001]]), "ponto longe"),
            (draw(points=[[1, 2, 1.5]]), "pressao"),
            (draw(points=[[float("nan"), 2]]), "nan"),
            (draw(size="xxl"), "espessura"),
            (draw(opacity=0), "opacidade baixa"),
            (draw(opacity=1.5), "opacidade alta"),
            (draw(dash="wavy"), "traco"),
            (shape(kind="star"), "forma"),
            (shape(kind=None), "forma ausente"),
            (shape(fill="pattern"), "preenchimento"),
            (shape(kind="line"), "linha sem pontos"),
            (shape(kind="arrow", points=[[0, 0], [1, 1], [2, 2]]), "seta com 3 pontos"),
            (shape(kind="line", points=[[0, 0, 0.5], [1, 1]]), "linha com pressao"),
            (dict(shape(), w=0), "largura zero"),
            (dict(shape(), h=20_001), "altura grande"),
        ]
        for element, label in bad:
            with self.subTest(label=label):
                st, raw = self.put_doc(canvas_id, doc(element))
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        # documentos antigos (so elementos de bloco) continuam validos
        st, raw = self.put_doc(canvas_id, doc(note_element()))
        self.assertEqual(st, 200, raw)

    def test_ext_elements_validate_and_roundtrip(self):
        canvas = self.create("Extensões")
        canvas_id = canvas["id"]

        def ext(**overrides):
            element = {
                "id": "ext_0001", "type": "ext", "x": 10, "y": 20,
                "w": 420, "h": 320, "z": 2, "color": "#3CCF91",
                "title": "Terminal", "locked": False,
                "data": {"kind": "terminal", "payload": {
                    "cwd": "/tmp", "command": "ls -la", "session": None,
                    "retries": 3, "enabled": True, "ratio": 0.5,
                }},
            }
            element.update(overrides)
            return element

        def doc(*elements):
            return {"version": 1, "elements": list(elements)}

        st, raw = self.put_doc(canvas_id, doc(ext()))
        self.assertEqual(st, 200, raw)
        saved = json.loads(raw)
        element = saved["doc"]["elements"][0]
        self.assertEqual(element["type"], "ext")
        self.assertEqual(element["color"], "#3ccf91")
        self.assertEqual(element["w"], 420)
        self.assertEqual(element["h"], 320)
        self.assertEqual(element["data"]["kind"], "terminal")
        self.assertEqual(element["data"]["payload"], {
            "cwd": "/tmp", "command": "ls -la", "session": None,
            "retries": 3, "enabled": True, "ratio": 0.5,
        })

        st, raw = self.get_doc(canvas_id)
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw), saved)

        # payload ausente vira {}; tamanho padrao do bloco de extensao
        st, raw = self.put_doc(canvas_id, doc({
            "id": "ext_0002", "type": "ext",
            "data": {"kind": "terminal"},
        }))
        self.assertEqual(st, 200, raw)
        minimal = json.loads(raw)["doc"]["elements"][0]
        self.assertEqual(minimal["data"], {"kind": "terminal", "payload": {}})
        self.assertEqual((minimal["w"], minimal["h"]), (420, 320))

        # texto no limite exato ainda passa
        st, raw = self.put_doc(canvas_id, doc(ext(data={
            "kind": "terminal", "payload": {"big": "x" * 8_000},
        })))
        self.assertEqual(st, 200, raw)

        bad_kinds = [
            {"payload": {}},                       # ausente
            {"kind": None, "payload": {}},          # nao texto
            {"kind": 7, "payload": {}},
            {"kind": "T", "payload": {}},           # maiuscula
            {"kind": "t", "payload": {}},           # curto
            {"kind": "1terminal", "payload": {}},   # comeca com numero
            {"kind": "terminal_1", "payload": {}},  # sublinhado
            {"kind": "terminal\n", "payload": {}},  # quebra de linha
            {"kind": "a" * 32, "payload": {}},      # longo
        ]
        for data in bad_kinds:
            with self.subTest(kind=data):
                st, raw = self.put_doc(canvas_id, doc(ext(data=data)))
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        bad_payloads = [
            ({"kind": "terminal", "payload": []}, "lista"),
            ({"kind": "terminal", "payload": "x"}, "texto"),
            ({"kind": "terminal", "payload": 3}, "numero"),
            ({"kind": "terminal", "payload": None}, "nulo"),
            ({"kind": "terminal", "payload": {"a": {"b": 1}}}, "dict aninhado"),
            ({"kind": "terminal", "payload": {"a": [1, 2]}}, "lista aninhada"),
            ({"kind": "terminal", "payload": {"a": "x" * 8_001}}, "texto grande"),
            ({"kind": "terminal", "payload": {"a": float("nan")}}, "nan"),
            ({"kind": "terminal", "payload": {"a": float("inf")}}, "infinito"),
            ({"kind": "terminal", "payload": {f"k{i}": "x" for i in range(61)}},
             "chaves demais"),
            ({"kind": "terminal", "payload": {f"k{i}": "x" * 400 for i in range(60)}},
             "json grande"),
        ]
        for data, label in bad_payloads:
            with self.subTest(label=label):
                st, raw = self.put_doc(canvas_id, doc(ext(data=data)))
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        # kind/payload sao exclusivos do ext (shape mantem o proprio kind)
        foreign = [
            {"id": "note_001", "type": "note", "data": {"text": "x", "kind": "terminal"}},
            {"id": "note_002", "type": "note", "data": {"text": "x", "payload": {}}},
            {"id": "text_001", "type": "text", "data": {"text": "x", "kind": "terminal"}},
            {"id": "sheet_001", "type": "sheet", "data": {"cols": 2, "rows": 2, "kind": "terminal"}},
            {"id": "frame_01", "type": "frame", "data": {"payload": {}}},
            {"id": "draw_001", "type": "draw", "data": {"points": [[0, 0]], "payload": {}}},
            {"id": "shape_01", "type": "shape", "data": {"kind": "rect", "payload": {}}},
        ]
        for element in foreign:
            with self.subTest(element=element["id"]):
                st, raw = self.put_doc(canvas_id, doc(element))
                self.assertEqual(st, 400, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "invalid")

        # duplicar um canvas nao compartilha a sessao viva do bloco
        st, raw = self.put_doc(canvas_id, doc(ext(data={
            "kind": "terminal",
            "payload": {"cwd": "/tmp", "session": "viva", "command": "ls"},
        })))
        self.assertEqual(st, 200, raw)
        original = json.loads(raw)
        st, raw = self.call(
            "POST", "/api/m/canvas/duplicate", {"id": canvas_id}, self.csrf()
        )
        self.assertEqual(st, 200, raw)
        duplicated = json.loads(raw)["doc"]["elements"][0]
        self.assertNotEqual(duplicated["id"], original["doc"]["elements"][0]["id"])
        self.assertEqual(duplicated["data"]["payload"], {
            "cwd": "/tmp", "session": None, "command": "ls",
        })

    def test_malicious_canvas_ids_never_touch_disk(self):
        for bad_id in ("../x", "abc", "A" * 16, "a" * 33,
                       "../../etc/passwd", "deadbeef/../x"):
            with self.subTest(canvas_id=bad_id):
                st, raw = self.get_doc(bad_id)
                self.assertEqual(st, 404, raw)
                self.assertEqual(json.loads(raw)["error"]["code"], "not_found")

                st, raw = self.put_doc(bad_id, EMPTY_DOC)
                self.assertEqual(st, 404, raw)

                st, raw = self.delete_doc(bad_id)
                self.assertEqual(st, 404, raw)

                st, raw = self.call(
                    "POST", "/api/m/canvas/duplicate", {"id": bad_id}, self.csrf()
                )
                self.assertEqual(st, 404, raw)

        canvas_dir = self.home() / "canvas"
        self.assertEqual(list(canvas_dir.glob("*")) if canvas_dir.exists() else [], [])

    def test_oversized_doc_returns_413(self):
        canvas = self.create()
        text = "a" * 20_000
        elements = [
            {"id": f"note{i:04d}", "type": "note", "data": {"text": text}}
            for i in range(80)
        ]
        st, raw = self.put_doc(canvas["id"], {"version": 1, "elements": elements})
        self.assertEqual(st, 413, raw)
        self.assertEqual(json.loads(raw)["error"]["code"], "too_large")

        st, raw = self.get_doc(canvas["id"])
        self.assertEqual(json.loads(raw)["doc"], EMPTY_DOC)

    # -- duplicar --------------------------------------------------------

    def test_duplicate_regenerates_element_ids(self):
        canvas = self.create("Original")
        doc = {
            "version": 1,
            "view": {"zoom": 1.25},
            "elements": [
                note_element("note_001", "oi"),
                {"id": "kanban01", "type": "kanban", "data": {"columns": [
                    {"id": "col_0001", "title": "A",
                     "cards": [{"id": "card_001", "text": "um"}]}]}},
            ],
        }
        st, raw = self.put_doc(canvas["id"], doc)
        self.assertEqual(st, 200, raw)
        original = json.loads(raw)

        st, raw = self.call(
            "POST", "/api/m/canvas/duplicate", {"id": canvas["id"]}, self.csrf()
        )
        self.assertEqual(st, 200, raw)
        dup = json.loads(raw)
        self.assertNotEqual(dup["id"], canvas["id"])
        self.assertRegex(dup["id"], r"^[a-z0-9]{8,32}$")
        self.assertEqual(dup["title"], "Original (copia)")
        self.assertEqual(dup["doc"]["view"], original["doc"]["view"])

        new_note, new_kanban = dup["doc"]["elements"]
        old_note, old_kanban = original["doc"]["elements"]
        self.assertNotEqual(new_note["id"], old_note["id"])
        self.assertEqual(new_note["data"], old_note["data"])
        self.assertNotEqual(new_kanban["id"], old_kanban["id"])
        new_column = new_kanban["data"]["columns"][0]
        old_column = old_kanban["data"]["columns"][0]
        self.assertNotEqual(new_column["id"], old_column["id"])
        self.assertNotEqual(new_column["cards"][0]["id"], old_column["cards"][0]["id"])
        self.assertEqual(new_column["cards"][0]["text"], "um")

        # o original continua intacto no disco
        st, raw = self.get_doc(canvas["id"])
        self.assertEqual(json.loads(raw), original)

        # titulo longo e truncado em 80 ao duplicar
        long_canvas = self.create("x" * 80)
        st, raw = self.call(
            "POST", "/api/m/canvas/duplicate", {"id": long_canvas["id"]}, self.csrf()
        )
        self.assertEqual(st, 200, raw)
        self.assertEqual(len(json.loads(raw)["title"]), 80)

        for body in ({"id": "deadbeefdeadbeef"}, {"id": "abc"}, {}):
            with self.subTest(body=body):
                st, raw = self.call("POST", "/api/m/canvas/duplicate", body, self.csrf())
                self.assertEqual(st, 404, raw)

    # -- persistencia ----------------------------------------------------

    def test_persistence_reload_and_corrupt_files(self):
        canvas = self.create("Persistente")
        canvas_id = canvas["id"]
        doc = {
            "version": 1,
            "view": {},
            "elements": [
                note_element(text="fica no disco"),
                {"id": "sheet_001", "type": "sheet", "data": {
                    "cols": 2, "rows": 2, "cells": {"0,0": "a"}}},
            ],
        }
        st, raw = self.put_doc(canvas_id, doc)
        self.assertEqual(st, 200, raw)
        saved = json.loads(raw)

        path = self.home() / "canvas" / f"{canvas_id}.json"
        self.assertTrue(path.is_file())
        stored = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(stored["id"], canvas_id)
        self.assertEqual(stored["title"], "Persistente")
        self.assertEqual(stored["doc"], saved["doc"])
        if os.name == "posix":
            self.assertEqual(stat.S_IMODE(path.parent.stat().st_mode), 0o700)
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(list(path.parent.glob(".*.tmp")), [])

        # novo Core + servidor sobre o mesmo EASYWORK_HOME
        _core, _srv, port = self.new_server()
        st, raw = self.get_doc(canvas_id, port=port)
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw), saved)

        # arquivo corrompido: ignorado no /list e 404 no /doc
        corrupt = path.parent / "deadbeefdeadbeef.json"
        corrupt.write_text("{ isso nao e json", encoding="utf-8")
        wrong_shape = path.parent / "badc0ffebadc0ffe.json"
        wrong_shape.write_text(json.dumps({"doc": []}), encoding="utf-8")

        self.assertEqual(self.get_doc("deadbeefdeadbeef")[0], 404)
        self.assertEqual(self.get_doc("badc0ffebadc0ffe")[0], 404)

        st, raw = self.list_canvases(port=port)
        self.assertEqual(st, 200, raw)
        self.assertEqual(
            [c["id"] for c in json.loads(raw)["canvases"]], [canvas_id]
        )

    def test_delete_removes_file(self):
        canvas = self.create()
        path = self.home() / "canvas" / f"{canvas['id']}.json"
        self.assertTrue(path.is_file())

        st, raw = self.delete_doc(canvas["id"])
        self.assertEqual(st, 200, raw)
        self.assertEqual(json.loads(raw), {"ok": True, "deleted": canvas["id"]})
        self.assertFalse(path.exists())
        self.assertEqual(self.get_doc(canvas["id"])[0], 404)

    def test_list_limit_is_200(self):
        directory = self.home() / "canvas"
        directory.mkdir(parents=True, exist_ok=True)
        for i in range(205):
            canvas_id = f"{i:016x}"
            record = {
                "id": canvas_id,
                "title": f"C{i}",
                "created_at": "2026-01-01T00:00:00+00:00",
                "updated_at": f"2026-01-01T00:00:00.{i:06d}+00:00",
                "doc": EMPTY_DOC,
            }
            (directory / f"{canvas_id}.json").write_text(
                json.dumps(record), encoding="utf-8"
            )

        st, raw = self.list_canvases()
        self.assertEqual(st, 200, raw)
        canvases = json.loads(raw)["canvases"]
        self.assertEqual(len(canvases), 200)
        self.assertEqual(canvases[0]["id"], f"{204:016x}")

    # -- limite de corpo -------------------------------------------------

    def test_module_api_accepts_large_body_but_core_still_limits(self):
        canvas = self.create()
        text = "a" * 20_000
        elements = [
            {"id": f"note{i:04d}", "type": "note", "x": i * 10, "y": 0,
             "data": {"text": text}}
            for i in range(16)
        ]
        doc = {"version": 1, "view": {}, "elements": elements}
        self.assertGreater(len(json.dumps(doc).encode()), 64_000 * 4)

        st, raw = self.put_doc(canvas["id"], doc)
        self.assertEqual(st, 200, raw)
        saved = json.loads(raw)
        self.assertEqual(len(saved["doc"]["elements"]), 16)
        self.assertEqual(saved["doc"]["elements"][0]["data"]["text"], text)

        # rota do nucleo continua com o limite de 64 KB
        st, raw = self.call(
            "PUT", "/api/modules/canvas/config", {"x": "a" * 200_000}, self.csrf()
        )
        self.assertEqual(st, 413, raw)
        self.assertEqual(json.loads(raw)["error"]["code"], "too_large")


if __name__ == "__main__":
    unittest.main()
