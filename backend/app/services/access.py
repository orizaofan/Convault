"""Object lookup with conversation-scope enforcement, shared by the web API, MCP and /dl.

Every object a reader can reach belongs to a conversation. A scoped token only sees the
conversations granted to it; anything else answers exactly like a missing object (same
NotFound message), so ids, titles and counts of other conversations never leak.
"""

from __future__ import annotations

from ..security import token_permissions

from sqlalchemy.orm import Session

from ..models import ApiToken, Attachment, Conversation, Export
from ..security import token_reaches
from ..security.auth import Principal
from ..security.permissions import EXPORT, READ
from .conversations import NotFound, get_conversation
from .exports import get_export


# The same words whether the conversation is missing or outside the token's scope: existence is not revealed.
NOT_VISIBLE = ("conversation {} not found, or not shared with this token. The owner can share it in Convault "
               "(Settings › 智能体访问令牌 › 编辑范围).")


def visible_conversation(db: Session, p: Principal, conversation_id: str, *, lock: bool = False,
                         need: str = READ) -> Conversation:
    """`need`: the permission the operation requires (checked before the scope)."""
    p.require(need)
    if not p.allows(conversation_id):
        raise NotFound(NOT_VISIBLE.format(conversation_id))
    return get_conversation(db, conversation_id, lock=lock)


def check_conversation(p: Principal, conversation_id: str) -> None:
    if not p.allows(conversation_id):
        raise NotFound(NOT_VISIBLE.format(conversation_id))


def visible_attachment(db: Session, p: Principal, attachment_id: str, *, bound_only: bool) -> Attachment:
    p.require(READ)
    a = db.get(Attachment, attachment_id)
    if a is None or a.status == "deleted" or (bound_only and a.status != "bound") or not p.allows(a.conversation_id):
        raise NotFound(f"attachment {attachment_id} not found")
    return a


def visible_export(db: Session, p: Principal, export_id: str) -> Export:
    p.require(EXPORT)
    e = get_export(db, export_id)
    if not p.allows(e.conversation_id):
        raise NotFound(f"export {export_id} not found")
    return e


def grant_token_allows(db: Session, token_id: str, conversation_id: str, need: str = READ) -> bool:
    """For /dl links minted by a token: do the token's *current* scope and permissions still cover it?"""
    tok = db.get(ApiToken, token_id)
    if tok is None or need not in token_permissions(db, tok):
        return False
    return token_reaches(db, tok, conversation_id)


def visible_search(db: Session, p: Principal, req, base_url: str) -> dict:  # noqa: ANN001
    """Search for the web API and MCP alike: the read permission (export is not needed), then the
    caller's current conversation scope, applied inside the search queries themselves."""
    from .search import search

    p.require(READ)
    if req.conversation_id:
        visible_conversation(db, p, req.conversation_id)
    return search(db, req, only_ids=p.conversation_ids, base_url=base_url)
