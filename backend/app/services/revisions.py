"""Revisions of one deliverable: attachment B declares that it revises attachment A.

Only declared links count: an executor names the file its upload revises (submit_work_result), or
the web admin links two existing files. Nothing is inferred from file names or from belonging to
the same task. A file without a link has "no known relationship".

- Each revision is its own attachment (own id, original bytes, sha256); nothing is overwritten.
- A link may only point to a live file of the same conversation, so it never reaches data the
  linking party could not already see, and never grants anything.
- The family is identified by its first file's id (revision_group_id), so deleting any member keeps
  the others together; a deleted member shows as unavailable without name or preview.
- A revision made from an older version says so (based_on_older), instead of looking like an edit
  of the newest one. The family is a list ordered by time, not a branch editor.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy import func, or_, select, update
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..models import Attachment, Message, UploadSession
from ..security.auth import Principal
from ..security.permissions import READ
from . import conversations as conv_svc
from .conversations import Invalid, NotFound, iso, preview_kind, readable_as_text

MAX_NOTE = 500


def clean_note(note: str | None) -> str | None:
    t = " ".join((note or "").split())[:MAX_NOTE]
    return t or None


def _family_id(a: Attachment) -> str:
    return a.revision_group_id or a.id


def _base(db: Session, conversation_id: str, base_id: str) -> Attachment:
    base = db.get(Attachment, base_id)
    if base is None or base.status != "bound" or base.conversation_id != conversation_id:
        raise Invalid(f"revises_attachment_id {base_id!r}: no such file in this conversation (a revision can only "
                      "revise a file of the same conversation that is attached to a message)")
    return base


def declare(db: Session, new: Attachment, base_id: str, note: str | None) -> None:
    """`new` (just stored, not linked yet) revises `base_id`."""
    base = _base(db, new.conversation_id, base_id)
    if base.id == new.id:
        raise Invalid("a file cannot revise itself")
    group = _family_id(base)
    base.revision_group_id = group
    new.revises_attachment_id, new.revision_group_id, new.revision_note = base.id, group, clean_note(note)


def return_copy(db: Session, p: Principal, settings: Settings, conversation_id: str, attachment_id: str,
                revises_attachment_id: str, client_message_id: str) -> tuple[Message, bool]:
    from .access import visible_conversation
    from .uploads import mark_attached

    conversation = visible_conversation(db, p, conversation_id, lock=True)
    if conversation.archived_at:
        raise Invalid("会话已归档 / Conversation archived")
    parent = db.scalar(select(Attachment).where(
        Attachment.id == revises_attachment_id, Attachment.conversation_id == conversation_id,
        Attachment.status == "bound").with_for_update())
    if parent is None:
        raise NotFound("原文件不可用 / Original file unavailable")
    author = p.user_id if p.space_id is not None else None
    # Lock resumable uploads before binding. Legacy one-shot uploads have
    # no session owner and are accepted only inside a personal workspace.
    upload = db.scalar(select(UploadSession).where(UploadSession.attachment_id == attachment_id).with_for_update())
    if (upload is None and p.space_id is not None) or (upload and upload.user_id != p.user_id):
        raise NotFound("修订文件不可用 / Revision unavailable")
    message, created = conv_svc.post_message(
        db, conversation_id, "", [attachment_id], client_message_id=client_message_id,
        reply_to_message_id=parent.message_id, author_user_id=author, author_name=p.username if author else None,
        max_chars=settings.max_message_chars, max_attachments=settings.max_attachments_per_message)
    if not created:
        if (message.author_user_id != author or len(message.attachments) != 1
                or message.attachments[0].id != attachment_id
                or message.attachments[0].revises_attachment_id != parent.id
                or message.attachments[0].status != "bound"):
            raise Invalid("提交记录已变化 / Revision request changed")
    else:
        if upload and (upload.status != "ready" or upload.expires_at <= clock.now()):
            raise Invalid("上传已失效 / Upload no longer available")
        revision = message.attachments[0]
        if revision.sha256 == parent.sha256:
            raise Invalid("文件内容未变化 / File unchanged")
        declare(db, revision, parent.id, None)
        mark_attached(db, [revision.id])
        db.flush()
    return message, created


def link(db: Session, attachment_id: str, base_id: str | None, note: str | None) -> dict[str, Any]:
    """Web admin: declare (or, with base_id None, remove) a link for an existing file. Historical
    files are never linked automatically; this is the explicit action for when it is wanted."""
    a = db.scalar(select(Attachment).where(Attachment.id == attachment_id).with_for_update())
    if a is None or a.status != "bound":
        raise NotFound(f"attachment {attachment_id} not found")
    if base_id is None:
        if a.revises_attachment_id is None:
            return {"linked": False}
        if db.scalar(select(Attachment.id).where(Attachment.revises_attachment_id == a.id).limit(1)):
            raise Invalid("later revisions are based on this file; unlink them first")
        group = a.revision_group_id
        a.revises_attachment_id = a.revision_group_id = a.revision_note = None
        # A first file left without revisions is a plain file again.
        if group and not db.scalar(select(Attachment.id).where(Attachment.revision_group_id == group,
                                                               Attachment.id != group).limit(1)):
            db.execute(update(Attachment).where(Attachment.id == group).values(revision_group_id=None))
        return {"linked": False}
    if a.revises_attachment_id is not None:
        raise Invalid("this file is already linked as a revision; remove that link first")
    base = _base(db, a.conversation_id, base_id)
    if base.id == a.id or _family_id(base) == _family_id(a):
        raise Invalid("these files are already in the same revision family")
    group, old = _family_id(base), _family_id(a)
    base.revision_group_id = group
    # The file's own later revisions (if any) join the family with it.
    db.execute(update(Attachment).where(or_(Attachment.revision_group_id == old, Attachment.id == old))
               .values(revision_group_id=group))
    a.revises_attachment_id, a.revision_note = base.id, clean_note(note)
    db.flush()
    return {"linked": True, "group_id": group}


def result_numbers(db: Session, messages: list[Message]) -> dict[str, int]:
    """Rank all deliveries of affected tasks before restricting to the requested page."""
    targets = {m.id: m.work_item_id for m in messages
               if m.work_item_id and (m.work or {}).get("kind") == "result"}
    if not targets:
        return {}
    numbered = select(Message.id, func.row_number().over(
        partition_by=Message.work_item_id, order_by=Message.seq).label("number")
    ).where(Message.work_item_id.in_(set(targets.values())),
            Message.work["kind"].astext == "result").subquery()
    return dict(db.execute(select(numbered).where(numbered.c.id.in_(targets.keys()))).all())


def result_round(db: Session, m: Message | None) -> dict[str, Any] | None:
    """The task round a result message is (第 n 轮: its position among the work item's results) and the
    deliverables submitted with it. Rounds group files; they say nothing about file revisions."""
    if m is None or not m.work_item_id or (m.work or {}).get("kind") != "result":
        return None
    number = result_numbers(db, [m]).get(m.id)
    if number is None:
        return None
    return {"number": number, "work_item_id": m.work_item_id, "message_id": m.id, "seq": m.seq,
            "files": [{"attachment_id": a.id, "original_name": a.original_name, "preview": preview_kind(a)}
                      for a in m.attachments]}


def _actor(db: Session, a: Attachment) -> dict[str, Any] | None:
    m = db.get(Message, a.message_id) if a.message_id else None
    if m is None:
        return None
    if m.source_kind == "agent":
        return {"kind": "token", "token_id": m.created_by_token_id, "name": (m.sender or {}).get("token_name")}
    if m.source_kind == "im":
        return {"kind": "im", "provider": m.provider}
    return {"kind": "user"}


def family(db: Session, p: Principal, attachment_id: str) -> dict[str, Any]:
    """All declared revisions around one file, oldest first, as far as the caller may see them."""
    p.require(READ)
    a = db.get(Attachment, attachment_id)
    if a is None or a.status == "deleted" or not p.allows(a.conversation_id):
        raise NotFound(f"attachment {attachment_id} not found")
    if not a.revision_group_id:
        rows = [a]
    else:
        g = a.revision_group_id
        rows = list(db.scalars(select(Attachment).where(
            or_(Attachment.revision_group_id == g, Attachment.id == g),
            Attachment.conversation_id == a.conversation_id, Attachment.status != "staged")
            .order_by(Attachment.created_at, Attachment.id)))
    # A deleted file is purged by the worker; the version that declared it as its base still names it,
    # so it keeps its place in the list (as unavailable) and later versions keep their numbers.
    present = {r.id for r in rows}
    order: list[Attachment | str] = []
    for r in rows:
        if r.revises_attachment_id and r.revises_attachment_id not in present and r.revises_attachment_id not in order:
            order.append(r.revises_attachment_id)
        order.append(r)
    version = {(x if isinstance(x, str) else x.id): i + 1 for i, x in enumerate(order)}
    created = {r.id: r.created_at for r in rows}
    out = []
    for r in order:
        if isinstance(r, str) or r.status != "bound":
            rid = r if isinstance(r, str) else r.id
            out.append({"version": version[rid], "attachment_id": rid, "available": False, "reason": "deleted"})
            continue
        m = db.get(Message, r.message_id) if r.message_id else None
        base = r.revises_attachment_id
        item: dict[str, Any] = {
            "version": version[r.id], "attachment_id": r.id, "available": True, "original_name": r.original_name,
            "size_bytes": r.size_bytes, "sha256": r.sha256, "mime": r.detected_mime or r.reported_mime,
            "preview": preview_kind(r), "text_preview": readable_as_text(r), "image_width": r.image_width, "image_height": r.image_height,
            "created_at": iso(r.created_at), "message_id": r.message_id, "seq": m.seq if m else None,
            "work_item_id": m.work_item_id if m else None, "by": _actor(db, r), "change_note": r.revision_note,
            "author_user_id": m.author_user_id if m else None,
            "author_name": m.author_name if m else None,
            # The submitting message's own words (shown when no change note was declared; never rewritten).
            "message_text": conv_svc.text_preview(m.text, 600) if m and m.text else None,
            "round": result_round(db, m),
            "role": (r.provenance or {}).get("role", "original"), "revises_attachment_id": base,
        }
        if base:
            item["based_on_version"] = version.get(base)  # None: that version was deleted and purged
            item["based_on_available"] = base in present and next(x for x in rows if x.id == base).status == "bound"
            # Honest about edits of an older version: another revision existed in between.
            item["based_on_older"] = base in created and any(
                created[base] < created[o] < r.created_at for o in created if o not in (base, r.id))
        out.append(item)
    return {"attachment_id": a.id, "conversation_id": a.conversation_id,
            "linked": bool(a.revision_group_id), "versions": out,
            "latest_attachment_id": next((x["attachment_id"] for x in reversed(out) if x["available"]), None)}
