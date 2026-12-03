"""Backend do modulo my-prs. Somente leitura."""

from __future__ import annotations

from typing import Any

from easywork.app import Route

Q_PRS = """
query($q: String!) {
  search(query: $q, type: ISSUE, first: 100) {
    nodes {
      ... on PullRequest {
        number title url state isDraft merged mergedAt createdAt updatedAt
        reviewDecision additions deletions changedFiles
        author { login }
        repository { nameWithOwner }
      }
    }
  }
}"""


def normalize_pr(node: dict[str, Any]) -> dict[str, Any] | None:
    if not isinstance(node, dict) or not isinstance(node.get("number"), int):
        return None
    repository = node.get("repository") or {}
    author = node.get("author") or {}
    return {
        "number": node["number"],
        "title": str(node.get("title") or ""),
        "url": str(node.get("url") or ""),
        "state": str(node.get("state") or "").lower(),
        "draft": bool(node.get("isDraft")),
        "merged": bool(node.get("merged")),
        "merged_at": node.get("mergedAt"),
        "created_at": node.get("createdAt") or "",
        "updated_at": node.get("updatedAt") or "",
        "review_decision": node.get("reviewDecision"),
        "additions": node.get("additions"),
        "deletions": node.get("deletions"),
        "files": node.get("changedFiles"),
        "author": str(author.get("login") or ""),
        "repo": str(repository.get("nameWithOwner") or ""),
    }


def register(ctx):
    def prs(req):
        data = ctx.github.graphql(
            Q_PRS,
            {"q": "is:pr author:@me archived:false sort:updated-desc"},
            refresh=req.refresh,
        )
        nodes = ((data.get("search") or {}).get("nodes") or [])
        items = [item for node in nodes if (item := normalize_pr(node))]
        return {"items": items}

    return [Route("GET", "/prs", prs, "list")]
