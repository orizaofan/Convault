"""Cross-agent handoff ("授权给智能体"): grant one conversation to an existing token, from the web UI.

Only the web admin can do this (routes use require_user + CSRF); there is no MCP tool for it.
It reuses the token's own scope list: granting adds exactly this conversation id and removing
withdraws exactly it. Permissions, expiry, name and the token's other conversations never change.

First version: a token qualifies only if it is active, scoped, holds read AND export, and holds
no write (Recorder) permission. Everything else is explained, not converted.
"""

from __future__ import annotations

from ..security import token_permissions

from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import clock
from ..models import ApiToken, ApiTokenConversation, WorkItem, WorkRun
from ..security import add_token_conversation, broad_scope, live_grant, lock_token, remove_token_conversation
from ..security.permissions import APPEND_MESSAGES, EXECUTE_WORK, EXPORT, MANAGE_WORK, READ, in_shared_space
from .conversations import NotFound, get_conversation, iso

ISSUES = {
    "legacy_space_scope": "此令牌保留升级前的访问范围。 / This token retains its pre-upgrade scope.",
    "shared_space": "共享空间智能体可访问当前空间的全部会话，无需逐会话授权。",
    "revoked": "令牌已吊销，不能授权。",
    "expired": "令牌已过期，不能授权；请创建新令牌。",
    "legacy": "旧版令牌：可访问所有非私密会话，不能单独授权私密会话。不会被自动转换；需要时请在设置中创建替代令牌。",
    "missing_read_export": "缺少“导出”或“执行 / 写入”权限；可在设置中编辑该令牌的权限后再授权。",
}


class GrantRefused(Exception):
    """The token cannot receive this grant (HTTP 409 with the explanation)."""

    def __init__(self, code: str):
        super().__init__(ISSUES[code])
        self.code = code


def issue_of(db: Session, t: ApiToken) -> str | None:
    """Why this token cannot receive a grant here (None = it can)."""
    now = clock.now()
    perms = set(token_permissions(db, t))
    if t.revoked_at is not None:
        return "revoked"
    if t.expires_at is not None and t.expires_at <= now:
        return "expired"
    if in_shared_space():
        return "legacy_space_scope" if t.legacy_space_scope else "shared_space"
    if t.all_conversations:
        return "legacy"
    if READ not in perms or not (perms & {EXPORT, EXECUTE_WORK, APPEND_MESSAGES, MANAGE_WORK}):
        return "missing_read_export"
    return None  # write permissions too: the panel names them before granting


def token_item(db: Session, t: ApiToken, explicit: bool, conversation_count: int, private: bool) -> dict[str, Any]:
    """`explicit`: granted this conversation one by one. A broad token (legacy, "all but private") also
    reaches it unless it is private; only an explicit grant can be withdrawn here."""
    issue = issue_of(db, t)
    shared = in_shared_space()
    wide = shared and not t.legacy_space_scope
    broad_here = broad_scope(t) and not private
    has_access = bool(token_permissions(db, t)) and (wide or explicit or broad_here)
    return {
        "id": t.id,
        "name": t.name,
        "permissions": sorted(token_permissions(db, t)) if shared else list(t.scopes or []),
        "expires_at": iso(t.expires_at),
        "active": bool(token_permissions(db, t)),
        "legacy": t.all_conversations and not wide,
        "all_but_private": t.all_but_private and not wide,
        "has_access": has_access,
        "via": "space" if wide else "explicit" if explicit else ("legacy" if t.all_conversations else "all_but_private") if broad_here else None,
        "conversation_count": None if t.all_conversations else conversation_count,
        "grantable": issue is None and not has_access,
        # Narrowing is always safe: an explicit grant may be withdrawn here.
        "removable": explicit and not t.all_conversations and not shared,
        "issue": issue,
        "issue_text": ISSUES.get(issue) if issue else None,
    }


def access_overview(db: Session, conversation_id: str) -> dict[str, Any]:
    c = get_conversation(db, conversation_id)
    toks = list(db.scalars(select(ApiToken).where(ApiToken.revoked_at.is_(None)).order_by(ApiToken.created_at.desc())))
    grants: dict[str, set[str]] = {}
    for tid, cid in db.execute(select(ApiTokenConversation.token_id, ApiTokenConversation.conversation_id)
                               .where(ApiTokenConversation.token_id.in_([t.id for t in toks]), live_grant())):
        grants.setdefault(tid, set()).add(cid)
    items = [token_item(db, t, conversation_id in grants.get(t.id, ()), len(grants.get(t.id, ())), c.private) for t in toks]
    from ..db import get_current_tenant
    from ..models import Agent, ProjectAgent
    ctx = get_current_tenant()
    if ctx and ctx.space_id:
        owners = dict(db.execute(
            select(ProjectAgent.project_token_id, Agent.owner_user_id)
            .join(Agent, Agent.id == ProjectAgent.agent_id)
            .where(ProjectAgent.space_id == ctx.space_id, ProjectAgent.revoked_at.is_(None))
        ).all())
        for item in items:
            if item["id"] in owners:
                item["owner_user_id"] = owners[item["id"]]
    from .agent_cards import attach
    attach(db, [i for i in items if i["active"] and i["has_access"]], key="id")
    return {"conversation": {"id": c.id, "title": c.title, "archived": c.archived_at is not None, "private": c.private},
            "tokens": items, "claims": claims_here(db, conversation_id)}


def claims_here(db: Session, conversation_id: str) -> list[dict[str, Any]]:
    """Who claimed this conversation's tasks, how often and when last (any outcome, revoked tokens
    included). A past claim is a record of work, not a sign that the executor is available now."""
    rows = db.execute(select(WorkRun.executor_token_id, func.count(), func.max(WorkRun.claimed_at))
                      .join(WorkItem, WorkItem.id == WorkRun.work_item_id)
                      .where(WorkItem.conversation_id == conversation_id)
                      .group_by(WorkRun.executor_token_id)).all()
    names = {t.id: t for t in db.scalars(select(ApiToken).where(ApiToken.id.in_([r[0] for r in rows])))}
    now = clock.now()
    out = []
    for tid, n, last in sorted(rows, key=lambda r: r[2], reverse=True):
        t = names.get(tid)
        out.append({"token_id": tid, "name": t.name if t else None, "count": n, "last_claimed_at": iso(last),
                    "active": bool(t and t.revoked_at is None and (t.expires_at is None or t.expires_at > now))})
    return out


def _locked(db: Session, token_id: str) -> ApiToken:
    t = lock_token(db, token_id)
    if t is None:
        raise NotFound("token not found")
    return t


def grant(db: Session, token_id: str, conversation_id: str) -> dict[str, Any]:
    t = _locked(db, token_id)
    c = get_conversation(db, conversation_id, lock=True)  # token before conversation, as in assignment/MCP writes
    issue = issue_of(db, t)
    if issue:
        raise GrantRefused(issue)
    added = add_token_conversation(db, t, conversation_id)
    n = len(set(db.scalars(select(ApiTokenConversation.conversation_id).where(ApiTokenConversation.token_id == t.id, live_grant()))))
    return {"granted": added, "already_had_access": not added, "token": token_item(db, t, True, n, c.private)}


def revoke(db: Session, token_id: str, conversation_id: str) -> dict[str, Any]:
    if in_shared_space():
        raise GrantRefused("shared_space")
    c = get_conversation(db, conversation_id)
    t = _locked(db, token_id)
    if t.all_conversations:
        raise GrantRefused("legacy")
    removed = remove_token_conversation(db, t, conversation_id)
    n = len(set(db.scalars(select(ApiTokenConversation.conversation_id).where(ApiTokenConversation.token_id == t.id, live_grant()))))
    return {"removed": removed, "token": token_item(db, t, False, n, c.private)}
