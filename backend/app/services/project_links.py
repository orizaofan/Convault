"""Project-scoped URLs and ownership checks for external conversation links."""
from datetime import datetime

from fastapi import HTTPException
from sqlalchemy.orm import Session

from ..db import get_current_tenant
from ..models import Space, SpaceMember, User


def conversation_url(base: str, conversation_id: str) -> str:
    ctx = get_current_tenant()
    prefix = f"w/{ctx.space_id}/" if ctx and ctx.is_space else ""
    return f"{base}/#/{prefix}c/{conversation_id}"


def lock_project(db: Session, space_id: int) -> None:
    # Serialize with transfer before taking any conversation or invitation locks.
    sp = db.get(Space, space_id, with_for_update={"read": True}, populate_existing=True)
    if not sp or sp.status != "active" or sp.archived_at:
        raise HTTPException(409, "项目不可写 / Project is not writable")


def valid_owner(db: Session, space_id: int, uid: int | None, issued: datetime | None = None) -> bool:
    if uid is None:
        return False
    member = db.get(SpaceMember, (space_id, uid), populate_existing=True)
    user = db.get(User, uid, populate_existing=True)
    return bool(member and member.role == "owner" and (issued is None or member.joined_at <= issued)
                and user and user.status == "active" and not user.disabled_at)


def link_issuer(db: Session) -> int | None:
    ctx = get_current_tenant()
    if not ctx or ctx.space_id is None:
        return None
    lock_project(db, ctx.space_id)
    if not valid_owner(db, ctx.space_id, ctx.actor_user_id):
        raise HTTPException(403, "需要空间创建者权限 / Space owner required")
    return ctx.actor_user_id
