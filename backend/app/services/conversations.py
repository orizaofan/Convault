"""Conversation application services, shared by the web API, MCP and IM ingestion."""

from __future__ import annotations

import base64
import json
from collections.abc import Collection
from dataclasses import dataclass, field
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import and_, case, func, or_, select, true, update
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.orm import Session, raiseload

from .. import clock
from ..events import publish_event
from ..models import ApiToken, Attachment, Conversation, Message, WorkItem
from .boards import BoardSnapshot


class NotFound(Exception):
    pass


class Invalid(Exception):
    pass


class EditConflict(Exception):
    """The message changed since the editor loaded it; `current` is the message as it is now."""

    def __init__(self, current: dict[str, Any]):
        super().__init__("这条消息已被另一处修改 / the message was changed elsewhere since you started editing")
        self.current = current


def iso(dt: datetime | None) -> str | None:
    # PostgreSQL returns timestamptz in the connection zone. A re-read must
    # serialize identically to the UTC timestamp returned immediately on write.
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.isoformat()
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z")


# ------------------------------------------------------------------ serialize


def conversation_dict(c: Conversation, *, detail: bool = False) -> dict[str, Any]:
    """`detail` adds the description (left out of listings to keep them small)."""
    d = {
        "id": c.id,
        "title": c.title,
        "created_at": iso(c.created_at),
        "updated_at": iso(c.updated_at),
        "last_message_at": iso(c.last_message_at),
        "archived": c.archived_at is not None,
        "archived_at": iso(c.archived_at),
        "message_count": c.message_count,
        "attachment_count": c.attachment_count,
        "attachment_bytes": c.attachment_bytes,
        "last_seq": c.last_seq,
        "created_via": c.created_via,
        "has_description": bool(c.description),
        "private": c.private,
        "auto_index": c.auto_index,
    }
    if detail:
        d["description"] = c.description
        d["description_updated_at"] = iso(c.description_updated_at)
    return d


def avatar_members(db: Session, conversation_ids: list[str]) -> dict[str, list[str]]:
    """Public identities for the web UI, including completed work after notices disappear.

    Bound both indexed lookups per visible conversation. A newer user message must
    not displace a team, and a grant alone never makes a token a participant.
    """
    if not conversation_ids:
        return {}
    tasks = (
        select(WorkItem.executor_token_id.label("tid"), WorkItem.updated_at.label("at"))
        .where(WorkItem.conversation_id == Conversation.id, WorkItem.status != "cancelled",
               WorkItem.executor_token_id.is_not(None))
        .order_by(WorkItem.updated_at.desc(), WorkItem.id).limit(10).lateral()
    )
    messages = (
        select(Message.created_by_token_id.label("tid"), Message.created_at.label("at"), Message.source_kind)
        .where(Message.conversation_id == Conversation.id)
        .order_by(Message.seq.desc()).limit(32).lateral()
    )
    visible = Conversation.id.in_(conversation_ids)
    participants = (
        select(Conversation.id, tasks.c.tid, tasks.c.at).join(tasks, true()).where(visible)
        .union_all(select(Conversation.id, messages.c.tid, messages.c.at).join(messages, true())
                   .where(visible, messages.c.source_kind == "agent", messages.c.tid.is_not(None)))
        .subquery()
    )
    rows = select(participants).order_by(participants.c.at.desc(), participants.c.tid)
    members: dict[str, list[str]] = {}
    for cid, tid, _ in db.execute(rows):
        group = members.setdefault(cid, [])
        if len(group) < 5 and tid not in group:
            group.append(tid)
    return members


def last_messages(db: Session, conversation_ids: list[str]) -> dict[str, dict[str, Any]]:
    """The newest message of each conversation, for list previews: who spoke (the verified token
    name for agents, never the self-reported label), the first line of text, or the file count."""
    if not conversation_ids:
        return {}
    rows = list(
        db.scalars(
            select(Message)
            .options(raiseload(Message.attachments))
            .where(Message.conversation_id.in_(conversation_ids))
            .ext(distinct_on(Message.conversation_id))
            .order_by(Message.conversation_id, Message.seq.desc())
        )
    )
    msg_ids = [m.id for m in rows]
    file_counts = (
        dict(
            db.execute(
                select(Attachment.message_id, func.count(Attachment.id))
                .where(Attachment.message_id.in_(msg_ids), Attachment.status != "deleted")
                .group_by(Attachment.message_id)
            ).all()
        )
        if msg_ids
        else {}
    )
    token_ids = {m.created_by_token_id for m in rows if m.source_kind == "agent" and m.created_by_token_id}
    names = dict(db.execute(select(ApiToken.id, ApiToken.name).where(ApiToken.id.in_(token_ids))).all()) if token_ids else {}
    out: dict[str, dict[str, Any]] = {}
    for m in rows:
        if m.source_kind == "agent":
            speaker, kind = names.get(m.created_by_token_id, "智能体"), "agent"
        elif m.source_kind == "im":
            s = m.sender or {}
            speaker, kind = s.get("display_name") or s.get("name") or s.get("username") or m.provider or "IM", "im"
        else:
            speaker, kind = m.author_name or "你", "user"
        line = next((ln.strip() for ln in (m.text or "").splitlines() if ln.strip()), "")
        files = int(file_counts.get(m.id, 0))
        out[m.conversation_id] = {
            "seq": m.seq,
            "speaker": speaker,
            "speaker_kind": kind,
            "work_kind": (m.work or {}).get("kind"),
            "token_id": m.created_by_token_id if kind == "agent" else None,
            "text": line[:120],
            "file_count": files,
            "at": iso(m.created_at),
        }
    return out


SVG_TEXT_MIMES = (None, "text/plain", "text/xml", "application/xml", "image/svg+xml")


def is_svg(a: Attachment) -> bool:
    """Named or declared SVG whose bytes sniffed as text; the preview renderer validates the content.
    SVG is never served inline: only a rasterized, re-encoded preview is (services/attachments.py)."""
    named = a.original_name.lower().endswith(".svg") or (a.reported_mime or "").lower() == "image/svg+xml"
    return named and a.detected_mime in SVG_TEXT_MIMES


# Videos the app plays in a <video> element (by the server-detected type); others download.
INLINE_VIDEO_MIMES = {"video/mp4", "video/webm", "video/quicktime"}
# Audio formats playable inline in <audio> without plugin execution.
INLINE_AUDIO_MIMES = {
    "audio/mpeg", "audio/mp3", "audio/mp4", "audio/m4a", "audio/x-m4a",
    "audio/wav", "audio/x-wav", "audio/wave", "audio/ogg", "audio/webm", "audio/flac", "audio/aac",
}


def is_inline_video(a: Attachment) -> bool:
    return a.status != "deleted" and a.detected_mime in INLINE_VIDEO_MIMES


def is_inline_audio(a: Attachment) -> bool:
    return a.status != "deleted" and a.detected_mime in INLINE_AUDIO_MIMES


def is_previewable_zip(a: Attachment) -> bool:
    """Plain .zip archives (excluding Office OOXML .docx/.pptx/.xlsx) whose directory can be inspected safely."""
    return (
        a.status != "deleted"
        and a.detected_mime == "application/zip"
        and a.original_name.lower().endswith(".zip")
    )


_OFFICE_MIMES = {
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}
_OFFICE_EXTS = ("pptx", "docx", "xlsx")


def office_preview_kind(a: Attachment) -> str | None:
    """Return 'pptx' | 'docx' | 'xlsx' if this attachment is a previewable OOXML Office document."""
    if a.status == "deleted":
        return None
    if a.detected_mime == "application/vnd.openxmlformats-officedocument.presentationml.presentation":
        return "pptx"
    if a.detected_mime == "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
        return "docx"
    if a.detected_mime == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
        return "xlsx"
    if a.detected_mime in (None, "application/zip", "application/octet-stream"):
        low = a.original_name.lower()
        for ext in _OFFICE_EXTS:
            if low.endswith(f".{ext}"):
                return ext
    return None


def preview_kind(a: Attachment) -> str | None:
    """How the web app can show this file: "image" | "gif" | "svg" | "video" | "audio" | "pdf" | "archive" | "office" | None."""
    if is_inline_video(a):
        return "video"
    if is_inline_audio(a):
        return "audio"
    if is_inline_image(a):
        return "gif" if a.detected_mime == "image/gif" else "image"
    if is_svg(a) and a.preview_status != "failed":
        return "svg"
    if a.status != "deleted" and a.detected_mime == "application/pdf":
        return "pdf"
    if office_preview_kind(a) is not None:
        return "office"
    if is_previewable_zip(a):
        return "archive"
    return None


# Readable as text in the web viewer (GET /api/attachments/{id}/text checks the bytes again). The detected
# type decides: text/* and these are text; a detected binary type never is, whatever the name; no detected
# type (GB18030 or UTF-16 text, an empty file, UTF-8 cut mid-character at the sniffing limit) falls back to
# the extension.
TEXT_APP_MIMES = {"application/json", "application/xml", "application/yaml", "application/x-yaml", "application/toml",
                  "application/javascript", "application/x-sh", "application/x-ndjson", "application/sql"}
TEXT_EXTENSIONS = {
    "txt", "text", "md", "markdown", "rst", "csv", "tsv", "json", "jsonl", "ndjson", "yaml", "yml", "toml", "ini",
    "cfg", "conf", "config", "env.example", "properties", "log", "xml", "html", "htm", "css", "scss", "less", "js",
    "mjs", "cjs", "jsx", "ts", "tsx", "py", "rb", "php", "sh", "bash", "zsh", "fish", "ps1", "bat", "sql", "rs",
    "go", "java", "kt", "kts", "swift", "c", "h", "cc", "cpp", "hpp", "cs", "m", "mm", "scala", "lua", "pl", "r",
    "dart", "vue", "svelte", "graphql", "proto", "gradle", "dockerfile", "makefile", "gitignore", "editorconfig",
    "srt", "vtt", "tex", "bib", "diff", "patch", "lock",
}


def readable_as_text(a: Attachment) -> bool:
    return text_by_type(a.detected_mime, a.original_name)


def text_by_type(detected_mime: str | None, original_name: str) -> bool:
    mime = (detected_mime or "").lower()
    if mime.startswith("text/") or mime in TEXT_APP_MIMES:
        return True
    if mime:
        return False
    name = original_name.lower()
    ext = name.rsplit(".", 1)[-1] if "." in name else name  # Dockerfile, Makefile
    return ext in TEXT_EXTENSIONS


def attachment_dict(a: Attachment) -> dict[str, Any]:
    return {
        "id": a.id,
        "conversation_id": a.conversation_id,
        "message_id": a.message_id,
        "status": a.status,
        "position": a.position,
        "original_name": a.original_name,
        "reported_mime": a.reported_mime,
        "detected_mime": a.detected_mime,
        "size_bytes": a.size_bytes,
        "sha256": a.sha256,
        "created_at": iso(a.created_at),
        "source_kind": a.source_kind,
        "provenance": a.provenance,
        "image_width": a.image_width,
        "image_height": a.image_height,
        "previewable_image": preview_kind(a) in ("image", "gif", "svg"),  # has a still thumbnail
        "preview": preview_kind(a),
        "text_preview": a.status != "deleted" and readable_as_text(a),
        "revision": revision_tag(a),
    }


def revision_tag(a: Attachment) -> dict[str, Any] | None:
    """Declared revision link (services/revisions.py); None = no relationship recorded."""
    if not a.revision_group_id:
        return None
    return {"group_id": a.revision_group_id, "revises_attachment_id": a.revises_attachment_id, "note": a.revision_note}


def preload_author_avatars(db: Session, rows: list[Message]) -> dict[int, str]:
    """Batch-load versioned avatar URLs for shared-space human message authors."""
    from .avatars import avatar_url_for
    from ..models import User

    uids = {m.author_user_id for m in rows if m.author_user_id is not None}
    if not uids:
        return {}
    out: dict[int, str] = {}
    for uid, rev in db.execute(select(User.id, User.avatar_rev).where(User.id.in_(list(uids)), User.avatar_rev > 0)).all():
        url = avatar_url_for(int(uid), int(rev))
        if url:
            out[int(uid)] = url
    return out


def preload_im_senders(db: Session, rows: list[Message]) -> dict[str, dict[str, Any]]:
    """Resolve paired owner attribution for legacy private IM messages stored without `sender`."""
    from ..models import ImConnection, User

    conn_ids = {m.connection_id for m in rows if m.source_kind == "im" and not m.sender and m.connection_id}
    if not conn_ids:
        return {}
    out: dict[str, dict[str, Any]] = {}
    for cid, username, cfg in db.execute(
        select(ImConnection.id, User.username, ImConnection.config)
        .join(User, User.id == ImConnection.target_user_id)
        .where(ImConnection.id.in_(list(conn_ids)))
    ).all():
        conf = cfg or {}
        if conf.get("private_box") and username:
            paired = conf.get("paired")
            ext_id = paired[1] if isinstance(paired, list) and len(paired) >= 2 else None
            out[str(cid)] = {"display_name": str(username), "username": str(username), "external_id": ext_id}
    return out


def message_source(
    m: Message,
    author_avatars: dict[int, str] | None = None,
    im_senders: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    src: dict[str, Any] = {"kind": m.source_kind}
    if m.author_user_id is not None or m.author_name:
        src["author_user_id"] = m.author_user_id
        src["author_name"] = m.author_name
        if m.author_user_id is not None and author_avatars and m.author_user_id in author_avatars:
            src["author_avatar_url"] = author_avatars[m.author_user_id]
    if m.source_kind == "agent":
        # Written through MCP by a Recorder token: the token is the authenticated source; the label
        # in sender is whatever the client chose to call itself.
        src.update(token_id=m.created_by_token_id, sender=m.sender, original_event_at=iso(m.original_event_at))
    if m.source_kind == "im":
        resolved_sender = m.sender or ((im_senders or {}).get(m.connection_id) if m.connection_id else None)
        src.update(
            provider=m.provider,
            connection_id=m.connection_id,
            external_chat_id=m.external_chat_id,
            external_message_id=m.external_message_id,
            sender=resolved_sender,
            original_event_at=iso(m.original_event_at),
            ingested_at=iso(m.created_at),
            provider_metadata=m.provider_metadata,
        )
    if m.source_kind == "web_clip":
        src.update(
            provider=m.provider,
            token_id=m.created_by_token_id,
            sender=m.sender,
            original_event_at=iso(m.original_event_at),
            provider_metadata=m.provider_metadata,
        )
    return src


def _quote_preview_entry(m: Message, token_names: dict[str, str]) -> dict[str, Any]:
    """Compact preview of one quoted/replied message (never leaks deleted content)."""
    if m.source_kind == "agent":
        speaker = token_names.get(m.created_by_token_id or "") or (m.sender or {}).get("token_name") or (m.sender or {}).get("label") or ""
    elif m.source_kind == "im":
        s = m.sender or {}
        speaker = s.get("display_name") or s.get("username") or m.provider or ""
    else:
        speaker = m.author_name or ""
    return {
        "message_id": m.id,
        "seq": m.seq,
        "speaker": speaker,
        "speaker_kind": m.source_kind,
        "excerpt": text_preview(m.text, 120),
        "attachment_count": len(m.attachments),
        "deleted": False,
        "edited_at": iso(m.edited_at),
    }


def _references(m: Message):
    yield from m.reference_message_ids or ()
    if m.work and isinstance(m.work.get("refs"), list):
        for ref in m.work["refs"]:
            if isinstance(ref, dict) and ref.get("type") == "message" and isinstance(ref.get("id"), str):
                yield ref["id"]


def preload_quotes(db: Session, conversation_id: str, rows: list[Message]) -> dict[str, dict[str, Any]]:
    """Batch-load previews for primary replies, additional chat references and work.refs in `rows`."""
    ref_ids: set[str] = set()
    for m in rows:
        if m.reply_to_message_id:
            ref_ids.add(m.reply_to_message_id)
        ref_ids.update(_references(m))
    if not ref_ids:
        return {}
    found = list(
        db.scalars(
            select(Message).where(Message.conversation_id == conversation_id, Message.id.in_(list(ref_ids)))
        )
    )
    tok_ids = {m.created_by_token_id for m in found if m.source_kind == "agent" and m.created_by_token_id}
    token_names = (
        dict(db.execute(select(ApiToken.id, ApiToken.name).where(ApiToken.id.in_(list(tok_ids)))).all())
        if tok_ids else {}
    )
    by_id = {m.id: _quote_preview_entry(m, token_names) for m in found}
    for rid in ref_ids:
        if rid not in by_id:
            by_id[rid] = {"message_id": rid, "deleted": True}
    return by_id


def message_dict(
    m: Message,
    *,
    collection_sources: bool = False,
    include_correction: bool = False,
    preloaded_quotes: dict[str, dict[str, Any]] | None = None,
    author_avatars: dict[int, str] | None = None,
    im_senders: dict[str, dict[str, Any]] | None = None,
) -> dict[str, Any]:
    fresh_summary = bool(m.summary) and m.summary_text_revision == m.text_revision
    quotes = preloaded_quotes
    avatars = author_avatars
    senders = im_senders
    if (
        (quotes is None and (m.reply_to_message_id or (m.work and m.work.get("refs"))))
        or (avatars is None and m.author_user_id is not None)
        or (senders is None and m.source_kind == "im" and not m.sender and m.connection_id)
    ):
        from sqlalchemy.orm import object_session

        sess = object_session(m)
        if sess is not None:
            if quotes is None and (m.reply_to_message_id or (m.work and m.work.get("refs"))):
                quotes = preload_quotes(sess, m.conversation_id, [m])
            if avatars is None and m.author_user_id is not None:
                avatars = preload_author_avatars(sess, [m])
            if senders is None and m.source_kind == "im" and not m.sender and m.connection_id:
                senders = preload_im_senders(sess, [m])
    reply_to = quotes.get(m.reply_to_message_id) if (m.reply_to_message_id and quotes) else (
        {"message_id": m.reply_to_message_id, "deleted": True} if m.reply_to_message_id else None
    )
    quoted_list: list[dict[str, Any]] = []
    seen_q: set[str] = set()
    if reply_to:
        quoted_list.append(reply_to)
        seen_q.add(reply_to["message_id"])
    for rid in _references(m):
        if rid not in seen_q:
            seen_q.add(rid)
            quoted_list.append((quotes or {}).get(rid) or {"message_id": rid, "deleted": True})
    from .collaboration_planning import without_prompt

    out: dict[str, Any] = {
        "id": m.id,
        "conversation_id": m.conversation_id,
        "seq": m.seq,
        "text": without_prompt(m.text) if m.work else m.text,
        "mention_token_ids": m.mention_token_ids,
        "created_at": iso(m.created_at),
        "client_message_id": m.client_message_id,
        "source": message_source(m, avatars, senders),
        "attachments": [attachment_dict(a) for a in m.attachments],
        "deleted_attachment_count": m.deleted_attachment_count,
        "pinned": m.pinned_at is not None,
        "pinned_at": iso(m.pinned_at),
        # Set when the web admin corrected the text; `source` still names the original author.
        "edited_at": iso(m.edited_at),
        "text_revision": m.text_revision,
        "work": work_tag(m),
        "forward": _forward_view(m, collection_sources),
        "requirement_brief": m.requirement_brief,
        "reply_to_message_id": m.reply_to_message_id,
        "reply_to": reply_to,
        "summary": {
            "text": m.summary,
            "at": iso(m.summary_at),
            "by_name": m.summary_by_name,
            "by_token_id": m.summary_by_token_id,
        } if fresh_summary else None,
        "summary_requested_at": iso(m.summary_requested_at) if m.summary_requested_at else None,
        **({"risk_signals": (m.provider_metadata or {}).get("risk_signals")}
           if (m.provider_metadata or {}).get("risk_signals") else {}),
    }
    if m.source_kind == "web" and m.attachments and (m.provider_metadata or {}).get("board_snapshot"):
        out["board_snapshot"] = m.provider_metadata["board_snapshot"]
    if m.mentioned_members:
        out["mentioned_members"] = m.mentioned_members
    if include_correction and m.correction_check:
        from .corrections import public_view
        out["correction_check"] = public_view(m.correction_check)
        if m.correction_check["state"] == "held":
            # Still belongs to the original message. Never present it as current,
            # or expose the internal token, scope, basis or check id.
            out["previous_correction"] = public_view({**m.correction_check, "state": "done"})
    if quoted_list:
        out["quoted"] = quoted_list
    return out


def _forward_view(m: Message, collection_sources: bool) -> dict[str, Any] | None:
    if not m.forward:
        return None
    from sqlalchemy.orm import object_session

    from .forwards import view

    return view(object_session(m), m, collection_sources=collection_sources)


def work_tag(m: Message) -> dict[str, Any] | None:
    """Part of a work item (services/work.py): instruction / follow_up / decision / answer / question / result."""
    if not m.work_item_id:
        return None
    w = m.work or {}
    return {"work_item_id": m.work_item_id, "kind": w.get("kind"), "material_ids": [r["id"] for r in w.get("refs", [])],
            "run_id": w.get("run_id"), "details": w.get("details"), "round": w.get("round"),
            **{k: w[k] for k in ("changes", "collection_warning") if w.get(k)},
            **({"answers_question_id": w["answers_question_id"]} if w.get("answers_question_id") else {}),
            **({"expires_at": w["expires_at"]} if w.get("expires_at") else {}),
            **({"options": w["options"]} if w.get("options") else {}),
            **({"risk_signals": w["risk_signals"]} if w.get("risk_signals") else {})}


# Raster formats that are safe to show inline (decoded by the browser's image
# pipeline only). SVG/HTML/etc. are never served inline.
INLINE_IMAGE_MIMES = {"image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"}


def is_inline_image(a: Attachment) -> bool:
    return a.detected_mime in INLINE_IMAGE_MIMES


# ------------------------------------------------------------- conversations


def _clean_title(title: str) -> str:
    t = " ".join((title or "").split())
    if not t:
        raise Invalid("会话名称不能为空 / title must not be empty")
    if len(t) > 300:
        raise Invalid("title too long (max 300 chars)")
    return t


def create_conversation(
    db: Session,
    title: str,
    via: str = "web",
    *,
    private: bool = False,
    auto_index: bool = False,
    grant_token_ids: Collection[str] = (),
) -> Conversation:
    from ..security.permissions import in_shared_space

    if in_shared_space():
        if private:
            raise Invalid("共享空间不支持私密会话，智能体固定可访问当前空间全部会话 / Private conversations are not supported in shared spaces")
        grant_token_ids = ()
    c = Conversation(title=_clean_title(title), created_via=via, private=bool(private), auto_index=bool(auto_index))
    db.add(c)
    db.flush()
    if grant_token_ids:
        from ..security import add_token_conversation, lock_token

        now = clock.now()
        for tid in sorted(set(grant_token_ids)):
            tok = lock_token(db, tid)
            if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= now):
                raise Invalid("所选智能体令牌不存在或已失效 / selected token does not exist or is inactive")
            if tok.all_conversations:
                continue
            add_token_conversation(db, tok, c.id)
    publish_event(db, "conversation", c.id, action="created")
    return c


def set_auto_index(db: Session, conversation_id: str, auto_index: bool) -> Conversation:
    c = get_conversation(db, conversation_id, lock=True)
    c.auto_index = bool(auto_index)
    db.flush()
    return c


def get_conversation(db: Session, conversation_id: str, *, lock: bool = False) -> Conversation:
    """The conversation, unless it does not exist or was deleted (both are NotFound)."""
    stmt = select(Conversation).where(Conversation.id == conversation_id, Conversation.deleted_at.is_(None))
    if lock:
        stmt = stmt.with_for_update()
    c = db.scalar(stmt)
    if c is None:
        raise NotFound(f"conversation {conversation_id} not found")
    return c


def rename_conversation(db: Session, conversation_id: str, title: str) -> Conversation:
    c = get_conversation(db, conversation_id, lock=True)
    c.title = _clean_title(title)
    c.updated_at = clock.now()
    publish_event(db, "conversation", c.id, action="renamed")
    return c


MAX_DESCRIPTION_CHARS = 20_000


def set_description(db: Session, conversation_id: str, description: str) -> Conversation:
    """Plain-text notes; stored as given (newlines normalised), never interpreted."""
    text = (description or "").replace("\r\n", "\n")
    if len(text) > MAX_DESCRIPTION_CHARS:
        raise Invalid(f"会话说明过长（最多 {MAX_DESCRIPTION_CHARS} 字）/ description too long")
    c = get_conversation(db, conversation_id, lock=True)
    if text.strip() == "":
        text = ""
    if text != c.description:
        c.description = text
        c.description_updated_at = clock.now()
    return c


def set_pinned(db: Session, message_id: str, pinned: bool) -> Message:
    m = db.get(Message, message_id)
    if m is None:
        raise NotFound(f"message {message_id} not found")
    get_conversation(db, m.conversation_id, lock=True)  # same lock as exports: pins and snapshots are ordered
    db.refresh(m)
    if pinned and m.pinned_at is None:
        m.pinned_at = clock.now()
    elif not pinned:
        m.pinned_at = None
    db.flush()
    return m


def edit_message(
    db: Session,
    message_id: str,
    text: str,
    base_revision: int,
    *,
    max_chars: int = 100_000,
    check_correction: bool | None = None,
    actor_user_id: int | None = None,
    can_moderate: bool = True,
) -> Message:
    """Replace the text of a message (web admin only). Id, seq, author, attachments and pin stay.

    `base_revision` is the text_revision the editor started from; if the message changed since,
    EditConflict carries the current version so the user can review it before overwriting.
    Exports keep the text they captured: export items of earlier snapshots get a copy of the old
    text first (copy-on-write), under the conversation lock that snapshots also take.
    """
    from ..models import ExportItem
    from ..security.permissions import PermissionDenied

    m = db.get(Message, message_id)
    if m is None:
        raise NotFound(f"message {message_id} not found")
    get_conversation(db, m.conversation_id, lock=True)
    m = db.scalar(select(Message).where(Message.id == message_id).with_for_update()
                  .execution_options(populate_existing=True))
    if m is None:
        raise NotFound(f"message {message_id} not found")
    if not can_moderate and (actor_user_id is None or m.author_user_id != actor_user_id):
        raise PermissionDenied("仅消息作者或空间管理员可编辑此消息 / only the message author or space admin can edit this message")
    if m.forward:
        raise Invalid("转发的对话记录不能编辑；需要不同的内容请重新转发 / a forwarded record cannot be edited; forward again")
    if m.requirement_brief:
        raise Invalid("要求确认单不支持直接改写正文，请在卡片上使用「微调」或「修订并升级新版本」 / use the requirement brief controls to edit or upgrade its version")
    if base_revision != m.text_revision:
        raise EditConflict(message_dict(m))
    text = (text or "").replace("\r\n", "\n")
    if len(text) > max_chars:
        raise Invalid(f"message text too long (max {max_chars} chars)")
    if not text.strip() and not m.attachments:
        raise Invalid("消息不能没有文字也没有附件；要移除整条消息请使用「删除整条消息」 / "
                      "a message without attachments needs text; delete the whole message instead")
    if not text.strip():
        text = ""
    if text == m.text:
        return m
    db.execute(update(ExportItem).where(ExportItem.message_id == m.id, ExportItem.text.is_(None))
               .values(text=m.text, edited_at=m.edited_at))
    m.text = text
    # Only an edit of the live correction may reuse its original citation.
    current = m.correction_check or {}
    source_id = current.get("source") if current.get("state") in ("pending", "done") else None
    record_text_change(db, m)
    if m.reply_to_message_id and m.source_kind == "web":
        from ..security.permissions import in_shared_space
        from .corrections import consider
        if not in_shared_space():
            consider(db, m, requested=check_correction, edited_source_id=source_id)
    return m


def record_text_change(db: Session, m: Message) -> None:
    """Advance the revision visible to sync, invalidate the old summary and notify readers."""
    from .corrections import invalidate
    invalidate(db, m)
    advance_text_revision(db, m)
    publish_event(db, "message", m.conversation_id, seq=m.seq, action="edited")


def advance_text_revision(db: Session, m: Message) -> None:
    """Persist the revision and reset derived text without running live edit hooks."""
    m.edited_at = clock.now()
    m.text_revision += 1
    m.summary = None
    m.summary_text_revision = None
    m.summary_at = None
    m.summary_by_token_id = None
    m.summary_by_name = None
    m.summary_requested_at = None
    if m.work and ("changes" in m.work or "collection_warning" in m.work):
        # A condensed result only describes the revision that produced it.
        m.work = {k: v for k, v in m.work.items() if k != "changes" and
                  (k != "collection_warning" or m.text.startswith(v))}
    db.flush()


def pinned_messages(db: Session, conversation_id: str) -> list[Message]:
    return list(db.scalars(select(Message).where(Message.conversation_id == conversation_id,
                                                 Message.pinned_at.is_not(None)).order_by(Message.seq)))


def text_preview(text: str, n: int = 120) -> str:
    t = " ".join(text.split())
    return t if len(t) <= n else t[: n - 1] + "…"


def context_snapshot(db: Session, c: Conversation) -> dict[str, Any]:
    """Description + pinned-message metadata as of now (frozen into an export at snapshot time)."""
    return {
        "description": c.description,
        "description_updated_at": iso(c.description_updated_at),
        "pinned_messages": [
            {"message_id": m.id, "seq": m.seq, "pinned_at": iso(m.pinned_at)}
            for m in pinned_messages(db, c.id) if m.seq <= c.last_seq
        ],
    }


def set_archived(db: Session, conversation_id: str, archived: bool) -> Conversation:
    c = get_conversation(db, conversation_id, lock=True)
    c.archived_at = clock.now() if archived else None
    publish_event(db, "conversation", c.id, action="archived" if archived else "unarchived")
    return c


def _encode_cursor(values: list[Any]) -> str:
    return base64.urlsafe_b64encode(json.dumps(values).encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> list[Any]:
    try:
        pad = "=" * (-len(cursor) % 4)
        return json.loads(base64.urlsafe_b64decode(cursor + pad))
    except Exception as e:  # noqa: BLE001
        raise Invalid("invalid cursor") from e


def list_conversations(
    db: Session,
    query: str | None = None,
    *,
    include_archived: bool = False,
    archived_only: bool = False,
    limit: int = 50,
    cursor: str | None = None,
    only_ids: Collection[str] | None = None,
) -> tuple[list[Conversation], str | None]:
    """Most recently active first; keyset pagination on (updated_at, id).
    `only_ids` restricts the result to those conversations (a scoped token); empty = none."""
    limit = max(1, min(limit, 200))
    if only_ids is not None and not only_ids:
        return [], None
    stmt = select(Conversation).where(Conversation.deleted_at.is_(None))
    if only_ids is not None:
        stmt = stmt.where(Conversation.id.in_(list(only_ids)))
    if archived_only:
        stmt = stmt.where(Conversation.archived_at.is_not(None))
    elif not include_archived:
        stmt = stmt.where(Conversation.archived_at.is_(None))
    if query:
        q = query.strip()
        from .search import fold  # the same width / script folding as search, on the folded title

        escaped = fold(q).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        stmt = stmt.where(or_(Conversation.title_fold.ilike(f"%{escaped}%", escape="\\"), Conversation.id == q))
    if cursor:
        ts, cid = _decode_cursor(cursor)
        ts_dt = datetime.fromisoformat(ts)
        stmt = stmt.where(
            or_(Conversation.updated_at < ts_dt, (Conversation.updated_at == ts_dt) & (Conversation.id < cid))
        )
    stmt = stmt.order_by(Conversation.updated_at.desc(), Conversation.id.desc()).limit(limit + 1)
    rows = list(db.scalars(stmt))
    next_cursor = None
    if len(rows) > limit:
        rows = rows[:limit]
        last = rows[-1]
        next_cursor = _encode_cursor([last.updated_at.isoformat(), last.id])
    return rows, next_cursor


def count_archived_conversations(db: Session, *, only_ids: Collection[str] | None = None) -> int:
    """Fast count of visible archived conversations (respects scoped token `only_ids`)."""
    if only_ids is not None and not only_ids:
        return 0
    stmt = select(func.count(Conversation.id)).where(
        Conversation.deleted_at.is_(None),
        Conversation.archived_at.is_not(None),
    )
    if only_ids is not None:
        stmt = stmt.where(Conversation.id.in_(list(only_ids)))
    return int(db.scalar(stmt) or 0)


# ------------------------------------------------------------------ messages


@dataclass
class Provenance:
    source_kind: str = "web"
    provider: str | None = None
    connection_id: str | None = None
    external_chat_id: str | None = None
    external_message_id: str | None = None
    sender: dict[str, Any] | None = None
    original_event_at: datetime | None = None
    provider_metadata: dict[str, Any] | None = field(default=None)


def post_message(
    db: Session,
    conversation_id: str,
    text: str,
    attachment_ids: list[str] | None = None,
    *,
    client_message_id: str | None = None,
    reply_to_message_id: str | None = None,
    reference_message_ids: list[str] | None = None,
    mention_user_ids: list[int] | None = None,
    mention_token_ids: list[str] | None = None,
    provenance: Provenance | None = None,
    board_snapshot: BoardSnapshot | None = None,
    author_user_id: int | None = None,
    author_name: str | None = None,
    created_by_token_id: str | None = None,
    work_item_id: str | None = None,
    work: dict[str, Any] | None = None,
    max_chars: int = 100_000,
    max_attachments: int = 50,
    mention_report: list[dict[str, Any]] | None = None,
) -> tuple[Message, bool]:
    """Append a message. Returns (message, created). Idempotent on client_message_id.
    mention_report, when given, receives what happened to each named agent.

    The conversation row is locked FOR UPDATE while the seq is assigned, so
    message seqs within a conversation are committed in order. Export snapshots
    rely on this (see services/exports.py).
    """
    attachment_ids = list(dict.fromkeys(attachment_ids or []))
    text = (text or "").replace("\r\n", "\n")
    if len(text) > max_chars:
        raise Invalid(f"message text too long (max {max_chars} chars)")
    if not text.strip() and not attachment_ids:
        raise Invalid("message must contain text or at least one attachment")
    if len(attachment_ids) > max_attachments:
        raise Invalid(f"too many attachments (max {max_attachments})")
    prov = provenance or Provenance()

    conv = get_conversation(db, conversation_id, lock=True)
    if client_message_id:
        existing = db.scalar(
            select(Message).where(
                Message.conversation_id == conversation_id, Message.client_message_id == client_message_id
            )
        )
        if existing is not None:
            if board_snapshot and (existing.author_user_id != author_user_id or
                                   [a.id for a in existing.attachments] != attachment_ids or
                                   existing.text != text or (existing.provider_metadata or {}).get("board_snapshot") !=
                                   {"version": board_snapshot.version, "ids": list(board_snapshot.revisions)}):
                raise Invalid("白板消息已变化 / Snapshot request changed")
            return existing, False

    atts: list[Attachment] = []
    if attachment_ids:
        found = {
            a.id: a
            for a in db.scalars(select(Attachment).where(Attachment.id.in_(attachment_ids)).with_for_update())
        }
        for aid in attachment_ids:
            a = found.get(aid)
            if a is None or a.conversation_id != conversation_id:
                raise Invalid(f"attachment {aid} not found in this conversation")
            if a.status != "staged":
                raise Invalid(f"attachment {aid} is already attached to a message")
            atts.append(a)

    if board_snapshot:
        if conv.archived_at or not client_message_id:
            raise Invalid("白板不可写或缺少消息编号 / Board read-only or missing message ID")
        if len(atts) != 1 or atts[0].detected_mime != "image/png" or atts[0].preview_status != "ready":
            raise Invalid("需要一张白板图片 / Expected one PNG board snapshot")
        prov = Provenance(provider_metadata={"board_snapshot": board_snapshot.reference(db, conversation_id)})

    references = list(dict.fromkeys(r for r in reference_message_ids or () if r != reply_to_message_id))
    if references and (not reply_to_message_id or len(references) > 19):
        raise Invalid("请指定主回复，最多引用 20 条消息 / Invalid reply references")
    if reply_to_message_id:
        ids = [reply_to_message_id, *references]
        found_ids = set(db.scalars(select(Message.id).where(
            Message.conversation_id == conversation_id, Message.id.in_(ids))))
        if len(found_ids) != len(ids):
            raise Invalid("引用的消息已不可用，请检查引用 / Referenced message unavailable in this conversation")
    members = []
    if mention_user_ids:
        from . import member_mentions
        members = member_mentions.resolve(db, author_user_id, mention_user_ids, conv)

    now = clock.now()
    if author_user_id is None and prov.source_kind == "web":
        from ..db import get_current_tenant
        from ..models import User
        ctx = get_current_tenant()
        if ctx and ctx.is_space and ctx.actor_user_id:
            author_user_id = ctx.actor_user_id
            author_name = db.get(User, author_user_id).username
    conv.last_seq += 1
    msg = Message(
        conversation_id=conversation_id,
        seq=conv.last_seq,
        text=text,
        mention_token_ids=sorted(set(mention_token_ids or [])),
        created_at=now,
        client_message_id=client_message_id,
        reply_to_message_id=reply_to_message_id,
        reference_message_ids=references,
        mentioned_members=members,
        source_kind=prov.source_kind,
        provider=prov.provider,
        connection_id=prov.connection_id,
        external_chat_id=prov.external_chat_id,
        external_message_id=prov.external_message_id,
        sender=prov.sender,
        original_event_at=prov.original_event_at,
        provider_metadata=prov.provider_metadata,
        author_user_id=author_user_id,
        author_name=(author_name or "")[:100] or None,
        created_by_token_id=created_by_token_id,
        work_item_id=work_item_id,
        work=work,
    )
    db.add(msg)
    db.flush()
    if members:
        from ..models import PendingMention
        db.add_all(PendingMention(user_id=m["user_id"], message_id=msg.id) for m in members)
    for pos, a in enumerate(atts):
        a.message_id = msg.id
        a.status = "bound"
        a.position = pos
    conv.message_count += 1
    conv.attachment_count += len(atts)
    conv.attachment_bytes += sum(a.size_bytes for a in atts)
    conv.last_message_at = now
    conv.updated_at = now
    db.flush()
    if atts and conv.auto_index:
        from ..config import get_settings
        from . import content_index as idx_svc

        idx_svc.auto_queue_bound(db, get_settings(), conv.id, atts)
    db.refresh(msg, ["attachments"])
    publish_event(db, "message", conv.id, seq=msg.seq, action="posted", work_item_id=work_item_id)
    if mention_token_ids:
        from .attention import mention, author_token
        report = mention(db, conv.id, msg.id, mention_token_ids, author=author_token(msg))
        if mention_report is not None:
            mention_report.extend(report)
    return msg, True


def list_messages(
    db: Session,
    conversation_id: str,
    *,
    after_seq: int | None = None,
    before_seq: int | None = None,
    limit: int = 50,
) -> tuple[list[Message], bool]:
    """Chronological page. With before_seq: the newest `limit` messages older than it."""
    return message_page(db, get_conversation(db, conversation_id),
                        after_seq=after_seq, before_seq=before_seq, limit=limit)


def message_page(db: Session, conversation: Conversation, *, after_seq: int | None,
                 before_seq: int | None, limit: int) -> tuple[list[Message], bool]:
    """Read a page for a conversation already loaded in the caller's visibility scope."""
    limit = max(1, min(limit, 500))
    stmt = select(Message).where(Message.conversation_id == conversation.id)
    if before_seq is not None:
        stmt = stmt.where(Message.seq < before_seq)
        if after_seq is not None:
            stmt = stmt.where(Message.seq > after_seq)
        rows = list(db.scalars(stmt.order_by(Message.seq.desc()).limit(limit + 1)))
        has_more = len(rows) > limit
        return list(reversed(rows[:limit])), has_more
    if after_seq is not None:
        stmt = stmt.where(Message.seq > after_seq)
        rows = list(db.scalars(stmt.order_by(Message.seq.asc()).limit(limit + 1)))
        has_more = len(rows) > limit
        return rows[:limit], has_more
    # default: latest page
    rows = list(db.scalars(stmt.order_by(Message.seq.desc()).limit(limit + 1)))
    has_more = len(rows) > limit
    return list(reversed(rows[:limit])), has_more


# --------------------------------------------------------------- file list

FILE_KINDS = ("image", "document", "archive", "audio", "video", "other")
_DOC_EXT = ("pdf", "doc", "docx", "odt", "rtf", "xls", "xlsx", "ods", "csv", "ppt", "pptx", "odp", "key",
            "txt", "md", "json", "xml", "yaml", "yml", "html", "htm", "epub", "pages", "numbers")
_ARCHIVE_EXT = ("zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "zst")
_ARCHIVE_MIME = ("application/zip", "application/x-7z-compressed", "application/x-rar-compressed",
                 "application/vnd.rar", "application/gzip", "application/x-tar", "application/x-bzip2",
                 "application/x-xz", "application/zstd")


def _kind_expr():
    """SQL CASE classifying an attachment from its detected/reported type and extension."""
    mime = func.lower(func.coalesce(Attachment.detected_mime, Attachment.reported_mime, ""))
    name = func.lower(Attachment.original_name)
    ext = case((name.contains("."), func.regexp_replace(name, r"^.*\.", "")), else_="")
    return case(
        (or_(mime.like("image/%"), ext.in_(("heic", "tif", "tiff", "svg"))), "image"),
        (mime.like("audio/%"), "audio"),
        (mime.like("video/%"), "video"),
        (or_(mime.in_(_OFFICE_MIMES), ext.in_(_OFFICE_EXTS)), "document"),
        (or_(mime.in_(_ARCHIVE_MIME), ext.in_(_ARCHIVE_EXT)), "archive"),
        (or_(mime.like("text/%"), mime == "application/pdf", ext.in_(_DOC_EXT)), "document"),
        else_="other",
    )


def list_files(
    db: Session,
    conversation_id: str | None,
    *,
    query: str | None = None,
    kind: str | None = None,
    role: str | None = None,
    sort: str = "newest",
    limit: int = 30,
    cursor: str | None = None,
) -> tuple[list[tuple[Attachment, int, str]], str | None, int]:
    """The conversation's current (sent, not deleted) attachments, newest or largest first.
    Returns ([(attachment, message_seq, kind)], next_cursor, total matching). Without a conversation: the
    files of every conversation not deleted (全部文件 / All files, web user only)."""
    limit = max(1, min(limit, 100))
    if sort not in ("newest", "largest"):
        raise Invalid(f"unknown sort {sort!r}")
    kind_col = _kind_expr().label("kind")
    conds = [Attachment.status == "bound"]
    if conversation_id is not None:
        get_conversation(db, conversation_id)
        conds.append(Attachment.conversation_id == conversation_id)
    else:
        conds.append(Attachment.conversation_id.in_(select(Conversation.id).where(Conversation.deleted_at.is_(None))))
    if query and query.strip():
        q = query.strip()
        escaped = q.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
        conds.append(Attachment.original_name.ilike(f"%{escaped}%", escape="\\"))
    if kind:
        if kind not in FILE_KINDS:
            raise Invalid(f"unknown file kind {kind!r}")
        conds.append(_kind_expr() == kind)
    if role:
        if role == "generated":
            conds.append(Attachment.provenance["role"].astext == "generated")
        elif role == "original":
            conds.append(or_(Attachment.provenance.is_(None), Attachment.provenance["role"].astext != "generated"))
        else:
            raise Invalid(f"unknown file role {role!r}")
    total = int(db.scalar(select(func.count()).select_from(Attachment).where(*conds)) or 0)
    stmt = (select(Attachment, Message.seq, kind_col)
            .join(Message, Message.id == Attachment.message_id).where(*conds))
    if sort == "largest":
        if cursor:
            sz_s, aid = _decode_cursor(cursor)
            sz = int(sz_s)
            stmt = stmt.where(or_(Attachment.size_bytes < sz, and_(Attachment.size_bytes == sz, Attachment.id < aid)))
        rows = list(db.execute(stmt.order_by(Attachment.size_bytes.desc(), Attachment.id.desc()).limit(limit + 1)).all())
    else:
        if cursor:
            ts, aid = _decode_cursor(cursor)
            ts_dt = datetime.fromisoformat(ts)
            stmt = stmt.where(or_(Attachment.created_at < ts_dt, and_(Attachment.created_at == ts_dt, Attachment.id < aid)))
        rows = list(db.execute(stmt.order_by(Attachment.created_at.desc(), Attachment.id.desc()).limit(limit + 1)).all())
    nxt = None
    if len(rows) > limit:
        rows = rows[:limit]
        last = rows[-1][0]
        if sort == "largest":
            nxt = _encode_cursor([str(last.size_bytes), last.id])
        else:
            nxt = _encode_cursor([last.created_at.isoformat(), last.id])
    return [(a, seq, k) for a, seq, k in rows], nxt, total


def touch_conversation(db: Session, conversation_id: str) -> None:
    db.execute(update(Conversation).where(Conversation.id == conversation_id).values(updated_at=clock.now()))


def total_attachment_bytes(db: Session) -> int:
    """Quota usage. Deleted attachments no longer count (the worker removes their files)."""
    return int(
        db.scalar(select(func.coalesce(func.sum(Attachment.size_bytes), 0)).where(Attachment.status != "deleted")) or 0
    )


def storage_breakdown(db: Session, *, top_limit: int = 8) -> dict[str, Any]:
    """Aggregate storage usage by file kind and top conversations (non-deleted attachments)."""
    kind_col = _kind_expr().label("kind")
    kind_rows = db.execute(
        select(
            kind_col,
            func.coalesce(func.sum(Attachment.size_bytes), 0).label("bytes"),
            func.count(Attachment.id).label("count"),
        )
        .where(Attachment.status != "deleted")
        .group_by(kind_col)
    ).all()
    by_kind = sorted(
        [{"kind": k, "bytes": int(b), "count": int(c)} for k, b, c in kind_rows if int(c) > 0],
        key=lambda x: (-x["bytes"], x["kind"]),
    )
    total_bytes = sum(x["bytes"] for x in by_kind)
    total_count = sum(x["count"] for x in by_kind)

    conv_rows = db.execute(
        select(
            Conversation.id,
            Conversation.title,
            Conversation.archived_at,
            func.coalesce(func.sum(Attachment.size_bytes), 0).label("bytes"),
            func.count(Attachment.id).label("count"),
        )
        .join(Attachment, Attachment.conversation_id == Conversation.id)
        .where(Conversation.deleted_at.is_(None), Attachment.status != "deleted")
        .group_by(Conversation.id, Conversation.title, Conversation.archived_at)
        .order_by(func.sum(Attachment.size_bytes).desc(), Conversation.id.desc())
        .limit(top_limit)
    ).all()
    top_conversations = [
        {
            "id": cid,
            "title": title,
            "archived": archived_at is not None,
            "bytes": int(b),
            "count": int(c),
        }
        for cid, title, archived_at, b, c in conv_rows
        if int(b) > 0
    ]
    return {
        "attachment_bytes": total_bytes,
        "attachment_count": total_count,
        "by_kind": by_kind,
        "top_conversations": top_conversations,
    }
