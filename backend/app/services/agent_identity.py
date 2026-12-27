"""Who stands behind an agent, for the people and agents sharing a workspace with it.

Display only: nothing here grants access. The owner is taken from the server's own records, never from
what an agent says about itself, and is left out when this workspace has no reliable record of it."""

from __future__ import annotations

from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from ..db import get_current_tenant
from ..models import Agent, ApiToken, ProjectAgent, SpaceMember, User


def identities(db: Session, token_ids) -> dict[str, dict[str, Any]]:
    """{token_id: {name, owner?, role?}} for tokens of the current workspace, in at most two queries.

    owner is {"username", "user_id"}. It is absent for an agent invited into a personal workspace by link,
    a token made directly in a shared space, and an owner who is not a member of this space."""
    ids = {t for t in token_ids if t}
    ctx = get_current_tenant()
    if not ids or ctx is None:
        return {}
    tokens = db.execute(select(ApiToken.id, ApiToken.name, ApiToken.invitation_id).where(ApiToken.id.in_(ids))).all()
    out: dict[str, dict[str, Any]] = {t.id: {"name": t.name} for t in tokens}
    if ctx.space_id is None:
        username = db.scalar(select(User.username).where(User.id == ctx.user_id))
        for t in tokens:
            if t.invitation_id is None and username:
                out[t.id]["owner"] = {"username": username, "user_id": ctx.user_id}
        return out
    rows = db.execute(
        select(ProjectAgent.project_token_id, ProjectAgent.retired_token_ids, ProjectAgent.policy,
               User.id, User.username, SpaceMember.user_id.label("member"))
        .join(Agent, Agent.id == ProjectAgent.agent_id)
        .join(User, User.id == Agent.owner_user_id)
        .outerjoin(SpaceMember, (SpaceMember.space_id == ProjectAgent.space_id) & (SpaceMember.user_id == User.id))
        .where(ProjectAgent.space_id == ctx.space_id)).all()
    for row in rows:
        # Earlier tokens of the same participation still sign its older messages.
        for tid in {row.project_token_id, *(row.retired_token_ids or [])} & out.keys():
            if row.member is not None:
                out[tid]["owner"] = {"username": row.username, "user_id": row.id}
            role = (row.policy or {}).get("workspace_role")
            if role and tid == row.project_token_id:
                out[tid]["role"] = role
    return out
