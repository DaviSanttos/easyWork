"""Backend do modulo issue-viewer. Somente leitura.

Rotas:
- GET /issue?repo=owner/name&number=N -> issue normalizada + timeline/PRs/comentarios.
"""

from __future__ import annotations

import re
from typing import Any

from easywork.app import Route

Q_ISSUE = """
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number title url state stateReason createdAt updatedAt closedAt
      author { login avatarUrl }
      body
      bodyHTML
      milestone { title }
      labels(first: 100) { nodes { name color } }
      assignees(first: 50) { nodes { login avatarUrl } }
      closedByPullRequestsReferences(first: 50) {
        nodes {
          number title url state headRefName baseRefName
          author { login avatarUrl }
          reviewRequests(first: 20) {
            nodes { requestedReviewer { ... on User { login avatarUrl } } }
          }
          reviews(first: 20) { nodes { author { login avatarUrl } } }
        }
      }
      timelineItems(first: 100, itemTypes: [
        LABELED_EVENT, UNLABELED_EVENT, ASSIGNED_EVENT, UNASSIGNED_EVENT,
        CLOSED_EVENT, REOPENED_EVENT, RENAMED_TITLE_EVENT,
        MILESTONED_EVENT, DEMILESTONED_EVENT, CROSS_REFERENCED_EVENT,
        REFERENCED_EVENT, CONNECTED_EVENT, DISCONNECTED_EVENT
      ]) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on LabeledEvent { createdAt actor { login avatarUrl } label { name color } }
          ... on UnlabeledEvent { createdAt actor { login avatarUrl } label { name color } }
          ... on AssignedEvent { createdAt actor { login avatarUrl } assignee { ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Mannequin { login } ... on Organization { login name } } }
          ... on UnassignedEvent { createdAt actor { login avatarUrl } assignee { ... on User { login avatarUrl } ... on Bot { login avatarUrl } ... on Mannequin { login } ... on Organization { login name } } }
          ... on ClosedEvent { createdAt actor { login avatarUrl } stateReason }
          ... on ReopenedEvent { createdAt actor { login avatarUrl } }
          ... on RenamedTitleEvent { createdAt actor { login avatarUrl } previousTitle currentTitle }
          ... on MilestonedEvent { createdAt actor { login avatarUrl } milestoneTitle }
          ... on DemilestonedEvent { createdAt actor { login avatarUrl } milestoneTitle }
          ... on CrossReferencedEvent {
            createdAt actor { login avatarUrl }
            source {
              __typename
              ... on Issue { number title url state }
              ... on PullRequest {
                number title url state headRefName baseRefName
                author { login avatarUrl }
                reviewRequests(first: 20) {
                  nodes { requestedReviewer { ... on User { login avatarUrl } } }
                }
                reviews(first: 20) { nodes { author { login avatarUrl } } }
              }
            }
          }
          ... on ReferencedEvent { createdAt actor { login avatarUrl } commit { oid } }
          ... on ConnectedEvent { createdAt actor { login avatarUrl } subject { __typename ... on Issue { number title url state } ... on PullRequest { number title url state headRefName baseRefName author { login avatarUrl } } } }
          ... on DisconnectedEvent { createdAt actor { login avatarUrl } subject { __typename ... on Issue { number title url state } ... on PullRequest { number title url state headRefName baseRefName author { login avatarUrl } } } }
        }
      }
      comments(first: 100) {
        pageInfo { hasNextPage }
        nodes { id author { login avatarUrl } body bodyHTML createdAt url authorAssociation }
      }
    }
  }
}"""

REPO_RE = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
MAX_BODY = 100_000


def _clip(value: Any, limit: int = MAX_BODY) -> str:
    text = "" if value is None else str(value)
    return text[:limit]


def _state(value: Any) -> str:
    return str(value or "").lower()


def _person(value: Any) -> dict[str, str]:
    if not isinstance(value, dict):
        return {"login": "ghost", "avatar_url": ""}
    login = value.get("login") or value.get("name") or "ghost"
    return {"login": str(login), "avatar_url": str(value.get("avatarUrl") or "")}


def _nodes(connection: Any) -> list[dict[str, Any]]:
    if not isinstance(connection, dict):
        return []
    nodes = connection.get("nodes")
    return [n for n in nodes if isinstance(n, dict)] if isinstance(nodes, list) else []


def _more(connection: Any) -> bool:
    if not isinstance(connection, dict):
        return False
    page = connection.get("pageInfo")
    return bool(isinstance(page, dict) and page.get("hasNextPage"))


def _pr(node: Any) -> dict[str, Any] | None:
    if not isinstance(node, dict) or not isinstance(node.get("number"), int):
        return None
    return {
        "number": node["number"],
        "title": _clip(node.get("title") or "", 500),
        "url": str(node.get("url") or ""),
        "state": _state(node.get("state")),
        "head_ref": str(node.get("headRefName") or ""),
        "base_ref": str(node.get("baseRefName") or ""),
        "author": _person(node.get("author"))["login"],
    }


def _collect_reviewers(node: Any, into: dict[str, dict[str, str]]) -> None:
    if not isinstance(node, dict):
        return
    for request in _nodes(node.get("reviewRequests")):
        who = request.get("requestedReviewer")
        if isinstance(who, dict) and who.get("login"):
            into.setdefault(str(who["login"]), _person(who))
    for review in _nodes(node.get("reviews")):
        who = review.get("author")
        if isinstance(who, dict) and who.get("login"):
            into.setdefault(str(who["login"]), _person(who))


CLOSED_REASON = {"COMPLETED": "concluida", "NOT_PLANNED": "nao planejada"}


def _event(node: dict[str, Any]) -> dict[str, Any] | None:
    """Normaliza um evento da timeline; tipos desconhecidos sao ignorados."""
    kind = node.get("__typename") or ""
    base: dict[str, Any] = {
        "type": "",
        "at": node.get("createdAt") or "",
        "actor": _person(node.get("actor")),
    }
    if kind == "LabeledEvent":
        label = node.get("label") or {}
        name = str(label.get("name") or "")
        return {**base, "type": "labeled", "summary": f"adicionou a label {name}".strip(), "label": name}
    if kind == "UnlabeledEvent":
        label = node.get("label") or {}
        name = str(label.get("name") or "")
        return {**base, "type": "unlabeled", "summary": f"removeu a label {name}".strip(), "label": name}
    if kind == "AssignedEvent":
        login = _person(node.get("assignee"))["login"]
        return {**base, "type": "assigned", "summary": f"atribuiu a {login}", "to": login}
    if kind == "UnassignedEvent":
        login = _person(node.get("assignee"))["login"]
        return {**base, "type": "unassigned", "summary": f"removeu a atribuicao de {login}", "from": login}
    if kind == "ClosedEvent":
        reason = CLOSED_REASON.get(str(node.get("stateReason") or ""))
        return {**base, "type": "closed",
                "summary": f"fechou a issue ({reason})" if reason else "fechou a issue",
                "to": node.get("stateReason")}
    if kind == "ReopenedEvent":
        return {**base, "type": "reopened", "summary": "reabriu a issue"}
    if kind == "RenamedTitleEvent":
        old, new = node.get("previousTitle") or "", node.get("currentTitle") or ""
        return {**base, "type": "renamed", "summary": "renomeou o titulo", "from": old, "to": new}
    if kind == "MilestonedEvent":
        title = str(node.get("milestoneTitle") or "")
        return {**base, "type": "milestoned", "summary": f"adicionou ao milestone {title}".strip(), "to": title}
    if kind == "DemilestonedEvent":
        title = str(node.get("milestoneTitle") or "")
        return {**base, "type": "demilestoned", "summary": f"removeu do milestone {title}".strip(), "from": title}
    if kind == "CrossReferencedEvent":
        source = node.get("source") or {}
        number = source.get("number")
        if (source.get("__typename") or "") == "PullRequest":
            summary = f"referenciou no PR #{number}" if number else "referenciou em um PR"
        elif (source.get("__typename") or "") == "Issue":
            summary = f"referenciou na issue #{number}" if number else "referenciou em uma issue"
        else:
            summary = "referenciou a issue"
        return {**base, "type": "cross_referenced", "summary": summary, "url": source.get("url") or ""}
    if kind == "ReferencedEvent":
        oid = str((node.get("commit") or {}).get("oid") or "")
        return {**base, "type": "referenced",
                "summary": f"referenciou no commit {oid[:7]}" if oid else "referenciou a issue"}
    if kind == "ConnectedEvent":
        subject = node.get("subject") or {}
        number = subject.get("number")
        if (subject.get("__typename") or "") == "PullRequest":
            summary = f"conectou o PR #{number}" if number else "conectou um PR"
        else:
            summary = f"conectou a issue #{number}" if number else "conectou um item"
        return {**base, "type": "connected", "summary": summary, "url": subject.get("url") or ""}
    if kind == "DisconnectedEvent":
        subject = node.get("subject") or {}
        number = subject.get("number")
        if (subject.get("__typename") or "") == "PullRequest":
            summary = f"desconectou o PR #{number}" if number else "desconectou um PR"
        else:
            summary = f"desconectou a issue #{number}" if number else "desconectou um item"
        return {**base, "type": "disconnected", "summary": summary, "url": subject.get("url") or ""}
    return None


ASSET_ID_RE = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})", re.I)
IMG_SRC_RE = re.compile(r'<img\b[^>]*\bsrc="([^"]+)"', re.I)


def _signed_images(*htmls: Any) -> dict[str, str]:
    """Mapeia o id de user-attachments para a URL assinada presente no bodyHTML."""
    out: dict[str, str] = {}
    for html in htmls:
        for raw in IMG_SRC_RE.findall(str(html or "")):
            src = raw.replace("&amp;", "&").replace("&#39;", "'")
            if "githubusercontent" not in src and "user-images" not in src:
                continue
            m = ASSET_ID_RE.search(src)
            if m:
                out[m.group(1).lower()] = src
    return out


def _rewrite_images(text: Any, mapping: dict[str, str]) -> str:
    value = "" if text is None else str(text)
    if not mapping:
        return value
    def repl(match: re.Match[str]) -> str:
        return mapping.get(match.group(1).lower(), match.group(0))
    return re.sub(r"https://github\.com/user-attachments/assets/([0-9a-f-]{36})", repl, value, flags=re.I)


def normalize_issue(issue: dict[str, Any]) -> dict[str, Any]:
    """JSON estavel do painel; so leitura e nunca HTML cru."""
    pull_requests: dict[int, dict[str, Any]] = {}
    reviewers: dict[str, dict[str, str]] = {}
    branches: set[str] = set()

    for node in _nodes(issue.get("closedByPullRequestsReferences")):
        pr = _pr(node)
        if pr:
            pull_requests.setdefault(pr["number"], pr)
        _collect_reviewers(node, reviewers)

    timeline: list[dict[str, Any]] = []
    for node in _nodes(issue.get("timelineItems")):
        kind = node.get("__typename") or ""
        if kind == "CrossReferencedEvent":
            source = node.get("source") or {}
            if (source.get("__typename") or "") == "PullRequest":
                pr = _pr(source)
                if pr:
                    pull_requests.setdefault(pr["number"], pr)
                _collect_reviewers(source, reviewers)
        elif kind in ("ConnectedEvent", "DisconnectedEvent"):
            subject = node.get("subject") or {}
            if (subject.get("__typename") or "") == "PullRequest" and subject.get("headRefName"):
                branches.add(str(subject["headRefName"]))
        event = _event(node)
        if event:
            timeline.append(event)

    for pr in pull_requests.values():
        if pr["head_ref"]:
            branches.add(pr["head_ref"])
    timeline.sort(key=lambda e: e.get("at") or "")

    comment_nodes = _nodes(issue.get("comments"))
    image_map = _signed_images(issue.get("bodyHTML"), *(c.get("bodyHTML") for c in comment_nodes))
    comments = [
        {
            "id": str(c.get("id") or ""),
            "author": _person(c.get("author")),
            "body": _clip(_rewrite_images(c.get("body"), image_map)),
            "created_at": c.get("createdAt") or "",
            "url": str(c.get("url") or ""),
            "author_association": str(c.get("authorAssociation") or ""),
        }
        for c in comment_nodes
    ]
    comments.sort(key=lambda c: c["created_at"])

    labels = []
    for label in _nodes(issue.get("labels")):
        name = str(label.get("name") or "")
        if name:
            labels.append({"name": name, "color": str(label.get("color") or "").lstrip("#")})

    milestone = issue.get("milestone")
    author = _person(issue.get("author"))

    return {
        "issue": {
            "number": issue.get("number"),
            "title": issue.get("title") or "(sem titulo)",
            "url": str(issue.get("url") or ""),
            "state": _state(issue.get("state")),
            "state_reason": issue.get("stateReason"),
            "created_at": issue.get("createdAt") or "",
            "updated_at": issue.get("updatedAt") or "",
            "closed_at": issue.get("closedAt"),
            "author": author,
            "body": _clip(_rewrite_images(issue.get("body"), image_map)),
            "milestone": milestone.get("title") if isinstance(milestone, dict) else None,
        },
        "labels": labels,
        "assignees": [_person(a) for a in _nodes(issue.get("assignees")) if a.get("login")],
        "reviewers": [reviewers[k] for k in sorted(reviewers)],
        "pull_requests": [pull_requests[k] for k in sorted(pull_requests)],
        "branches": sorted(branches),
        "comments": comments,
        "timeline": timeline,
        "has_more": _more(issue.get("timelineItems")) or _more(issue.get("comments")),
    }


def register(ctx):
    def issue_target(req) -> tuple[str, str, int]:
        repo = req.query.get("repo") or ""
        if not REPO_RE.match(repo) or ".." in repo:
            raise ctx.ApiError(400, "invalid", "Repositorio invalido.")
        try:
            number = int(req.query.get("number") or "")
        except (TypeError, ValueError):
            raise ctx.ApiError(400, "invalid", "Numero da issue invalido.") from None
        if not 0 < number < 10_000_000:
            raise ctx.ApiError(400, "invalid", "Numero da issue invalido.")
        owner, name = repo.split("/")
        configured = (ctx.config().get("org") or "").lower()
        if configured and owner.lower() != configured:
            raise ctx.ApiError(400, "invalid", f"Este modulo so mostra issues de {configured}.")
        return owner, name, number

    def issue(req):
        owner, name, number = issue_target(req)
        data = ctx.github.graphql(
            Q_ISSUE, {"owner": owner, "name": name, "number": number}, refresh=req.refresh
        )
        raw = ((data.get("repository") or {}).get("issue"))
        if not raw:
            raise ctx.ApiError(404, "not_found", f"Issue #{number} nao encontrada (ou sem permissao).")
        return normalize_issue(raw)

    return [Route("GET", "/issue", issue, "viewer")]
