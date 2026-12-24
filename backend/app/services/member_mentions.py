"""Shared chat notices are private to a recipient and independent of agent attention."""
from sqlalchemy import delete, func, select
from sqlalchemy.orm import Session

from ..db import get_current_tenant
from ..events import publish_event
from ..models import Conversation, Message, PendingMention, SpaceMember, User
from .conversations import Invalid


def resolve(db: Session, author: int | None, ids: list[int], conversation: Conversation) -> list[dict]:
    ctx = get_current_tenant()
    if (not ctx or not ctx.space_id or not author or author != ctx.actor_user_id
            or author in ids or conversation.archived_at):
        raise Invalid("只能提醒共享会话里的其他成员 / Invalid member mention")
    names = dict(db.execute(
        select(User.id, User.username).join(SpaceMember, SpaceMember.user_id == User.id)
        .where(SpaceMember.space_id == ctx.space_id, User.id.in_(ids),
               User.status == "active", User.disabled_at.is_(None))
        .with_for_update(read=True)
    ).all())
    if names.keys() != set(ids):
        raise Invalid("成员已不可用，请重新选择 / Member unavailable")
    return [{"user_id": uid, "username": names[uid]} for uid in dict.fromkeys(ids)]


def _pending(uid: int, sid: int):
    # Do not resurrect old notices if a member leaves and rejoins.
    return (select(Message.id)
            .join(PendingMention, PendingMention.message_id == Message.id)
            .join(SpaceMember, SpaceMember.user_id == PendingMention.user_id)
            .join(Conversation, Conversation.id == Message.conversation_id)
            .where(PendingMention.user_id == uid, SpaceMember.space_id == sid,
                   Message.created_at >= SpaceMember.joined_at,
                   Conversation.archived_at.is_(None), Conversation.deleted_at.is_(None)))


def next_notice(db: Session, uid: int, sid: int) -> dict | None:
    # Independent of the sidebar page so older conversations remain reachable.
    row = db.execute(_pending(uid, sid).add_columns(
        Message.conversation_id, Message.seq, Message.author_name, Conversation.title,
        func.count().over().label("count"),
    ).order_by(Message.created_at, Message.id).limit(1)).mappings().first()
    return dict(row) if row else None


def annotate(db: Session, uid: int, sid: int, items: list[dict]) -> None:
    ids = [m["id"] for m in items if any(u["user_id"] == uid for u in m.get("mentioned_members", []))]
    if ids:
        pending = set(db.scalars(_pending(uid, sid).where(Message.id.in_(ids))))
        for m in items:
            if m["id"] in pending:
                m["mention_pending"] = True


def seen(db: Session, uid: int, sid: int, mid: str) -> None:
    removed = db.scalar(delete(PendingMention).where(
        PendingMention.user_id == uid, PendingMention.message_id == mid,
    ).returning(PendingMention.message_id))
    if removed:
        publish_event(db, "mention", user_id=uid, space_id=sid, action="seen", message_id=mid)
