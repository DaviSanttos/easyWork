"""Backend do pacote perfectView: busca de issues para o 4Speed. Somente leitura."""

from __future__ import annotations

import re
from typing import Any

from easywork.app import Route

Q_SEARCH = """
query($q: String!, $n: Int!) {
  search(query: $q, type: ISSUE, first: $n) {
    nodes {
      ... on Issue {
        number title url state updatedAt
        repository { nameWithOwner }
      }
    }
  }
}"""

ORG_RE = re.compile(r"^[A-Za-z0-9-]{1,39}$")
REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
QUERY_RE = re.compile(r"^[\w.@/ :+#-]{1,120}$")


def register(ctx):
    def search(req):
        q = (req.query.get("q") or "").strip()
        if not QUERY_RE.match(q):
            raise ctx.ApiError(400, "invalid", "Busca invalida.")
        try:
            limit = int(req.query.get("limit") or 10)
        except (TypeError, ValueError):
            limit = 10
        limit = max(1, min(limit, 10))

        cfg = ctx.config()
        org = str(cfg.get("org") or "").strip()
        repo = str(cfg.get("repo") or "").strip()
        scope = ""
        if ORG_RE.match(org):
            scope = f" org:{org}"
        elif REPO_RE.match(repo):
            scope = f" repo:{repo}"

        query = f"is:issue in:title {q}{scope} sort:updated-desc"
        data = ctx.github.graphql(Q_SEARCH, {"q": query, "n": limit}, refresh=req.refresh)
        nodes = ((data.get("search") or {}).get("nodes") or [])
        items: list[dict[str, Any]] = []
        for node in nodes:
            if not isinstance(node, dict) or not isinstance(node.get("number"), int):
                continue
            repository = node.get("repository") or {}
            items.append({
                "number": node["number"],
                "title": str(node.get("title") or ""),
                "url": str(node.get("url") or ""),
                "state": str(node.get("state") or "").lower(),
                "updated_at": node.get("updatedAt") or "",
                "repo": str(repository.get("nameWithOwner") or ""),
            })
        return {"q": q, "items": items[:limit]}

    return [Route("GET", "/search", search, "search")]
