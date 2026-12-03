"""Backend do modulo github-projects. Somente leitura."""

from __future__ import annotations

import re
from typing import Any

from easywork.app import Route

Q_ORGS = "query { viewer { login organizations(first: 100) { nodes { login name } } } }"

Q_PROJECTS = """
query($org: String!) {
  organization(login: $org) {
    projectsV2(first: 50, orderBy: {field: UPDATED_AT, direction: DESC}) {
      nodes { number title closed url }
    }
  }
}"""

Q_PROJECT = """
query($org: String!, $n: Int!) {
  organization(login: $org) {
    projectV2(number: $n) {
      title url
      views(first: 50) {
        nodes {
          number name layout filter
          fields(first: 20) { nodes { ... on ProjectV2FieldCommon { databaseId name dataType } } }
        }
      }
      fields(first: 50) {
        nodes {
          ... on ProjectV2FieldCommon { databaseId name dataType }
          ... on ProjectV2SingleSelectField { options { id name } }
        }
      }
    }
  }
}"""

ORG_RE = re.compile(r"^[A-Za-z0-9-]{1,39}$")
CURSOR_RE = re.compile(r"^[A-Za-z0-9_=+/-]{1,300}$")
# Colunas que ja vem do proprio item (nao precisam ser pedidas em `fields`).
BUILTIN = {"TITLE", "ASSIGNEES", "LABELS", "REPOSITORY"}


def _text(v: Any) -> str:
    if v is None:
        return ""
    if isinstance(v, (str, int, float)):
        return str(v)
    if isinstance(v, list):
        return ", ".join(filter(None, (_text(x) for x in v)))
    if isinstance(v, dict):
        for k in ("name", "title", "raw", "text", "login"):
            if k in v:
                return _text(v[k])
    return ""


def _repo(content: dict[str, Any]) -> str:
    for key, pat in (
        ("repository_url", r"/repos/([^/]+/[^/]+)$"),
        ("html_url", r"^https://github\.com/([^/]+/[^/]+)/"),
    ):
        m = re.search(pat, content.get(key) or "")
        if m:
            return m.group(1)
    return ""


def _prs(value: Any) -> list[dict[str, Any]]:
    out = []
    for pr in value if isinstance(value, list) else []:
        url = pr.get("html_url") if isinstance(pr, dict) else None
        m = re.search(r"/([^/]+/[^/]+)/pull/(\d+)$", url or "")
        if m:
            out.append({"url": url, "repo": m.group(1), "number": int(m.group(2))})
    return out


def normalize_item(it: dict[str, Any]) -> dict[str, Any]:
    content = it.get("content") or {}
    fields: dict[str, str] = {}
    raw: dict[str, Any] = {}
    for f in it.get("fields") or []:
        if isinstance(f, dict) and f.get("name"):
            fields[str(f["name"])] = _text(f.get("value"))
            raw[str(f["name"])] = f.get("value")
    status_val = raw.get("Status")
    progress = raw.get("Sub-issues progress")
    labels: list[str] = []
    label_colors: dict[str, str] = {}
    for label in content.get("labels") or []:
        if not isinstance(label, dict) or not label.get("name"):
            continue
        name = str(label["name"])
        labels.append(name)
        color = str(label.get("color") or "").lstrip("#")
        if color:
            label_colors[name] = color
    return {
        "id": it.get("id"),
        "type": it.get("content_type"),
        "number": content.get("number"),
        "title": content.get("title") or fields.get("Title") or "(sem titulo)",
        "url": content.get("html_url"),
        "state": content.get("state"),
        "repo": _repo(content),
        "assignees": [a.get("login") for a in content.get("assignees") or [] if isinstance(a, dict)],
        "labels": labels,
        "label_colors": label_colors,
        "status": fields.get("Status", ""),
        "status_color": status_val.get("color") if isinstance(status_val, dict) else None,
        "prs": _prs(raw.get("Linked pull requests")),
        "progress": progress if isinstance(progress, dict) and progress.get("total") else None,
        "fields": fields,
    }


def register(ctx):
    def org(req) -> str:
        value = req.query.get("org") or ctx.config().get("org") or ""
        if not ORG_RE.match(value):
            raise ctx.ApiError(412, "missing_config", "Informe a organizacao do GitHub.", key="org")
        return value

    def project_number(req) -> int:
        raw = req.query.get("project") or ctx.config().get("project")
        try:
            return int(raw)
        except (TypeError, ValueError):
            raise ctx.ApiError(412, "missing_config", "Escolha o Project.", key="project") from None

    def projects(req):
        data = ctx.github.graphql(Q_PROJECTS, {"org": org(req)}, refresh=req.refresh)
        nodes = (data.get("organization") or {}).get("projectsV2", {}).get("nodes") or []
        return {"org": org(req), "projects": [p for p in nodes if p and not p.get("closed")]}

    def project(req):
        n = project_number(req)
        data = ctx.github.graphql(Q_PROJECT, {"org": org(req), "n": n}, refresh=req.refresh)
        p = (data.get("organization") or {}).get("projectV2")
        if not p:
            raise ctx.ApiError(404, "not_found", f"Project #{n} nao encontrado (ou sem permissao).")
        views = []
        for v in p["views"]["nodes"]:
            if not v:
                continue
            cols = [
                {"id": f["databaseId"], "name": f["name"], "type": f["dataType"]}
                for f in (v.get("fields") or {}).get("nodes", [])
                if f and f.get("databaseId")
            ]
            views.append({k: v[k] for k in ("number", "name", "layout", "filter")} | {"columns": cols})
        return {
            "number": n, "title": p["title"], "url": p["url"], "views": views,
            "fields": [f for f in p["fields"]["nodes"] if f and f.get("databaseId")],
        }

    def items(req):
        n = project_number(req)
        try:
            view_no = int(req.query.get("view", ""))
        except ValueError:
            raise ctx.ApiError(400, "invalid", "Informe a view.") from None
        after = req.query.get("after")
        if after and not CURSOR_RE.match(after):
            raise ctx.ApiError(400, "invalid", "Cursor invalido.")
        meta = project(req)
        view = next((v for v in meta["views"] if v["number"] == view_no), None)
        wanted: list[int] = []
        for c in (view or {}).get("columns", []):
            if c["type"] not in BUILTIN and c["id"] not in wanted:
                wanted.append(c["id"])
        status = next((f["databaseId"] for f in meta["fields"] if f["name"] == "Status"), None)
        if status and status not in wanted:
            wanted.insert(0, status)
        params: dict[str, Any] = {"per_page": 100}
        if wanted:
            params["fields"] = ",".join(str(i) for i in wanted[:8])
        if after:
            params["after"] = after
        page = ctx.github.rest_get_page(
            f"/orgs/{org(req)}/projectsV2/{n}/views/{view_no}/items", params, refresh=req.refresh
        )
        rows = [normalize_item(x) for x in page["data"] or [] if isinstance(x, dict)]
        return {"view": view_no, "items": rows, "next": page["next"]}

    def orgs(req):
        """Organizacoes do usuario logado no gh: a pessoa escolhe em vez de digitar."""
        data = ctx.github.graphql(Q_ORGS, {}, refresh=req.refresh)
        nodes = ((data.get("viewer") or {}).get("organizations") or {}).get("nodes") or []
        return {"orgs": [{"login": o["login"], "name": o.get("name") or ""} for o in nodes if o and o.get("login")]}

    return [
        Route("GET", "/orgs", orgs, "views"),
        Route("GET", "/projects", projects, "views"),
        Route("GET", "/project", project, "views"),
        Route("GET", "/items", items, "views"),
    ]
