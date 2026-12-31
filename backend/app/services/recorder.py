"""Recorder: the narrowly scoped MCP write path (create conversations, append notes, upload originals).

Authorization is enforced here, inside each write transaction, never by tool visibility:
  * the token row is re-read FOR SHARE in the same transaction (revocation, expiry and permission
    changes take effect on the next call, also on an open MCP connection, and a revocation that
    commits first is always seen);
  * the target conversation must be in the token's current scope (api_token_conversations);
  * all-conversation (legacy) tokens and tokens without the permission are refused.

Idempotency: every write carries a client key. (token, key) is stored with a digest of the request
in the same transaction as the write, so a retry returns the original result (after re-checking
that the token may still see it) and a key reused for different content is refused. Concurrent
duplicates collide on the primary key; the loser rolls back and replays the winner's result.

Authorship: the authenticated token is the source of record. A client-supplied author label (e.g.
"Grok") is stored only as an untrusted display label, and a client-reported original source (who
wrote the material originally, where it came from) as untrusted metadata (sender["original"]).

Uploads: begin (idempotent, rate-limited) creates a resumable session (services/uploads.py, shared
with the web UI) bound to the token and conversation; the bytes arrive as chunked HTTP PUTs;
complete verifies the whole file; append_message attaches it.
"""

from __future__ import annotations

from ..security import token_permissions

import hashlib
import json
import re
import urllib.parse
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from .project_links import conversation_url
from .. import clock
from ..config import Settings
from ..db import session_scope
from ..events import publish_event
from ..models import (
    ApiToken,
    ApiTokenConversation,
    Attachment,
    Conversation,
    IdempotencyRecord,
    WebWriteReceipt,
    Message,
    UploadSession,
    WebWriteReceipt,
)
from ..security.permissions import (
    APPEND_MESSAGES,
    CREATE_CONVERSATIONS,
    UPLOAD_ATTACHMENTS,
    PermissionDenied,
)
from ..storage.blobs import BlobStore
from ..security.auth import Principal
from . import conversations as conv_svc
from . import uploads as up_svc
from .conversations import Invalid, NotFound, Provenance, iso
from .exports import TooBusy

KEY_RE = re.compile(r"^[A-Za-z0-9._:-]{8,100}$")
MAX_LABEL = 64
NOT_SAVED = "Nothing was saved."


class IdempotencyConflict(Invalid):
    pass


CAPABILITY_RE = re.compile(r"cvu_[A-Za-z0-9_-]{20,}")


def web_url(settings: Settings, conversation_id: str) -> str:
    """Safe link for humans: the web app (login required), carrying no credential."""
    return conversation_url(settings.public_base_url, conversation_id)


def _digest(operation: str, payload: dict[str, Any]) -> str:
    return hashlib.sha256(json.dumps([operation, payload], ensure_ascii=False, sort_keys=True).encode()).hexdigest()


def _check_key(key: str | None) -> str:
    if not key or not KEY_RE.match(key):
        raise Invalid("idempotency_key is required: 8-100 characters of A-Z a-z 0-9 . _ : - "
                      "(use a new random value per distinct write, and the same value when retrying it). " + NOT_SAVED)
    return key


def clean_label(label: str | None) -> str | None:
    if not label:
        return None
    t = " ".join("".join(ch for ch in label if ch.isprintable()).split())[:MAX_LABEL]
    return t or None


ORIGINAL_FIELDS = {"author": 200, "origin": 200, "url": 1000}


def clean_original(src: dict[str, Any] | None) -> tuple[dict[str, Any] | None, datetime | None]:
    """Client-reported original source of a record: {author?, origin?, url?, original_time?}.
    Never treated as identity; returns (stored dict, original time)."""
    if not src:
        return None, None
    if not isinstance(src, dict):
        raise Invalid("original_source must be an object {author?, origin?, url?, original_time?}. " + NOT_SAVED)
    unknown = set(src) - set(ORIGINAL_FIELDS) - {"original_time"}
    if unknown:
        raise Invalid(f"original_source: unknown field(s) {', '.join(sorted(unknown))}. " + NOT_SAVED)
    out: dict[str, Any] = {}
    for k, n in ORIGINAL_FIELDS.items():
        v = src.get(k)
        if v is not None:
            t = " ".join("".join(ch for ch in str(v) if ch.isprintable()).split())[:n]
            if t:
                if k == "url":
                    parsed = urllib.parse.urlparse(t)
                    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
                        raise Invalid("original_source.url must be an http:// or https:// URL. " + NOT_SAVED)
                out[k] = t
    when = None
    if src.get("original_time"):
        try:
            when = datetime.fromisoformat(str(src["original_time"]).replace("Z", "+00:00"))
        except ValueError:
            raise Invalid("original_source.original_time must be an ISO 8601 date-time. " + NOT_SAVED) from None
        if when.tzinfo is None:
            raise Invalid("original_source.original_time needs a time zone (e.g. ...Z or +08:00). " + NOT_SAVED)
    if not out and when is None:
        return None, None
    return {**out, "reported_by_client": True}, when


def writer_token(db: Session, token_id: str, permission: str, *, require_read: bool = False) -> ApiToken:
    """The token, re-read and share-locked in this transaction, if it may still perform `permission`."""
    tok = db.scalar(select(ApiToken).where(ApiToken.id == token_id).with_for_update(read=True))
    now = clock.now()
    if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= now):
        raise PermissionDenied("this token has been revoked or has expired. " + NOT_SAVED)
    from ..security.permissions import in_shared_space
    permissions = token_permissions(db, tok)
    if (tok.all_conversations and not in_shared_space()) or permission not in permissions:
        raise PermissionDenied(f"this token does not have the '{permission}' permission. " + NOT_SAVED)
    if require_read and "read" not in permissions:
        raise PermissionDenied("this token does not have the 'read' permission. " + NOT_SAVED)
    return tok


def _in_scope(db: Session, token_id: str, conversation_id: str) -> bool:
    from ..security import token_reaches

    tok = db.get(ApiToken, token_id)
    return tok is not None and token_reaches(db, tok, conversation_id)


def _scoped_conversation(db: Session, tok: ApiToken, conversation_id: str, *, lock: bool = False) -> Conversation:
    if not _in_scope(db, tok.id, conversation_id):
        raise NotFound(f"conversation {conversation_id} not found")
    return conv_svc.get_conversation(db, conversation_id, lock=lock)


def _replay(db: Session, tok: ApiToken, key: str, operation: str, digest: str) -> str | None:
    rec = db.get(IdempotencyRecord, (tok.id, key))
    if rec is None:
        return None
    if rec.operation != operation or rec.request_sha256 != digest:
        raise IdempotencyConflict(f"idempotency_key {key!r} was already used for a different request "
                                  f"({rec.operation}). Use a new key for new content. " + NOT_SAVED)
    return rec.result_id


def reserve_web_write(db: Session, key: str | None, operation: str, payload: dict[str, Any]) -> WebWriteReceipt | None:
    if not key:
        return None
    digest = _digest(operation, payload)
    # The unique index makes a concurrent retry wait for the first transaction to commit
    # or roll back before it sees (or takes over) the reservation.
    db.execute(insert(WebWriteReceipt).values(key=key, request_sha256=digest)
               .on_conflict_do_nothing(index_elements=[WebWriteReceipt.key]))
    receipt = db.get(WebWriteReceipt, key)
    if receipt is None or receipt.request_sha256 != digest:
        raise IdempotencyConflict("This retry key was already used for a different request.")
    return receipt


def _remember(db: Session, tok: ApiToken, key: str, operation: str, digest: str, result_id: str) -> None:
    db.add(IdempotencyRecord(token_id=tok.id, key=key, operation=operation, request_sha256=digest, result_id=result_id))
    db.flush()  # a concurrent duplicate fails here, before anything is committed


def _idempotent(fn, replay):  # noqa: ANN001
    """Run a write; if a concurrent request with the same key won the race, return its result."""
    try:
        with session_scope() as db:
            return fn(db)
    except IntegrityError:
        with session_scope() as db:
            return replay(db)


def _count_since(db: Session, column, token_col, token_id: str, seconds: int) -> int:  # noqa: ANN001
    since = clock.now() - timedelta(seconds=seconds)
    return int(db.scalar(select(func.count()).where(token_col == token_id, column >= since)) or 0)


# --------------------------------------------------------------- conversations


def _conversation_result(settings: Settings, c: Conversation, *, replayed: bool) -> dict[str, Any]:
    return {
        "saved": True,
        "replayed": replayed,
        "conversation_id": c.id,
        "title": c.title,
        "description": c.description,
        "created_at": iso(c.created_at),
        "web_url": web_url(settings, c.id),
    }


def create_conversation(settings: Settings, token_id: str, *, title: str, description: str | None,
                        idempotency_key: str) -> dict[str, Any]:
    key = _check_key(idempotency_key)
    description = (description or "").replace("\r\n", "\n")
    digest = _digest("create_conversation", {"title": title, "description": description})

    def replay(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, CREATE_CONVERSATIONS)
        cid = _replay(db, tok, key, "create_conversation", digest)
        if cid is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it. " + NOT_SAVED)
        return _conversation_result(settings, _scoped_conversation(db, tok, cid), replayed=True)

    def write(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, CREATE_CONVERSATIONS)
        cid = _replay(db, tok, key, "create_conversation", digest)
        if cid is not None:
            return _conversation_result(settings, _scoped_conversation(db, tok, cid), replayed=True)
        if len(description) > conv_svc.MAX_DESCRIPTION_CHARS:
            raise Invalid(f"description too long (max {conv_svc.MAX_DESCRIPTION_CHARS} characters). " + NOT_SAVED)
        made = _count_since(db, Conversation.created_at, Conversation.created_by_token_id, tok.id, 86400)
        if made >= settings.recorder_max_conversations_per_day:
            raise TooBusy(f"this token already created {made} conversations in the last 24 hours "
                          f"(limit {settings.recorder_max_conversations_per_day}). " + NOT_SAVED)
        c = conv_svc.create_conversation(db, title, via="mcp")
        c.created_by_token_id = tok.id
        if description.strip():
            c.description = description
            c.description_updated_at = c.created_at
        # Atomic with the creation: this token, and only this token, gains the new conversation.
        db.add(ApiTokenConversation(token_id=tok.id, conversation_id=c.id))
        _remember(db, tok, key, "create_conversation", digest, c.id)
        return _conversation_result(settings, c, replayed=False)

    return _idempotent(write, replay)


# -------------------------------------------------------------------- messages


def _message_result(settings: Settings, m: Message, *, replayed: bool,
                    safety_warnings: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    warnings = safety_warnings if safety_warnings is not None else (m.provider_metadata or {}).get("risk_signals")
    return {
        "saved": True,
        "replayed": replayed,
        "conversation_id": m.conversation_id,
        "message_id": m.id,
        "seq": m.seq,
        "created_at": iso(m.created_at),
        "author": conv_svc.message_source(m),
        "attachments": [
            {"attachment_id": a.id, "original_name": a.original_name, "size_bytes": a.size_bytes, "sha256": a.sha256}
            for a in m.attachments
        ],
        "web_url": web_url(settings, m.conversation_id),
        **({"reply_to_message_id": m.reply_to_message_id} if m.reply_to_message_id else {}),
        **_delivery_receipt((m.provider_metadata or {}).get("notified")),
        **({"safety_warnings": warnings} if warnings else {}),
    }


def _delivery_receipt(notified: list[dict[str, Any]] | None) -> dict[str, Any]:
    """Which agents were notified and whether a wake-up was queued, as decided when the note was saved."""
    if not notified:
        return {}
    states = {n["wake"] for n in notified}
    notes = []
    if "paused" in states:
        notes.append("Agents have exchanged several messages in a row here, so wake-ups are paused until a person "
                     "posts. The note is in the agent's inbox. Do not resend it.")
    if "not_configured" in states:
        notes.append("not_configured: no wake-up is set up for that agent. It sees the note when it next checks its inbox.")
    if "not_requested" in states:
        notes.append("not_requested: a reply alone does not wake an agent. If you need it now, mention it in your next note.")
    return {"notified": notified, **({"delivery_note": " ".join(notes)} if notes else {})}


def bind_uploads(db: Session, tok: ApiToken, conversation_id: str, upload_ids: list[str], *, run_id: str | None = None) -> tuple[list[str], list[UploadSession]]:
    """The staged attachments of this token's ready uploads into `conversation_id` (sessions locked)."""
    if not upload_ids:
        return [], []
    if UPLOAD_ATTACHMENTS not in token_permissions(db, tok):
        raise PermissionDenied(f"this token does not have the '{UPLOAD_ATTACHMENTS}' permission. " + NOT_SAVED)
    sessions = {s.id: s for s in db.scalars(select(UploadSession).where(UploadSession.id.in_(upload_ids))
                                            .with_for_update())}
    out = []
    for uid in upload_ids:
        s = sessions.get(uid)
        if s is None or s.token_id != tok.id:
            raise Invalid(f"upload {uid} not found. " + NOT_SAVED)
        if s.conversation_id != conversation_id:
            raise Invalid(f"upload {uid} belongs to another conversation. " + NOT_SAVED)
        if s.work_run_id and s.work_run_id != run_id:
            raise Invalid("TASK_SCOPE: this file belongs to another attempt. " + NOT_SAVED)
        if s.status == "attached":
            raise Invalid(f"upload {uid} is already attached to a message in this conversation, so its file is stored. "
                          "Do not upload it again; retry without this upload_id. " + NOT_SAVED)
        if s.status != "ready" or s.expires_at <= clock.now() or not s.attachment_id:
            raise Invalid(f"upload {uid} is {s.status}, not ready: the file was not stored. "
                          "Upload the bytes and call complete_attachment_upload first. " + NOT_SAVED)
        out.append(s.attachment_id)
    return out, [sessions[u] for u in upload_ids]


def reclaim_posted_uploads(db: Session, tok: ApiToken, conversation_id: str, upload_ids: list[str],
                           since: datetime) -> None:
    """Agents sometimes post an output as a note before submitting it as their result. Take such files
    back from the notes this token posted `since` its attempt began, so that the result can carry them."""
    sessions = list(db.scalars(select(UploadSession).where(
        UploadSession.id.in_(upload_ids), UploadSession.token_id == tok.id, UploadSession.status == "attached",
        UploadSession.conversation_id == conversation_id, UploadSession.expires_at > clock.now(),
        UploadSession.attachment_id.is_not(None)).with_for_update()))
    if not sessions:
        return
    conv = conv_svc.get_conversation(db, conversation_id, lock=True)
    changed: dict[str, Message] = {}
    for s in sessions:
        a = db.get(Attachment, s.attachment_id, with_for_update=True, populate_existing=True)
        m = db.get(Message, a.message_id) if a is not None and a.status == "bound" and a.message_id else None
        # Only a plain note of its own that still says something without the file.
        if (m is None or m.created_by_token_id != tok.id or m.work or m.created_at < since
                or not m.text.strip()):
            continue
        a.message_id, a.status = None, "staged"
        s.status = "ready"
        conv.attachment_count -= 1
        conv.attachment_bytes -= a.size_bytes
        changed[m.id] = m
    db.flush()
    for m in changed.values():
        db.refresh(m, ["attachments"])
        publish_event(db, "message", conversation_id, seq=m.seq, action="edited", suppress_wake=True)


def check_message_rate(db: Session, settings: Settings, tok: ApiToken) -> None:
    for window, limit in ((60, settings.recorder_max_messages_per_minute), (3600, settings.recorder_max_messages_per_hour)):
        n = _count_since(db, Message.created_at, Message.created_by_token_id, tok.id, window)
        if n >= limit:
            raise TooBusy(f"write rate limit: {n} messages from this token in the last {window} s "
                          f"(limit {limit}); retry later with the same idempotency_key. " + NOT_SAVED)


def token_sender(tok: ApiToken, label: str | None) -> dict[str, Any]:
    return {
        "display_name": label or tok.name,
        "label": label,
        "label_is_verified": False,  # client-supplied; the token below is the authenticated source
        "token_id": tok.id,
        "token_name": tok.name,
    }


def message_receipt(db: Session, settings: Settings, tok: ApiToken, m: Message, text: str,
                    notified: list[dict[str, Any]]) -> dict[str, Any]:
    """Keep notifications and outbound notices identical for ordinary notes and task replies."""
    from ..db import get_current_tenant
    from . import risk_signals as risk_svc

    ctx = get_current_tenant()
    out_signals = risk_svc.scan_risk_signals(
        risk_svc.RiskScanInput(
            direction="outbound",
            texts=(text,),
            attachments=tuple(
                risk_svc.AttachmentMeta(
                    id=a.id,
                    filename=a.original_name,
                    mime=a.detected_mime or a.reported_mime,
                    source_kind=a.source_kind,
                    size_bytes=a.size_bytes,
                )
                for a in m.attachments
            ),
            in_shared_space=bool(ctx and ctx.is_space),
        ),
        custom_file=settings.risk_rules_file,
    )
    from .attention import reply_receipt
    notified += reply_receipt(db, m, tok.id)
    if notified:  # kept so that a retry after a lost response returns the same receipt
        m.provider_metadata = {**(m.provider_metadata or {}), "notified": notified}
    if out_signals:
        m.provider_metadata = {**(m.provider_metadata or {}), "risk_signals": out_signals}
    return _message_result(settings, m, replayed=False, safety_warnings=out_signals or None)


def append_message(settings: Settings, token_id: str, *, conversation_id: str, text: str,
                   upload_ids: list[str] | None, author_label: str | None, idempotency_key: str,
                   original_source: dict[str, Any] | None = None, mention_token_ids: list[str] | None = None,
                   reply_to_message_id: str | None = None,
                   reference_message_ids: list[str] | None = None) -> dict[str, Any]:
    key = _check_key(idempotency_key)
    text = (text or "").replace("\r\n", "\n")
    upload_ids = list(dict.fromkeys(upload_ids or []))
    label = clean_label(author_label)
    original, original_time = clean_original(original_source)
    payload = {"conversation_id": conversation_id, "text": text, "upload_ids": upload_ids, "author_label": label}
    if original_source:  # older clients' keys keep replaying exactly as before
        payload["original_source"] = original_source
    if mention_token_ids:
        payload["mention_token_ids"] = sorted(set(mention_token_ids))
    if reply_to_message_id:
        payload["reply_to_message_id"] = reply_to_message_id
    if reference_message_ids:
        payload["reference_message_ids"] = list(dict.fromkeys(reference_message_ids))
    digest = _digest("append_message", payload)

    def found(db: Session, tok: ApiToken, mid: str) -> dict[str, Any]:
        m = db.get(Message, mid)
        if m is None:
            # Deleted by the user after it was saved. A retry never writes it again.
            raise NotFound(f"message {mid} was saved earlier with this idempotency_key and has since been deleted "
                           "by the user; it is not re-created")
        _scoped_conversation(db, tok, m.conversation_id)  # still allowed to see it?
        return _message_result(settings, m, replayed=True)

    def replay(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, APPEND_MESSAGES)
        mid = _replay(db, tok, key, "append_message", digest)
        if mid is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it. " + NOT_SAVED)
        return found(db, tok, mid)

    def write(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, APPEND_MESSAGES)
        if upload_ids and UPLOAD_ATTACHMENTS not in token_permissions(db, tok):
            raise PermissionDenied(f"this token does not have the '{UPLOAD_ATTACHMENTS}' permission. " + NOT_SAVED)
        mid = _replay(db, tok, key, "append_message", digest)
        if mid is not None:
            return found(db, tok, mid)
        if len(text) > settings.recorder_max_note_chars:
            raise Invalid(f"text too long (max {settings.recorder_max_note_chars} characters). " + NOT_SAVED)
        if CAPABILITY_RE.search(text):
            raise Invalid("the text contains an upload capability (cvu_…), which is a secret: remove it. " + NOT_SAVED)
        _scoped_conversation(db, tok, conversation_id)
        from .agent_access import recorder_run
        recorder_run(db, _token_principal(db, tok), conversation_id)
        check_message_rate(db, settings, tok)
        attachment_ids, sessions = bind_uploads(db, tok, conversation_id, upload_ids)
        sender = token_sender(tok, label)
        if original:
            sender["original"] = original
        prov = Provenance(source_kind="agent", sender=sender, original_event_at=original_time)
        notified: list[dict[str, Any]] = []
        m, _ = conv_svc.post_message(db, conversation_id, text, attachment_ids, provenance=prov,
                                     mention_token_ids=mention_token_ids, mention_report=notified,
                                     reply_to_message_id=reply_to_message_id or None,
                                     reference_message_ids=reference_message_ids,
                                     created_by_token_id=tok.id,
                                     max_chars=settings.recorder_max_note_chars,
                                     max_attachments=settings.max_attachments_per_message)
        for s in sessions:
            s.status = "attached"
        _remember(db, tok, key, "append_message", digest, m.id)
        return message_receipt(db, settings, tok, m, text, notified)

    return _idempotent(write, replay)


# --------------------------------------------------------------------- uploads
# The upload session itself (chunks, resume, finalize, cleanup) is services/uploads.py, shared
# with the web UI. This module adds what is specific to Recorder tokens: idempotency keys, rate
# limits and the token as the owner.


def _token_principal(db: Session, tok: ApiToken) -> Principal:
    from ..db import get_current_tenant
    return Principal(kind="token", token_id=tok.id, space_id=get_current_tenant().space_id, token_expires_at=tok.expires_at,
                     permissions=frozenset(token_permissions(db, tok)), token_name=tok.name)


def begin_upload(settings: Settings, token_id: str, *, conversation_id: str | None, filename: str, size_bytes: int,
                 sha256: str | None, mime_type: str | None, idempotency_key: str,
                 run_id: str | None = None, lease_token: str | None = None) -> dict[str, Any]:
    key = _check_key(idempotency_key)
    sha = (sha256 or "").strip().lower() or None
    if run_id is not None:
        if conversation_id is not None or not lease_token:
            raise Invalid("Use run_id with lease_token only. Omit conversation_id.")
    elif not conversation_id or lease_token is not None:
        raise Invalid("Specify conversation_id or run_id with lease_token.")
    target = {"run_id": run_id} if run_id is not None else {"conversation_id": conversation_id}
    digest = _digest("begin_upload", {**target, "filename": filename,
                                      "size_bytes": size_bytes, "sha256": sha, "mime_type": mime_type})

    def existing(db: Session, tok: ApiToken, uid: str) -> dict[str, Any]:
        s = db.get(UploadSession, uid)
        if s is None:
            raise NotFound(f"upload {uid} not found")
        _scoped_conversation(db, tok, s.conversation_id)
        a = db.get(Attachment, s.attachment_id) if s.attachment_id else None
        if run_id is not None:
            from .work import _reading_run
            _reading_run(db, _token_principal(db, tok), run_id, lease_token)
        # A lost response lost its capability too: a replay issues a fresh one (the old one stops).
        return up_svc.with_capability(settings, db, s, {**up_svc.session_dict(settings, s, a), "replayed": True})

    def replay(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, UPLOAD_ATTACHMENTS)
        uid = _replay(db, tok, key, "begin_upload", digest)
        if uid is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it. " + NOT_SAVED)
        return existing(db, tok, uid)

    def write(db: Session) -> dict[str, Any]:
        tok = writer_token(db, token_id, UPLOAD_ATTACHMENTS)
        uid = _replay(db, tok, key, "begin_upload", digest)
        if uid is not None:
            return existing(db, tok, uid)
        principal = _token_principal(db, tok)
        if run_id is not None:
            from .work import _reading_run
            _, item = _reading_run(db, principal, run_id, lease_token)
            cid = item.conversation_id
        else:
            cid = conversation_id
        _scoped_conversation(db, tok, cid)
        started = _count_since(db, UploadSession.created_at, UploadSession.token_id, tok.id, 3600)
        if started >= settings.recorder_max_uploads_per_hour:
            raise TooBusy(f"upload rate limit: {started} uploads started in the last hour "
                          f"(limit {settings.recorder_max_uploads_per_hour})")
        s = up_svc.create_session(db, settings, principal, conversation_id=cid, run_id=run_id,
                                  filename=filename, size_bytes=size_bytes, sha256=sha, mime_type=mime_type)
        _remember(db, tok, key, "begin_upload", digest, s.id)
        return {**up_svc.with_capability(settings, db, s, up_svc.session_dict(settings, s)), "replayed": False}

    return _idempotent(write, replay)


# Plain text an agent can write out in a tool call. Office files and PDFs need real bytes.
TEXT_FILE_EXTENSIONS = ("md", "markdown", "txt", "csv", "tsv", "json", "html", "xml", "yaml", "yml", "srt", "vtt", "ics")
MAX_TEXT_FILE_BYTES = 512 * 1024


def store_text_file(settings: Settings, store: BlobStore, token_id: str, *, conversation_id: str | None, filename: str,
                    text: str, idempotency_key: str, run_id: str | None = None, lease_token: str | None = None) -> dict[str, Any]:
    """A text file passed inside the call, through the ordinary upload session (same limits, checks and
    cleanup). Every step can be repeated, so a retry with the same key continues where it stopped."""
    name = (filename or "").strip()
    if name.rpartition(".")[2].lower() not in TEXT_FILE_EXTENSIONS or "." not in name:
        raise Invalid(f"filename must end in one of: {', '.join('.' + e for e in TEXT_FILE_EXTENSIONS)}. "
                      "Text cannot become a Word, Excel or PDF file here; upload those with "
                      "begin_attachment_upload. " + NOT_SAVED)
    if not text.strip() or "\x00" in text:
        raise Invalid("text is empty or contains NUL characters. " + NOT_SAVED)
    try:
        raw = text.encode("utf-8")
    except UnicodeEncodeError:
        raise Invalid("text is not valid Unicode. " + NOT_SAVED) from None
    if len(raw) > MAX_TEXT_FILE_BYTES:
        raise Invalid(f"text is {len(raw)} bytes; at most {MAX_TEXT_FILE_BYTES} fit in one call. Use "
                      "begin_attachment_upload. " + NOT_SAVED)
    s = begin_upload(settings, token_id, conversation_id=conversation_id, filename=name, size_bytes=len(raw),
                     sha256=hashlib.sha256(raw).hexdigest(), mime_type=None, idempotency_key=idempotency_key,
                     run_id=run_id, lease_token=lease_token)
    with session_scope() as db:
        p = _token_principal(db, writer_token(db, token_id, UPLOAD_ATTACHMENTS))
    uid, offset = s["upload_id"], s["received_bytes"]
    if s["status"] == "pending" and offset < len(raw):
        rest = raw[offset:]
        lease, _ = up_svc.claim_chunk(settings, p, uid, offset, len(rest))
        try:
            chunk = up_svc.ChunkFile(settings, uid, lease, offset, len(rest))
        except BaseException:
            up_svc.release_lease(uid, lease)
            raise
        try:
            chunk.write(rest)
        except BaseException:
            chunk.close(keep=False)
            up_svc.release_lease(uid, lease)
            raise
        up_svc.commit_chunk(settings, p, uid, lease, chunk, len(rest), None)
    done = complete_upload(settings, store, token_id, uid)
    return {**{k: done[k] for k in ("upload_id", "status", "file_stored", "attached", "conversation_id", "original_name",
                                    "size_bytes", "sha256", "expires_at", "next_step")}, "replayed": s["replayed"]}


def complete_upload(settings: Settings, store: BlobStore, token_id: str, upload_id: str,
                    sha256: str | None = None) -> dict[str, Any]:
    with session_scope() as db:
        tok = writer_token(db, token_id, UPLOAD_ATTACHMENTS)
        p = _token_principal(db, tok)
    out = up_svc.finalize(settings, store, p, upload_id, sha256)
    out["next_step"] = ("already attached to a message" if out["attached"] else
                        "verified and stored, but NOT yet part of the conversation. Output of a claimed task: pass "
                        "upload_ids=[upload_id] to submit_work_result and do not post it separately. Otherwise call "
                        "append_message with attachment_upload_ids=[upload_id] (an unattached file is removed after the session expires)")
    return out


def renew_capability(settings: Settings, token_id: str, upload_id: str) -> dict[str, Any]:
    """A fresh capability for a pending upload, after re-checking the token, its upload permission and
    the conversation scope; the previous capability stops working. Confirmed bytes are kept, and the
    session's own expiry is extended while it is still receiving bytes."""
    with session_scope() as db:
        p = _token_principal(db, writer_token(db, token_id, UPLOAD_ATTACHMENTS))
        s = up_svc._locked(db, p, upload_id)
        up_svc._expire_if_due(s)
        if s.status == "pending":
            s.expires_at = up_svc.session_expiry(settings, p)
        return up_svc.with_capability(settings, db, s, up_svc.session_dict(settings, s))


def upload_status(settings: Settings, token_id: str, upload_id: str) -> dict[str, Any]:
    with session_scope() as db:
        p = _token_principal(db, writer_token(db, token_id, UPLOAD_ATTACHMENTS))
    return up_svc.get_session(settings, p, upload_id)


def cancel_upload(settings: Settings, token_id: str, upload_id: str) -> dict[str, Any]:
    with session_scope() as db:
        p = _token_principal(db, writer_token(db, token_id, UPLOAD_ATTACHMENTS))
    return up_svc.cancel(settings, p, upload_id)


# ---------------------------------------------------------------------- worker


def sweep_uploads(settings: Settings, store: BlobStore) -> dict[str, int]:
    """Upload-session cleanup (shared with the web UI) plus pruning of old idempotency keys."""
    out = up_svc.sweep(settings, store)
    with session_scope() as db:
        cutoff = clock.now() - timedelta(days=settings.recorder_idempotency_retention_days)
        old = list(db.scalars(select(IdempotencyRecord).where(IdempotencyRecord.created_at < cutoff).limit(5000)))
        # Browser drafts remain eligible for retry for 30 days.
        web_cutoff = clock.now() - timedelta(days=max(30, settings.recorder_idempotency_retention_days))
        old.extend(db.scalars(select(WebWriteReceipt).where(WebWriteReceipt.created_at < web_cutoff).limit(5000)))
        for r in old:
            db.delete(r)
        out["idempotency_pruned"] = len(old)
    return out
