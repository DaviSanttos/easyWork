"""Backend do modulo daily: autocomplete de issues via @. Somente leitura."""

from __future__ import annotations

import re
from typing import Any

from easywork.app import Route

Q_SEARCH = """
query($q: String!, $n: Int!) {
  search(query: $q, type: ISSUE, first: $n) {
    nodes {
      ... on Issue {
        number title url state
        repository { nameWithOwner }
      }
    }
  }
}"""

ORG_RE = re.compile(r"^[A-Za-z0-9-]{1,39}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
QUERY_RE = re.compile(r"^[\w.@/ :+#-]{1,120}$")


def normalize_issue(node: dict[str, Any], fallback_repo: str = "") -> dict[str, Any] | None:
    if not isinstance(node, dict) or not isinstance(node.get("number"), int):
        return None
    repository = node.get("repository") or {}
    return {
        "number": node["number"],
        "title": str(node.get("title") or ""),
        "url": str(node.get("url") or ""),
        "state": str(node.get("state") or "").lower(),
        "repo": str(repository.get("nameWithOwner") or fallback_repo),
    }


def register(ctx):
    def search(req):
        raw = (req.query.get("q") or "").strip()
        # A UI manda o texto depois do "@"; aceite tambem "@Issue 2403" direto na API.
        q = re.sub(r"^@\s*", "", raw)
        q = re.sub(r"^issue\s*#?\s*", "", q, flags=re.I).lstrip("#").strip()
        if not QUERY_RE.match(q):
            raise ctx.ApiError(400, "invalid", "Busca invalida.")
        try:
            limit = int(req.query.get("limit") or 8)
        except (TypeError, ValueError):
            limit = 8
        limit = max(1, min(limit, 10))

        cfg = ctx.config()
        org = str(cfg.get("org") or "").strip()
        repo = str(cfg.get("repo") or "").strip()

        # Numero exato: resolve direto no repositorio configurado (ex.: @Issue 2039).
        if q.isdigit() and REPO_RE.match(repo):
            issue = ctx.github.rest_get(f"/repos/{repo}/issues/{int(q)}", refresh=req.refresh)
            if isinstance(issue, dict) and not issue.get("pull_request"):
                item = normalize_issue({
                    "number": issue.get("number"),
                    "title": issue.get("title"),
                    "url": issue.get("html_url"),
                    "state": issue.get("state"),
                }, fallback_repo=repo)
                return {"items": [item] if item else []}
            return {"items": []}

        if len(q) < 2:
            return {"items": []}
        scope = ""
        if ORG_RE.match(org):
            scope = f" org:{org}"
        elif REPO_RE.match(repo):
            scope = f" repo:{repo}"
        query = f"is:issue in:title {q}{scope} sort:updated-desc"
        data = ctx.github.graphql(Q_SEARCH, {"q": query, "n": limit}, refresh=req.refresh)
        nodes = ((data.get("search") or {}).get("nodes") or [])
        items = [item for node in nodes if (item := normalize_issue(node))]
        return {"items": items[:limit]}

    return [Route("GET", "/search", search, "daily")]
