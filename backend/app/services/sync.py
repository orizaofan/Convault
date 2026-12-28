"""Incremental conversation & workspace synchronization.

Lets agents and clients keep a local workspace mirror up to date without rebuilding or
re-downloading a full export ZIP every round:
  - Clients pass `since_seq` (the highest message seq already synced) and optional
    `since_state` (the opaque `state_hash` from the previous sync) / `since_updated_at`.
  - When nothing changed (no new messages, edits, deletions, renames, pins, or description
    changes), the server returns `changed: False` immediately in O(1) with a tiny payload.
  - Otherwise it returns only new messages (`seq > since_seq`, paginated), edited messages
    since `since_updated_at`, the current active `seq` list (so deletions are detected), and
    a lightweight SHA-256 attachment manifest whose `relpath` matches full ZIP exports.
    Clients reuse unchanged local blobs by SHA-256 and only download missing bytes.
"""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from ..config import Settings
from ..models import Attachment, Message
from ..security.auth import Principal
from .access import visible_conversation
from .downloads import issue_download
from . import conversations as conv
from . import exports as exp_svc
from . import forwards as fwd_svc


def _parse_iso(ts: str | None) -> datetime | None:
    if not ts or not ts.strip():
        return None
    raw = ts.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(raw)
    except ValueError as exc:
        raise conv.Invalid(f"invalid timestamp: {ts!r}") from exc
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt


def _state_hash(
    *,
    title: str,
    archived_at: str | None,
    description_updated_at: str | None,
    last_seq: int,
    message_count: int,
    attachment_count: int,
    attachment_bytes: int,
    max_edited_at: str | None,
    revision_sum: int,
    pinned_seqs: list[int],
) -> str:
    payload = json.dumps(
        [
            title,
            archived_at,
            description_updated_at,
            last_seq,
            message_count,
            attachment_count,
            attachment_bytes,
            max_edited_at,
            revision_sum,
            pinned_seqs,
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(payload).hexdigest()[:24]


def _serialize_message(
    db: Session,
    p: Principal,
    m: Message,
    quotes: dict[str, dict[str, Any]],
    avatars: dict[int, str],
    senders: dict[str, dict[str, Any]],
) -> dict[str, Any]:
    d = conv.message_dict(m, preloaded_quotes=quotes, author_avatars=avatars, im_senders=senders,
                          collection_sources=p.kind == "user")
    if m.forward and not p.allows(m.forward.get("source_conversation_id", "")):
        d["forward"] = fwd_svc.view(db, m, can_see_source=False)
    d["attachments"] = [
        {
            "id": a["id"],
            "original_name": a["original_name"],
            "size_bytes": a["size_bytes"],
            "sha256": a["sha256"],
            "detected_mime": a["detected_mime"],
            "reported_mime": a["reported_mime"],
            "position": a["position"],
            "relpath": exp_svc.attachment_relpath(m.seq, a["position"], a["original_name"]),
        }
        for a in d["attachments"]
    ]
    return d


def sync_conversation(
    db: Session,
    settings: Settings,
    p: Principal,
    conversation_id: str,
    *,
    since_seq: int = 0,
    since_state: str | None = None,
    since_updated_at: str | None = None,
    edited_after_seq: int | None = None,
    include_download_urls: bool = False,
    limit: int = 200,
) -> dict[str, Any]:
    """Return an incremental delta + SHA-256 attachment manifest for `conversation_id`."""
    c = visible_conversation(db, p, conversation_id)
    if since_seq < 0:
        raise conv.Invalid("since_seq must be >= 0")
    if edited_after_seq is not None and not 0 <= edited_after_seq <= since_seq:
        raise conv.Invalid("edited_after_seq must be between 0 and since_seq")
    limit = max(1, min(int(limit), 200))
    since_dt = _parse_iso(since_updated_at)

    # Single aggregate query for edit/revision state + pinned seqs (fast, indexed by conversation_id).
    agg = db.execute(
        select(
            func.max(Message.edited_at),
            func.coalesce(func.sum(Message.text_revision), 0),
        ).where(Message.conversation_id == c.id)
    ).one()
    max_edited_at = conv.iso(agg[0])
    revision_sum = int(agg[1] or 0)

    pinned_seqs = list(
        db.scalars(
            select(Message.seq)
            .where(Message.conversation_id == c.id, Message.pinned_at.is_not(None))
            .order_by(Message.seq)
        )
    )

    state_hash = _state_hash(
        title=c.title,
        archived_at=conv.iso(c.archived_at),
        description_updated_at=conv.iso(c.description_updated_at),
        last_seq=c.last_seq,
        message_count=c.message_count,
        attachment_count=c.attachment_count,
        attachment_bytes=c.attachment_bytes,
        max_edited_at=max_edited_at,
        revision_sum=revision_sum,
        pinned_seqs=pinned_seqs,
    )

    cursor_out = {
        "max_seq": c.last_seq,
        "state_hash": state_hash,
        "updated_at": conv.iso(c.updated_at),
        "max_edited_at": max_edited_at,
    }

    # Fast no-change path: nothing in this conversation changed since client's last sync.
    if since_state and since_state == state_hash and since_seq >= c.last_seq:
        return {
            "changed": False,
            "conversation_id": c.id,
            "sync_cursor": cursor_out,
            "has_more": False,
            "next_since_seq": c.last_seq,
            "next_edited_after_seq": c.last_seq,
            "new_messages": [],
            "edited_messages": [],
            "attachments": [],
        }

    # Finish scanning historical edits before advancing the new-message watermark. Legacy
    # clients only know how to page new messages, so return their complete set of edits.
    edited_rows: list[Message] = []
    more_edits = False
    if since_seq > (edited_after_seq or 0):
        edit_stmt = select(Message).where(
            Message.conversation_id == c.id, Message.seq <= since_seq,
            Message.seq > (edited_after_seq or 0), Message.edited_at.is_not(None),
        ).order_by(Message.seq)
        if since_dt is not None:
            edit_stmt = edit_stmt.where(Message.edited_at >= since_dt)
        if edited_after_seq is not None:
            edit_stmt = edit_stmt.limit(limit + 1)
        edited_rows = list(db.scalars(edit_stmt))
        if edited_after_seq is not None and len(edited_rows) > limit:
            edited_rows = edited_rows[:limit]
            more_edits = True

    if more_edits:
        new_rows, has_more = [], True
        next_since_seq, next_edited_after_seq = since_seq, edited_rows[-1].seq
    else:
        new_rows, has_more = conv.list_messages(db, c.id, after_seq=since_seq, limit=limit)
        next_since_seq = new_rows[-1].seq if new_rows else since_seq
        next_edited_after_seq = next_since_seq

    # Batch-preload quote previews once across new + edited rows (zero N+1 queries).
    rows = [*new_rows, *edited_rows]
    quotes = conv.preload_quotes(db, c.id, rows)
    avatars = conv.preload_author_avatars(db, rows)
    senders = conv.preload_im_senders(db, rows)
    new_messages = [_serialize_message(db, p, m, quotes, avatars, senders) for m in new_rows]
    edited_messages = [_serialize_message(db, p, m, quotes, avatars, senders) for m in edited_rows]

    from .revisions import result_numbers
    rounds = result_numbers(db, rows)
    for item in new_messages + edited_messages:
        if item["id"] in rounds:
            item["work"]["round"] = rounds[item["id"]]

    # Current active message seqs so client can prune deleted messages accurately.
    active_seqs = list(
        db.scalars(
            select(Message.seq)
            .where(Message.conversation_id == c.id)
            .order_by(Message.seq.asc())
        )
    )

    # Full lightweight active attachment manifest (SHA-256 + relpath matching full exports).
    att_rows = db.execute(
        select(
            Attachment.id,
            Attachment.message_id,
            Message.seq,
            Attachment.position,
            Attachment.original_name,
            Attachment.size_bytes,
            Attachment.sha256,
            Attachment.detected_mime,
            Attachment.reported_mime,
            Attachment.created_at,
        )
        .join(Message, Message.id == Attachment.message_id)
        .where(Attachment.conversation_id == c.id, Attachment.status == "bound")
        .order_by(Message.seq.asc(), Attachment.position.asc())
    ).all()

    new_msg_ids = {m.id for m in new_rows}
    issued_urls = 0
    attachments: list[dict[str, Any]] = []
    for row in att_rows:
        att_id, msg_id, msg_seq, pos, orig_name, size_bytes, sha256, det_mime, rep_mime, created_at = row
        entry: dict[str, Any] = {
            "id": att_id,
            "message_id": msg_id,
            "message_seq": msg_seq,
            "position": pos,
            "original_name": orig_name,
            "relpath": exp_svc.attachment_relpath(msg_seq, pos, orig_name),
            "size_bytes": size_bytes,
            "sha256": sha256,
            "detected_mime": det_mime,
            "reported_mime": rep_mime,
            "created_at": conv.iso(created_at),
        }
        # Optionally attach short-lived capability download URLs for newly arrived attachments (capped at 50).
        if include_download_urls and msg_id in new_msg_ids and issued_urls < 50:
            entry["download"] = issue_download(
                db, settings, p, "attachment", att_id, f"/api/attachments/{att_id}/content"
            )
            issued_urls += 1
        attachments.append(entry)

    detail = conv.conversation_dict(c, detail=True)
    detail["pinned_seqs"] = pinned_seqs

    return {
        "changed": True,
        "conversation_id": c.id,
        "conversation": detail,
        "sync_cursor": {
            **cursor_out,
            "synced_through_seq": next_since_seq,
        },
        "has_more": has_more,
        "next_since_seq": next_since_seq,
        "next_edited_after_seq": next_edited_after_seq,
        "active_message_seqs": active_seqs,
        "new_messages": new_messages,
        "edited_messages": edited_messages,
        "attachments": attachments,
        "content_notice": exp_svc.CONTENT_NOTICE,
        "context_notice": exp_svc.CONTEXT_NOTICE,
    }
