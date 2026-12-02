"""Unica escrita no GitHub que o EasyWork sabe fazer: criar um review PENDENTE.

Um review pendente so e visivel para voce ate voce clicar em "Finish your review" no GitHub.
Garantias no codigo:
- O payload NUNCA tem `event` (com `event`, o GitHub publicaria o review).
- Os unicos endpoints aceitos sao POST .../pulls/N/reviews e DELETE .../pulls/N/reviews/ID.
- O DELETE so e usado para substituir o *seu* review pendente, e so com pedido explicito.
- Quem decide (e confirma) e a UI; este modulo nao tem nenhuma logica de aprovacao ou merge.
"""

from __future__ import annotations

import json
import re
from typing import Any

from .ghclient import GitHub, GitHubError, _classify

_REVIEWS = re.compile(r"^/repos/[\w.-]+/[\w.-]+/pulls/\d+/reviews$")
_REVIEW_ONE = re.compile(r"^/repos/[\w.-]+/[\w.-]+/pulls/\d+/reviews/\d+$")
HUNK = re.compile(r"^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@")


def valid_lines(files: list[dict[str, Any]]) -> dict[str, dict[str, set[int]]]:
    """Linhas que o GitHub aceita para comentario inline: {path: {"RIGHT": {...}, "LEFT": {...}}}."""
    out: dict[str, dict[str, set[int]]] = {}
    for f in files:
        sides = {"RIGHT": set(), "LEFT": set()}
        old = new = 0
        for line in (f.get("patch") or "").splitlines():
            m = HUNK.match(line)
            if m:
                old, new = int(m.group(1)), int(m.group(2))
            elif line.startswith("+"):
                sides["RIGHT"].add(new)
                new += 1
            elif line.startswith("-"):
                sides["LEFT"].add(old)
                old += 1
            elif line.startswith("\\"):
                continue
            elif old or new:
                sides["RIGHT"].add(new)
                sides["LEFT"].add(old)
                new += 1
                old += 1
        out[f["filename"]] = sides
    return out


def split_anchors(rcs: list[dict[str, Any]], valid: dict[str, dict[str, set[int]]]):
    inline, loose = [], []
    for rc in rcs:
        ok = rc["line"] in valid.get(rc["path"], {}).get(rc["side"], set())
        (inline if ok else loose).append(rc)
    return inline, loose


class ReviewDrafts:
    def __init__(self, github: GitHub):
        self._gh = github

    def _write(self, method: str, path: str, body: dict[str, Any] | None) -> Any:
        ok = (method == "POST" and _REVIEWS.match(path)) or (method == "DELETE" and _REVIEW_ONE.match(path))
        if not ok:
            raise ValueError("operacao de escrita nao permitida")
        args = ["api", "--method", method, path] + (["--input", "-"] if body is not None else [])
        rc, out, err = self._gh._run(args, json.dumps(body).encode() if body is not None else None)
        text = (err + b"\n" + out).decode("utf-8", "replace")
        if rc != 0:
            if "pending review" in text.lower():
                raise GitHubError(409, "pending_exists", "Voce ja tem um review pendente neste PR.")
            raise _classify(text)
        try:
            return json.loads(out.decode("utf-8", "replace")) if out.strip() else None
        except ValueError:
            return None

    def create_pending(self, repo: str, number: int, head_sha: str, body: str,
                       comments: list[dict[str, Any]], replace_login: str | None = None) -> dict[str, Any]:
        base = f"/repos/{repo}/pulls/{number}/reviews"
        if replace_login:
            for r in self._gh.rest_get(base, {"per_page": 100}, refresh=True) or []:
                if r.get("state") == "PENDING" and (r.get("user") or {}).get("login") == replace_login:
                    self._write("DELETE", f"{base}/{r['id']}", None)
        payload = {
            "commit_id": head_sha,
            "body": body,
            "comments": [{"path": c["path"], "side": c["side"], "line": c["line"], "body": c["body"]} for c in comments],
        }
        assert "event" not in payload  # sem `event` o review fica PENDENTE (nao publicado)
        res = self._write("POST", base, payload) or {}
        return {"id": res.get("id"), "url": res.get("html_url"), "state": res.get("state")}
