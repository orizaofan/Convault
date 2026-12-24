"""Deleting attachments, messages and conversations (web user only; MCP stays read/export only).

Two phases
----------
1. In the request transaction, access is revoked everywhere at once:
   * the attachment becomes a `deleted` tombstone (or the conversation gets `deleted_at`),
     which every reader already excludes: web listings and downloads, MCP, new exports;
     a deleted message's row is removed at once (its attachments become tombstones), so no
     reader can return it;
   * every export that contains the material is set to `revoked` under its row lock, so
     neither its archive nor a build racing with this deletion can be downloaded again;
   * cloud-staged copies of those exports are scheduled for deletion (staging state machine);
   * outstanding /dl capability links for the attachments, exports and staged copies are revoked.
   The conversation row is locked first, the same lock `post_message` and `create_export`
   take, so a deletion and a new export of the same conversation are strictly ordered.

2. The worker purges (`purge_deleted` job, plus the periodic maintenance sweep as a retry):
   original files, thumbnails and revoked export archives are removed from local storage,
   then the tombstone rows. A deleted conversation's rows are removed only once all of its
   staged cloud copies are confirmed deleted; until then it stays hidden and is reported in
   the ops status, and the staging cleanup keeps retrying.

Every attachment owns its own storage key (no content deduplication), so deleting one never
touches another attachment with the same name or bytes.
"""

from __future__ import annotations

import logging
from typing import Any

from sqlalchemy import delete, func, select, update
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import session_scope
from ..events import publish_event
from ..jobs import enqueue
from ..models import (
    ApiToken,
    ApiTokenConversation,
    Attachment,
    ChatBinding,
    Conversation,
    ConversationIngestStream,
    DownloadGrant,
    Export,
    ExportItem,
    InboundEvent,
    Invitation,
    Message,
    StagedObject,
    WorkItem,
    WorkSchedule,
)
from ..staging.service import request_delete
from ..storage.blobs import BlobStore
from .attachments import remove_pdf_previews, sweep_orphan_thumbnails, thumbnail_path, view_path
from .steward import forget_sources
from .conversations import NotFound, get_conversation, iso, message_dict
from .exports import archive_path
from .forwards import lock_forward_graph

log = logging.getLogger(__name__)

LIVE_EXPORT_STATES = ("pending", "building", "ready")


def _revoke_grants(db: Session, scope_kind: str, ids: list[str]) -> None:
    if ids:
        db.execute(
            update(DownloadGrant)
            .where(DownloadGrant.scope_kind == scope_kind, DownloadGrant.scope_id.in_(ids),
                   DownloadGrant.revoked_at.is_(None))
            .values(revoked_at=clock.now())
        )


def _revoke_exports(db: Session, conversation_id: str, message_ids: list[str] | None = None) -> dict[str, int]:
    """Withdraw exports of the conversation (only those containing `message_ids`, if given)."""
    stmt = select(Export).where(Export.conversation_id == conversation_id)
    if message_ids is not None:
        stmt = stmt.where(Export.id.in_(select(ExportItem.export_id).where(ExportItem.message_id.in_(message_ids))))
    exports = list(db.scalars(stmt.order_by(Export.id).with_for_update()))
    now = clock.now()
    revoked = 0
    for e in exports:
        if e.status in LIVE_EXPORT_STATES:
            e.status = "revoked"
            e.error_code = "content_deleted"
            e.error_detail = {"message": "material in this export was deleted by the user"}
            e.completed_at = e.completed_at or now
            revoked += 1
    ids = [e.id for e in exports]
    staged_pending = 0
    if ids:
        staged = list(db.scalars(
            select(StagedObject.id).where(StagedObject.artifact_kind == "export", StagedObject.artifact_id.in_(ids),
                                          StagedObject.state != "deleted")
        ))
        for sid in staged:
            request_delete(db, sid, reason="content_deleted")
        staged_pending = len(staged)
        _revoke_grants(db, "export", ids)
        _revoke_grants(db, "staged", staged)
    return {"exports_revoked": revoked, "staged_copies_pending_deletion": staged_pending}


def _cleanup_report(revoked: dict[str, int]) -> dict[str, Any]:
    return {
        "access_revoked": True,
        "local_files": "scheduled",  # removed by the worker shortly; see the ops status
        **revoked,
        "note": "Access is revoked immediately. Original files are removed from storage by the background "
                "worker; cloud-staged copies are deleted by the staging cleanup and retried on failure. "
                "Copies already downloaded into external agent workspaces are not affected.",
    }


def delete_attachment(
    db: Session,
    attachment_id: str,
    *,
    actor_user_id: int | None = None,
    can_moderate: bool = True,
) -> dict[str, Any]:
    from ..security.permissions import PermissionDenied

    lock_forward_graph(db, deleting=True)
    a = db.get(Attachment, attachment_id)
    if a is None or a.status == "deleted":
        raise NotFound(f"attachment {attachment_id} not found")
    conv = get_conversation(db, a.conversation_id, lock=True)
    a = db.scalar(select(Attachment).where(Attachment.id == attachment_id).with_for_update().execution_options(populate_existing=True))
    if a is None or a.status == "deleted":
        raise NotFound(f"attachment {attachment_id} not found")
    if not can_moderate and a.message_id:
        parent_msg = db.get(Message, a.message_id)
        if parent_msg is None or actor_user_id is None or parent_msg.author_user_id != actor_user_id:
            raise PermissionDenied("仅消息作者或空间管理员可删除此附件 / only the message author or space admin can delete this attachment")
    was_bound = a.status == "bound"
    a.status = "deleted"
    a.deleted_at = clock.now()
    _revoke_grants(db, "attachment", [a.id])
    revoked = {"exports_revoked": 0, "staged_copies_pending_deletion": 0}
    msg = None
    if was_bound and a.message_id:
        conv.attachment_count = max(0, conv.attachment_count - 1)
        conv.attachment_bytes = max(0, conv.attachment_bytes - a.size_bytes)
        msg = db.get(Message, a.message_id)
        if msg is not None:
            msg.deleted_attachment_count += 1
        revoked = _revoke_exports(db, conv.id, [a.message_id])
    forget_sources(db, [attachment_id], conversation_id=conv.id)
    enqueue(db, "purge_deleted", {}, max_attempts=5)
    db.flush()
    out: dict[str, Any] = {"ok": True, "attachment_id": attachment_id, "cleanup": _cleanup_report(revoked)}
    if msg is not None:
        db.refresh(msg, ["attachments"])
        out["message"] = message_dict(msg)
    return out


def delete_message(
    db: Session,
    message_id: str,
    *,
    actor_user_id: int | None = None,
    can_moderate: bool = True,
) -> dict[str, Any]:
    """Delete one whole message with its attachments. The conversation's counts drop exactly once:
    the message row is locked, and a second (concurrent or repeated) request finds nothing."""
    from ..security.permissions import PermissionDenied

    lock_forward_graph(db, deleting=True)
    m = db.get(Message, message_id)
    if m is None:
        raise NotFound(f"message {message_id} not found")
    if not can_moderate and (actor_user_id is None or m.author_user_id != actor_user_id):
        raise PermissionDenied("仅消息作者或空间管理员可删除此消息 / only the message author or space admin can delete this message")
    from .review_sources import forget_message
    forget_message(db, m)
    conv = get_conversation(db, m.conversation_id, lock=True)
    m = db.scalar(select(Message).where(Message.id == message_id).with_for_update()
                  .execution_options(populate_existing=True))
    if m is None:
        raise NotFound(f"message {message_id} not found")
    now = clock.now()
    atts = list(db.scalars(select(Attachment).where(Attachment.message_id == m.id).with_for_update()))
    bound = [a for a in atts if a.status == "bound"]
    # Exports first: their membership rows go with the message (ON DELETE CASCADE).
    revoked = _revoke_exports(db, conv.id, [m.id])
    for a in atts:
        if a.status != "deleted":
            a.status = "deleted"
            a.deleted_at = now
        a.message_id = None  # the tombstone outlives the message until the worker purges it
    _revoke_grants(db, "attachment", [a.id for a in bound])
    conv.message_count = max(0, conv.message_count - 1)
    conv.attachment_count = max(0, conv.attachment_count - len(bound))
    conv.attachment_bytes = max(0, conv.attachment_bytes - sum(a.size_bytes for a in bound))
    # The IM audit log keeps event metadata but not the deleted message content.
    db.execute(update(InboundEvent).where(InboundEvent.message_id == m.id).values(normalized={"content_deleted": True}))
    seq = m.seq
    forget_sources(db, [m.id, *(a.id for a in atts)], conversation_id=conv.id)
    source_work_item_id = m.work_item_id
    from .corrections import invalidate
    invalidate(db, m)
    db.delete(m)
    db.flush()
    conv.last_message_at = db.scalar(select(func.max(Message.created_at)).where(Message.conversation_id == conv.id))
    enqueue(db, "purge_deleted", {}, max_attempts=5)
    db.flush()
    publish_event(db, "message", conv.id, seq=seq, action="deleted", work_item_id=source_work_item_id)
    return {"ok": True, "message_id": message_id, "conversation_id": conv.id, "seq": seq,
            "deleted": {"messages": 1, "attachments": len(bound)}, "cleanup": _cleanup_report(revoked)}


def delete_conversation(db: Session, conversation_id: str) -> dict[str, Any]:
    lock_forward_graph(db, deleting=True)
    conv = get_conversation(db, conversation_id, lock=True)
    now = clock.now()
    conv.deleted_at = now
    counts = {"messages": conv.message_count, "attachments": conv.attachment_count}
    att_ids = list(db.scalars(
        select(Attachment.id).where(Attachment.conversation_id == conv.id, Attachment.status != "deleted").with_for_update()
    ))
    if att_ids:
        db.execute(update(Attachment).where(Attachment.id.in_(att_ids)).values(status="deleted", deleted_at=now))
    _revoke_grants(db, "attachment", att_ids)
    revoked = _revoke_exports(db, conv.id)
    msg_ids = list(db.scalars(select(Message.id).where(Message.conversation_id == conv.id)))
    forget_sources(db, [conv.id, *msg_ids, *att_ids,
                        *db.scalars(select(WorkItem.id).where(WorkItem.conversation_id == conv.id))],
                   conversation_id=conv.id)
    from . import traces as trace_svc

    trace_svc.forget_conversation(db, conv.id)
    # New IM messages from a bound chat start a fresh conversation instead of reviving this one.
    db.execute(delete(ChatBinding).where(ChatBinding.conversation_id == conv.id))
    db.execute(delete(WorkSchedule).where(WorkSchedule.conversation_id == conv.id))
    db.execute(
        update(ConversationIngestStream)
        .where(ConversationIngestStream.conversation_id == conv.id, ConversationIngestStream.revoked_at.is_(None))
        .values(revoked_at=now)
    )
    # Auto-revoke participant tokens issued by invitations for this conversation when they have no
    # other active conversation grants (avoids leaving dead active tokens in Settings).
    inv_ids = list(db.scalars(select(Invitation.id).where(Invitation.conversation_id == conv.id)))
    from ..security.permissions import in_shared_space
    if inv_ids and in_shared_space():
        # Accepted credentials belong to the space and remain manageable in Settings.
        db.execute(update(Invitation).where(Invitation.id.in_(inv_ids), Invitation.revoked_at.is_(None))
                   .values(revoked_at=now))
    elif inv_ids:
        other_active = (
            select(ApiTokenConversation.token_id)
            .join(Conversation, Conversation.id == ApiTokenConversation.conversation_id)
            .where(Conversation.id != conv.id, Conversation.deleted_at.is_(None))
        )
        db.execute(
            update(ApiToken)
            .where(
                ApiToken.invitation_id.in_(inv_ids),
                ApiToken.revoked_at.is_(None),
                ApiToken.all_but_private.is_(False),
                ApiToken.id.not_in(other_active),
            )
            .values(revoked_at=now)
        )
    enqueue(db, "purge_deleted", {}, max_attempts=5)
    db.flush()
    publish_event(db, "conversation", conv.id, action="deleted")
    return {"ok": True, "conversation_id": conv.id, "deleted": counts, "cleanup": _cleanup_report(revoked)}


# --------------------------------------------------------------------- purge


def purge_deleted(settings: Settings, store: BlobStore, *, limit: int = 500) -> dict[str, int]:
    """Worker: remove the files and rows of deleted material. Idempotent; safe to retry."""
    stats = {"attachments_purged": 0, "archives_removed": 0, "conversations_removed": 0,
             "conversations_waiting_for_staging": 0, "orphan_thumbnails_removed": 0, "errors": 0}

    with session_scope() as db:
        # Uploads that slipped into a conversation while it was being deleted.
        deleted_convs = select(Conversation.id).where(Conversation.deleted_at.is_not(None))
        db.execute(
            update(Attachment)
            .where(Attachment.conversation_id.in_(deleted_convs), Attachment.status != "deleted")
            .values(status="deleted", deleted_at=clock.now())
        )

    with session_scope() as db:
        rows = list(db.scalars(
            select(Attachment).where(Attachment.status == "deleted").order_by(Attachment.deleted_at)
            .with_for_update(skip_locked=True).limit(limit)
        ))
        for a in rows:
            try:
                store.delete(a.storage_key)
                thumbnail_path(settings, a.id).unlink(missing_ok=True)
                view_path(settings, a.id).unlink(missing_ok=True)
                remove_pdf_previews(settings, a.id)
                if store.exists(a.storage_key):
                    raise OSError("file still present after delete")
            except OSError as e:
                stats["errors"] += 1
                log.warning("purge of attachment %s failed: %s", a.id, e)
                continue  # tombstone stays; retried on the next run
            db.delete(a)
            stats["attachments_purged"] += 1

    with session_scope() as db:
        for e in db.scalars(
            select(Export).where(Export.status.in_(("revoked", "expired")), Export.archive_key.is_not(None))
            .with_for_update(skip_locked=True).limit(limit)
        ):
            try:
                archive_path(settings, e.id).unlink(missing_ok=True)
                (settings.exports_dir / f"{e.id}.zip.part").unlink(missing_ok=True)
            except OSError as err:
                stats["errors"] += 1
                log.warning("removing archive of revoked export %s failed: %s", e.id, err)
                continue
            e.archive_key = None
            stats["archives_removed"] += 1

    with session_scope() as db:
        for c in db.scalars(
            select(Conversation).where(Conversation.deleted_at.is_not(None))
            .with_for_update(skip_locked=True).limit(50)
        ):
            if db.scalar(select(func.count()).select_from(Attachment).where(Attachment.conversation_id == c.id)):
                continue  # files not purged yet
            export_ids = list(db.scalars(select(Export.id).where(Export.conversation_id == c.id)))
            if db.scalar(select(func.count()).select_from(Export).where(
                    Export.conversation_id == c.id, Export.archive_key.is_not(None))):
                continue
            if export_ids and db.scalar(select(func.count()).select_from(StagedObject).where(
                    StagedObject.artifact_kind == "export", StagedObject.artifact_id.in_(export_ids),
                    StagedObject.state != "deleted")):
                stats["conversations_waiting_for_staging"] += 1
                continue
            if export_ids:
                # The staging rows stay as the deletion record; drop the conversation title from them.
                db.execute(update(StagedObject).where(StagedObject.artifact_kind == "export",
                                                      StagedObject.artifact_id.in_(export_ids))
                           .values(object_name="[deleted conversation]"))
                db.execute(delete(Export).where(Export.id.in_(export_ids)))  # export_items cascade
            msg_ids = select(Message.id).where(Message.conversation_id == c.id)
            # The IM audit log keeps event metadata but not the deleted message content.
            db.execute(update(InboundEvent).where(InboundEvent.message_id.in_(msg_ids))
                       .values(normalized={"content_deleted": True}))
            db.execute(delete(ExportItem).where(ExportItem.message_id.in_(msg_ids)))
            db.execute(delete(Message).where(Message.conversation_id == c.id))
            db.delete(c)
            stats["conversations_removed"] += 1

    with session_scope() as db:
        stats["orphan_thumbnails_removed"] = sweep_orphan_thumbnails(db, settings)
    return stats


def deletion_status(db: Session) -> dict[str, Any]:
    """For the ops status: deletions whose physical cleanup has not finished yet."""
    pending_atts = int(db.scalar(select(func.count()).select_from(Attachment).where(Attachment.status == "deleted")) or 0)
    convs = list(db.execute(select(Conversation.id, Conversation.deleted_at).where(Conversation.deleted_at.is_not(None))
                            .order_by(Conversation.deleted_at).limit(50)).all())
    waiting = []
    for cid, deleted_at in convs:
        export_ids = select(Export.id).where(Export.conversation_id == cid)
        staged = [
            {"id": o.id, "provider": o.provider, "state": o.state, "delete_attempts": o.delete_attempts,
             "last_error": o.last_error}
            for o in db.scalars(select(StagedObject).where(StagedObject.artifact_kind == "export",
                                                           StagedObject.artifact_id.in_(export_ids),
                                                           StagedObject.state != "deleted"))
        ]
        waiting.append({"conversation_id": cid, "deleted_at": iso(deleted_at), "staged_copies_pending": staged})
    return {"attachment_files_pending_removal": pending_atts, "deleted_conversations_pending_removal": waiting}
