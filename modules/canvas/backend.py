"""Backend do modulo canvas: quadros livres salvos localmente.

Rotas (todas sob /api/m/canvas, submodulo "board"):
- GET    /list                 lista os canvases (mais recentes primeiro)
- POST   /create               cria um canvas vazio
- GET    /doc?id=...           le um canvas
- PUT    /doc                  grava o canvas com o documento normalizado
- POST   /duplicate            duplica um canvas com ids novos
- DELETE /doc?id=...           remove um canvas

Persistencia:
- ~/.easywork/canvas/<id>.json  (diretorio 0700, arquivo 0600)

As escritas sao atomicas (tmp + os.replace) e a leitura tolera arquivos
corrompidos: eles sao ignorados no /list e respondem 404 no /doc. Os ids de
canvas sao gerados pelo servidor (secrets.token_hex(8)) e validados por regex;
nunca vem do cliente.
"""

from __future__ import annotations

import copy
import json
import math
import os
import re
import secrets
import tempfile
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from easywork.app import Route

try:  # caminho oficial do nucleo; fallback para versoes antigas
    from easywork import paths as _paths
except ImportError:  # pragma: no cover - apenas compatibilidade
    _paths = None

CANVAS_ID_RE = re.compile(r"^[a-z0-9]{8,32}$")
ELEMENT_ID_RE = re.compile(r"^[A-Za-z0-9_-]{6,40}$")
HEX_COLOR_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
CELL_KEY_RE = re.compile(r"^\d+,\d+$")

ELEMENT_TYPES = ("note", "text", "kanban", "sheet", "frame", "draw", "shape", "ext")
DRAWN_TYPES = ("draw", "shape")
EXT_KIND_RE = re.compile(r"^[a-z][a-z0-9-]{1,30}\Z")
SHAPE_KINDS = ("rect", "ellipse", "diamond", "line", "arrow")
LINE_KINDS = ("line", "arrow")
STROKE_SIZES = ("s", "m", "l", "xl")
FILL_STYLES = ("none", "semi", "solid")
DASH_STYLES = ("solid", "dashed", "dotted")

DEFAULT_TITLE = "Novo canvas"
MAX_TITLE = 80
MAX_ELEMENTS = 1000
MAX_DRAW_POINTS = 5_000
DRAWN_SIZE_MAX = 20_000  # caixa de tracos/formas: 1..20000 (coordenadas locais)
OPACITY_MIN = 0.1
MAX_ELEMENT_TEXT = 20_000
MAX_CARD_TEXT = 2_000
MAX_COLUMN_TITLE = 80
MAX_CELL_TEXT = 400
MAX_COLUMNS = 8
MAX_CARDS_PER_COLUMN = 60
MAX_CARDS = 240
MAX_COLS = 30
MAX_ROWS = 300
MAX_CELLS = 4_000
MAX_EXT_KEYS = 60
MAX_EXT_STRING = 8_000
MAX_EXT_JSON = 20_000
MAX_CANVASES = 200
PREVIEW_CHARS = 120
MAX_DOC_BYTES = 1_572_864  # 1.5 MiB

COORD_LIMIT = 1_000_000
ZOOM_MIN = 0.2
ZOOM_MAX = 2.5
Z_MAX = 100_000

_LOCK = threading.RLock()
_MISSING = object()


def _home() -> Path:
    """Casa do EasyWork, respeitando EASYWORK_HOME quando o nucleo existe."""
    if _paths is not None:
        return _paths.home()
    return Path(os.environ.get("EASYWORK_HOME", Path.home() / ".easywork"))


def _canvas_dir() -> Path:
    return _home() / "canvas"


def _canvas_path(canvas_id: str) -> Path:
    return _canvas_dir() / f"{canvas_id}.json"


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _empty_doc() -> dict[str, Any]:
    return {
        "version": 1,
        "view": {"x": 0, "y": 0, "zoom": 1, "grid": True, "snap": False},
        "elements": [],
    }


def _fresh_id(used: set[str]) -> str:
    while True:
        value = secrets.token_hex(8)
        if value not in used:
            used.add(value)
            return value


def _read_canvas(canvas_id: str) -> dict[str, Any] | None:
    """Le um canvas do disco; arquivo ausente/corrompido devolve None."""
    path = _canvas_path(canvas_id)
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(raw, dict) or not isinstance(raw.get("doc"), dict):
        return None
    title = raw.get("title")
    created = raw.get("created_at")
    updated = raw.get("updated_at")
    return {
        "id": canvas_id,
        "title": title if isinstance(title, str) else "",
        "created_at": created if isinstance(created, str) else "",
        "updated_at": updated if isinstance(updated, str) else "",
        "doc": raw["doc"],
    }


def _write_canvas(record: dict[str, Any]) -> None:
    directory = _canvas_dir()
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        os.chmod(directory, 0o700)
    except OSError:
        pass

    path = _canvas_path(record["id"])
    fd, tmp = tempfile.mkstemp(
        dir=str(directory), prefix=f".{record['id']}.", suffix=".tmp", text=True
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(record, fh, ensure_ascii=False, indent=2, sort_keys=True)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _summarize(record: dict[str, Any]) -> dict[str, Any]:
    elements = record["doc"].get("elements")
    if not isinstance(elements, list):
        elements = []
    preview = ""
    for element in elements:
        if not isinstance(element, dict) or element.get("type") not in ("note", "text"):
            continue
        data = element.get("data")
        text = data.get("text") if isinstance(data, dict) else None
        if isinstance(text, str) and text.strip():
            preview = text.strip()[:PREVIEW_CHARS]
            break
    return {
        "id": record["id"],
        "title": record["title"],
        "updated_at": record["updated_at"],
        "element_count": len(elements),
        "preview": preview,
    }


def _copy_doc(doc: dict[str, Any]) -> dict[str, Any]:
    """Copia profunda do documento com ids de elementos regenerados."""
    clone = copy.deepcopy(doc)
    elements = clone.get("elements")
    if not isinstance(elements, list):
        return clone
    used: set[str] = set()
    for element in elements:
        if not isinstance(element, dict):
            continue
        element["id"] = _fresh_id(used)
        data = element.get("data")
        if not isinstance(data, dict):
            continue
        if element.get("type") == "ext":
            # Uma copia nunca deve compartilhar a sessao viva da extensao.
            payload = data.get("payload")
            if isinstance(payload, dict) and "session" in payload:
                payload["session"] = None
            continue
        if element.get("type") != "kanban":
            continue
        columns = data.get("columns")
        if not isinstance(columns, list):
            continue
        for column in columns:
            if not isinstance(column, dict):
                continue
            column["id"] = _fresh_id(used)
            cards = column.get("cards")
            if not isinstance(cards, list):
                continue
            for card in cards:
                if isinstance(card, dict):
                    card["id"] = _fresh_id(used)
    return clone


def register(ctx):
    def bad(message: str) -> None:
        raise ctx.ApiError(400, "invalid", message)

    def not_found() -> None:
        raise ctx.ApiError(404, "not_found", "Canvas inexistente")

    def clean_id(value: Any) -> str:
        if not isinstance(value, str) or not CANVAS_ID_RE.match(value):
            not_found()
        return value

    def num(value: Any, name: str, low: float, high: float,
            default: Any = _MISSING) -> Any:
        if value is _MISSING:
            return default
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            bad(f"{name} precisa ser numero.")
        if isinstance(value, float) and not math.isfinite(value):
            bad(f"{name} precisa ser um numero finito.")
        if value < low or value > high:
            bad(f"{name} fora da faixa permitida ({low} a {high}).")
        return value

    def integer(value: Any, name: str, low: int, high: int,
                default: Any = _MISSING) -> Any:
        if value is _MISSING:
            return default
        if isinstance(value, bool) or not isinstance(value, int):
            bad(f"{name} precisa ser inteiro.")
        if value < low or value > high:
            bad(f"{name} fora da faixa permitida ({low} a {high}).")
        return value

    def flag(value: Any, name: str, default: bool) -> bool:
        if value is _MISSING:
            return default
        if not isinstance(value, bool):
            bad(f"{name} precisa ser booleano.")
        return value

    def text(value: Any, name: str, limit: int, default: str = "") -> str:
        if value is _MISSING:
            return default
        if not isinstance(value, str):
            bad(f"{name} precisa ser texto.")
        if len(value) > limit:
            bad(f"{name} pode ter no maximo {limit} caracteres.")
        return value

    def clean_element_id(value: Any, name: str) -> str:
        if not isinstance(value, str) or not ELEMENT_ID_RE.match(value):
            bad(f"{name} invalido (6 a 40 caracteres: letras, numeros, _ ou -).")
        return value

    def clean_note(data: dict[str, Any]) -> dict[str, Any]:
        return {"text": text(data.get("text", _MISSING), "texto da nota", MAX_ELEMENT_TEXT)}

    def clean_text(data: dict[str, Any]) -> dict[str, Any]:
        size = data.get("size", _MISSING)
        if size is _MISSING:
            size = "body"
        elif size not in ("h1", "h2", "body"):
            bad("Tamanho de texto invalido.")
        return {
            "text": text(data.get("text", _MISSING), "texto", MAX_ELEMENT_TEXT),
            "size": size,
        }

    def clean_frame(data: dict[str, Any]) -> dict[str, Any]:
        return {}

    def choice(value: Any, name: str, options: tuple[str, ...], default: str) -> str:
        if value is _MISSING:
            return default
        if value not in options:
            bad(f"{name} invalido.")
        return value

    def clean_points(value: Any, low: int, high: int,
                     allow_pressure: bool) -> list[list[float]]:
        """Lista de pontos [x, y] (ou [x, y, pressao]) em coordenadas locais."""
        if not isinstance(value, list):
            bad("Pontos invalidos.")
        if not low <= len(value) <= high:
            bad(f"O traco precisa ter entre {low} e {high} pontos.")
        points: list[list[float]] = []
        for point in value:
            if not isinstance(point, list) or len(point) not in ((2, 3) if allow_pressure else (2,)):
                bad("Ponto invalido.")
            px = num(point[0], "x do ponto", 0, DRAWN_SIZE_MAX)
            py = num(point[1], "y do ponto", 0, DRAWN_SIZE_MAX)
            clean = [round(float(px), 1), round(float(py), 1)]
            if len(point) == 3:
                clean.append(round(float(num(point[2], "pressao", 0, 1)), 2))
            points.append(clean)
        return points

    def clean_stroke_style(data: dict[str, Any]) -> dict[str, Any]:
        opacity = num(data.get("opacity", _MISSING), "opacidade", OPACITY_MIN, 1, 1)
        return {
            "size": choice(data.get("size", _MISSING), "Espessura", STROKE_SIZES, "m"),
            "dash": choice(data.get("dash", _MISSING), "Traco", DASH_STYLES, "solid"),
            "opacity": round(float(opacity), 2),
        }

    def clean_draw(data: dict[str, Any]) -> dict[str, Any]:
        clean = clean_stroke_style(data)
        clean["points"] = clean_points(
            data.get("points", _MISSING), 1, MAX_DRAW_POINTS, True
        )
        return clean

    def clean_shape(data: dict[str, Any]) -> dict[str, Any]:
        kind = data.get("kind", _MISSING)
        if kind not in SHAPE_KINDS:
            bad("Forma invalida.")
        clean = clean_stroke_style(data)
        clean["kind"] = kind
        if kind in LINE_KINDS:
            clean["points"] = clean_points(data.get("points", _MISSING), 2, 2, False)
        else:
            clean["fill"] = choice(data.get("fill", _MISSING), "Preenchimento", FILL_STYLES, "none")
        return clean

    def clean_kanban(data: dict[str, Any]) -> dict[str, Any]:
        columns = data.get("columns", _MISSING)
        if columns is _MISSING:
            columns = []
        if not isinstance(columns, list):
            bad("Colunas invalidas.")
        if len(columns) > MAX_COLUMNS:
            bad(f"O kanban pode ter no maximo {MAX_COLUMNS} colunas.")
        clean_columns: list[dict[str, Any]] = []
        total_cards = 0
        for column in columns:
            if not isinstance(column, dict):
                bad("Coluna invalida.")
            cards = column.get("cards", _MISSING)
            if cards is _MISSING:
                cards = []
            if not isinstance(cards, list):
                bad("Cartoes invalidos.")
            if len(cards) > MAX_CARDS_PER_COLUMN:
                bad(f"Cada coluna pode ter no maximo {MAX_CARDS_PER_COLUMN} cartoes.")
            total_cards += len(cards)
            clean_cards: list[dict[str, Any]] = []
            for card in cards:
                if not isinstance(card, dict):
                    bad("Cartao invalido.")
                clean_cards.append({
                    "id": clean_element_id(card.get("id"), "id do cartao"),
                    "text": text(card.get("text", _MISSING), "texto do cartao", MAX_CARD_TEXT),
                })
            clean_columns.append({
                "id": clean_element_id(column.get("id"), "id da coluna"),
                "title": text(column.get("title", _MISSING), "titulo da coluna", MAX_COLUMN_TITLE),
                "cards": clean_cards,
            })
        if total_cards > MAX_CARDS:
            bad(f"O kanban pode ter no maximo {MAX_CARDS} cartoes.")
        return {"columns": clean_columns}

    def clean_sheet(data: dict[str, Any]) -> dict[str, Any]:
        cols = integer(data.get("cols", _MISSING), "colunas", 1, MAX_COLS, 6)
        rows = integer(data.get("rows", _MISSING), "linhas", 1, MAX_ROWS, 10)
        header = flag(data.get("header", _MISSING), "cabecalho", True)
        raw_cells = data.get("cells", _MISSING)
        if raw_cells is _MISSING:
            raw_cells = {}
        if not isinstance(raw_cells, dict):
            bad("Celulas invalidas.")
        if len(raw_cells) > MAX_CELLS:
            bad(f"A planilha pode ter no maximo {MAX_CELLS} celulas.")
        cells: dict[str, str] = {}
        for key, value in raw_cells.items():
            if not isinstance(key, str) or not CELL_KEY_RE.match(key):
                bad("Chave de celula invalida. Use \"linha,coluna\".")
            row_text, col_text = key.split(",")
            row, col = int(row_text), int(col_text)
            if row >= rows or col >= cols:
                continue  # fora da planilha: descarte
            if not isinstance(value, str):
                bad("Cada celula precisa ser texto.")
            if len(value) > MAX_CELL_TEXT:
                bad(f"Cada celula pode ter no maximo {MAX_CELL_TEXT} caracteres.")
            cells[f"{row},{col}"] = value
        return {"cols": cols, "rows": rows, "header": header, "cells": cells}

    def clean_ext(data: dict[str, Any]) -> dict[str, Any]:
        kind = data.get("kind", _MISSING)
        if not isinstance(kind, str) or not EXT_KIND_RE.match(kind):
            bad("Tipo de extensão inválido (use letras minúsculas, números e hífen).")

        raw_payload = data.get("payload", _MISSING)
        if raw_payload is _MISSING:
            raw_payload = {}
        if not isinstance(raw_payload, dict):
            bad("Payload da extensão inválido: precisa ser um objeto.")
        if len(raw_payload) > MAX_EXT_KEYS:
            bad(f"O payload da extensão pode ter no máximo {MAX_EXT_KEYS} chaves.")

        payload: dict[str, Any] = {}
        for key, value in raw_payload.items():
            if not isinstance(key, str):
                bad("Chave do payload da extensão inválida.")
            if isinstance(value, bool) or value is None:
                payload[key] = value
            elif isinstance(value, str):
                if len(value) > MAX_EXT_STRING:
                    bad(f"Cada texto do payload pode ter no máximo {MAX_EXT_STRING} caracteres.")
                payload[key] = value
            elif isinstance(value, (int, float)):
                if isinstance(value, float) and not math.isfinite(value):
                    bad("O payload da extensão não aceita NaN nem infinito.")
                payload[key] = value
            else:
                bad(f"Valor inválido em \"{key}\": use texto, número, booleano ou nulo.")

        encoded = json.dumps(
            payload, ensure_ascii=False, separators=(",", ":")
        ).encode("utf-8")
        if len(encoded) > MAX_EXT_JSON:
            bad(f"O payload da extensão pode ter no máximo {MAX_EXT_JSON} bytes em JSON.")
        return {"kind": kind, "payload": payload}

    def clean_element(raw: Any) -> dict[str, Any]:
        if not isinstance(raw, dict):
            bad("Elemento invalido.")
        element_type = raw.get("type")
        if element_type not in ELEMENT_TYPES:
            bad("Tipo de elemento invalido.")
        data = raw.get("data", _MISSING)
        if data is _MISSING:
            data = {}
        if not isinstance(data, dict):
            bad("Dados do elemento invalidos.")

        # kind/payload fazem parte do contrato de blocos de extensao. O shape ja
        # usa data.kind para o desenho, entao so o payload e exclusivo do ext.
        if element_type != "ext":
            if "payload" in data:
                bad("payload é exclusivo de elementos de extensão.")
            if "kind" in data and element_type != "shape":
                bad("kind é exclusivo de elementos de extensão.")

        color = raw.get("color", _MISSING)
        if color is _MISSING:
            color = "#ffffff"
        elif not isinstance(color, str) or not HEX_COLOR_RE.match(color):
            bad("Cor invalida. Use #rrggbb.")
        else:
            color = color.lower()

        if element_type == "note":
            clean_data = clean_note(data)
        elif element_type == "text":
            clean_data = clean_text(data)
        elif element_type == "kanban":
            clean_data = clean_kanban(data)
        elif element_type == "sheet":
            clean_data = clean_sheet(data)
        elif element_type == "draw":
            clean_data = clean_draw(data)
        elif element_type == "shape":
            clean_data = clean_shape(data)
        elif element_type == "ext":
            clean_data = clean_ext(data)
        else:
            clean_data = clean_frame(data)

        # Tracos e formas tem caixa livre (uma linha reta pode ter 1px de altura).
        if element_type in DRAWN_TYPES:
            w_range, h_range = (1, DRAWN_SIZE_MAX), (1, DRAWN_SIZE_MAX)
        else:
            w_range, h_range = (120, 4000), (80, 4000)
        default_w = 420 if element_type == "ext" else 320
        default_h = 320 if element_type == "ext" else 200
        return {
            "id": clean_element_id(raw.get("id"), "id do elemento"),
            "type": element_type,
            "x": num(raw.get("x", _MISSING), "x do elemento", -COORD_LIMIT, COORD_LIMIT, 0),
            "y": num(raw.get("y", _MISSING), "y do elemento", -COORD_LIMIT, COORD_LIMIT, 0),
            "w": num(raw.get("w", _MISSING), "largura do elemento", *w_range, default_w),
            "h": num(raw.get("h", _MISSING), "altura do elemento", *h_range, default_h),
            "z": integer(raw.get("z", _MISSING), "z do elemento", 0, Z_MAX, 0),
            "color": color,
            "title": text(raw.get("title", _MISSING), "titulo do elemento", 120),
            "locked": flag(raw.get("locked", _MISSING), "bloqueio do elemento", False),
            "data": clean_data,
        }

    def clean_doc(raw: Any) -> dict[str, Any]:
        if not isinstance(raw, dict):
            bad("Documento invalido.")
        version = raw.get("version", _MISSING)
        if version is _MISSING:
            version = 1
        elif isinstance(version, bool) or not isinstance(version, int) or version != 1:
            bad("Versao do documento invalida.")

        raw_view = raw.get("view", _MISSING)
        if raw_view is _MISSING:
            raw_view = {}
        if not isinstance(raw_view, dict):
            bad("Visao invalida.")
        view = {
            "x": num(raw_view.get("x", _MISSING), "x da visao", -COORD_LIMIT, COORD_LIMIT, 0),
            "y": num(raw_view.get("y", _MISSING), "y da visao", -COORD_LIMIT, COORD_LIMIT, 0),
            "zoom": num(raw_view.get("zoom", _MISSING), "zoom", ZOOM_MIN, ZOOM_MAX, 1),
            "grid": flag(raw_view.get("grid", _MISSING), "grade", True),
            "snap": flag(raw_view.get("snap", _MISSING), "snap", False),
        }

        raw_elements = raw.get("elements", _MISSING)
        if raw_elements is _MISSING:
            raw_elements = []
        if not isinstance(raw_elements, list):
            bad("Lista de elementos invalida.")
        if len(raw_elements) > MAX_ELEMENTS:
            bad(f"O canvas pode ter no maximo {MAX_ELEMENTS} elementos.")
        elements = [clean_element(element) for element in raw_elements]

        doc = {"version": 1, "view": view, "elements": elements}
        encoded = json.dumps(doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if len(encoded) > MAX_DOC_BYTES:
            raise ctx.ApiError(413, "too_large", "Documento muito grande.")
        return doc

    def clean_title(value: Any) -> str:
        if not isinstance(value, str):
            bad("Titulo invalido.")
        title = value.strip()
        if not 1 <= len(title) <= MAX_TITLE:
            bad(f"O titulo precisa ter entre 1 e {MAX_TITLE} caracteres.")
        return title

    def new_canvas_id() -> str:
        while True:
            canvas_id = secrets.token_hex(8)
            if not _canvas_path(canvas_id).exists():
                return canvas_id

    def list_canvases(req):
        with _LOCK:
            try:
                entries = list(_canvas_dir().iterdir())
            except OSError:
                entries = []
            items: list[dict[str, Any]] = []
            for path in entries:
                if not path.is_file() or path.suffix != ".json":
                    continue
                canvas_id = path.stem
                if not CANVAS_ID_RE.match(canvas_id):
                    continue
                record = _read_canvas(canvas_id)
                if record is None:
                    continue
                items.append(_summarize(record))
        items.sort(key=lambda item: (item["updated_at"], item["id"]), reverse=True)
        return {"canvases": items[:MAX_CANVASES]}

    def create_canvas(req):
        body = req.json if isinstance(req.json, dict) else {}
        raw_title = body.get("title", _MISSING)
        title = DEFAULT_TITLE if raw_title is _MISSING else clean_title(raw_title)
        now = _now_iso()
        with _LOCK:
            record = {
                "id": new_canvas_id(),
                "title": title,
                "created_at": now,
                "updated_at": now,
                "doc": _empty_doc(),
            }
            _write_canvas(record)
        return record

    def get_doc(req):
        canvas_id = clean_id(req.query.get("id"))
        with _LOCK:
            record = _read_canvas(canvas_id)
        if record is None:
            not_found()
        return record

    def put_doc(req):
        body = req.json if isinstance(req.json, dict) else {}
        canvas_id = clean_id(body.get("id"))
        if "doc" not in body:
            bad("Informe o documento.")
        with _LOCK:
            record = _read_canvas(canvas_id)
            if record is None:
                not_found()
            doc = clean_doc(body["doc"])
            title = record["title"]
            if "title" in body:
                title = clean_title(body["title"])
            updated = {
                "id": canvas_id,
                "title": title,
                "created_at": record["created_at"],
                "updated_at": _now_iso(),
                "doc": doc,
            }
            _write_canvas(updated)
        return updated

    def duplicate(req):
        body = req.json if isinstance(req.json, dict) else {}
        canvas_id = clean_id(body.get("id"))
        with _LOCK:
            record = _read_canvas(canvas_id)
            if record is None:
                not_found()
            now = _now_iso()
            new_record = {
                "id": new_canvas_id(),
                "title": (record["title"] + " (copia)")[:MAX_TITLE],
                "created_at": now,
                "updated_at": now,
                "doc": _copy_doc(record["doc"]),
            }
            _write_canvas(new_record)
        return new_record

    def delete_doc(req):
        canvas_id = clean_id(req.query.get("id"))
        with _LOCK:
            record = _read_canvas(canvas_id)
            if record is None:
                not_found()
            try:
                os.unlink(_canvas_path(canvas_id))
            except FileNotFoundError:
                not_found()
        return {"ok": True, "deleted": canvas_id}

    return [
        Route("GET", "/list", list_canvases, "board"),
        Route("POST", "/create", create_canvas, "board"),
        Route("GET", "/doc", get_doc, "board"),
        Route("PUT", "/doc", put_doc, "board"),
        Route("POST", "/duplicate", duplicate, "board"),
        Route("DELETE", "/doc", delete_doc, "board"),
    ]
