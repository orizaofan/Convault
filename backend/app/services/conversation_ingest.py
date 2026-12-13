"""Conversation-scoped external message sink (`cvk_<tenant_key>_...`).

Designed for Kafka-consumer / WeCom-archiver (`GetChatData` seq) ingestion workflows:
  1. Management (web owner / space manager): mint or revoke per-conversation sink credentials (`cvk_…`).
  2. State / Checkpoint (`GET .../ingest/state`): read the last committed `cursor` offset on consumer startup.
  3. File upload (`POST .../ingest/files`, `.../files/reuse`, or chunked `.../upload-sessions`):
     store original bytes into independent Attachment blobs (preserving Convault's per-attachment
     blob ownership invariant for safe deletion) with idempotent retry keys and local-blob SHA-256 cloning.
  4. Batch commit (`POST .../ingest/messages`): atomically deduplicate & insert 0..25 external messages
     (preserving original speaker, timestamp, and reply chain) and advance `cursor` in a single transaction.
"""

from __future__ import annotations

import re
from datetime import datetime, timedelta, timezone
from typing import Any

from sqlalchemy import func, select, update
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import get_current_tenant
from ..jobs import enqueue
from ..models import Attachment, Conversation, ConversationIngestStream, Message, Space, User
from ..security import INGEST_KEY_PREFIX, constant_time_eq, random_routed_token, sha256_hex
from ..security.auth import Principal
from ..security.permissions import PermissionDenied
from ..storage.blobs import BlobStore
from . import attachments as att_svc
from . import conversations as conv_svc
from . import uploads as up_svc
from .conversations import Invalid, NotFound, Provenance, get_conversation, iso
from .exports import TooBusy

PROVIDER_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,39}$")
IDEMPOTENCY_KEY_RE = re.compile(r"^[A-Za-z0-9._:@/-]{1,120}$")
# Only this stream's own key is refused (it would leak the credential into the conversation). Anything else
# in the text is the upstream bot's business: Convault does no content review.
OWN_SECRET_RE = re.compile(r"\bcvk_[A-Za-z0-9_-]{20,}")
MAX_STREAMS_PER_CONVERSATION = 25
MAX_BATCH_MESSAGES = 25
INGEST_MAX_PER_MINUTE = 25
INGEST_MAX_PER_HOUR = 150


class ArchivedConflict(Invalid):
    """Target conversation or space is archived and rejects new external writes."""


class CheckpointConflict(Invalid):
    """Another batch has committed since the consumer read the checkpoint."""


class ChatBindingConflict(Invalid):
    """Stream is already bound to a different external_chat_id."""


def _clean_provider(provider: str | None, fallback: str = "wecom") -> str:
    val = (provider or fallback or "wecom").strip().lower()
    if not PROVIDER_RE.match(val):
        raise Invalid("provider must be 1–40 lowercase letters, digits, '.', '_' or '-' (e.g. 'wecom')")
    return val


def _clean_name(name: str | None) -> str:
    val = " ".join((name or "").split()).strip()
    if not val:
        raise Invalid("stream name is required")
    return val[:120]


def _stream_state(s: ConversationIngestStream, now: datetime | None = None) -> str:
    now = now or clock.now()
    if s.revoked_at is not None:
        return "revoked"
    if s.expires_at is not None and s.expires_at <= now:
        return "expired"
    return "active"


def stream_dict(s: ConversationIngestStream) -> dict[str, Any]:
    now = clock.now()
    return {
        "id": s.id,
        "conversation_id": s.conversation_id,
        "name": s.name,
        "default_provider": s.default_provider,
        "bound_chat_id": s.bound_chat_id,
        "token_prefix": s.token_prefix,
        "state": _stream_state(s, now),
        "cursor": s.cursor,
        "cursor_version": int(s.cursor_version),
        "cursor_updated_at": iso(s.cursor_updated_at),
        "ingested_messages": int(s.ingested_messages or 0),
        "ingested_attachments": int(s.ingested_attachments or 0),
        "last_ingested_at": iso(s.last_ingested_at),
        "created_at": iso(s.created_at),
        "expires_at": iso(s.expires_at),
        "revoked_at": iso(s.revoked_at),
    }


def list_streams(db: Session, conversation_id: str) -> list[dict[str, Any]]:
    get_conversation(db, conversation_id)
    rows = list(
        db.scalars(
            select(ConversationIngestStream)
            .where(ConversationIngestStream.conversation_id == conversation_id)
            .order_by(ConversationIngestStream.created_at.desc(), ConversationIngestStream.id.desc())
        )
    )
    return [stream_dict(s) for s in rows]


def create_stream(
    db: Session,
    conversation_id: str,
    *,
    name: str,
    default_provider: str = "wecom",
    expires_in_days: int | None = None,
    actor_user_id: int | None = None,
) -> dict[str, Any]:
    ctx = get_current_tenant()
    if ctx is not None and ctx.archived:
        raise ArchivedConflict("项目已归档，无法创建外部接入密钥 / shared space is archived")
    conv = get_conversation(db, conversation_id, lock=True)
    if conv.archived_at is not None:
        raise ArchivedConflict("会话已归档，请先取消归档再创建外部接入密钥 / conversation is archived")

    clean_name = _clean_name(name)
    clean_prov = _clean_provider(default_provider)
    now = clock.now()
    active_count = sum(
        1
        for s in db.scalars(
            select(ConversationIngestStream).where(ConversationIngestStream.conversation_id == conversation_id)
        )
        if _stream_state(s, now) == "active"
    )
    if active_count >= MAX_STREAMS_PER_CONVERSATION:
        raise Invalid(f"最多可为此会话保留 {MAX_STREAMS_PER_CONVERSATION} 个有效接入密钥 / too many active ingest streams")

    expires_at: datetime | None = None
    if expires_in_days is not None:
        if expires_in_days < 1 or expires_in_days > 3650:
            raise Invalid("expires_in_days must be between 1 and 3650, or null for no expiry")
        expires_at = now + timedelta(days=expires_in_days)

    raw_token = random_routed_token(db, INGEST_KEY_PREFIX)
    row = ConversationIngestStream(
        conversation_id=conv.id,
        name=clean_name,
        default_provider=clean_prov,
        token_hash=sha256_hex(raw_token),
        token_prefix=raw_token[:16],
        created_by_user_id=actor_user_id,
        created_at=now,
        expires_at=expires_at,
    )
    db.add(row)
    db.flush()
    return {**stream_dict(row), "token": raw_token}


def revoke_stream(db: Session, conversation_id: str, stream_id: str) -> dict[str, Any]:
    get_conversation(db, conversation_id)
    row = db.scalar(
        select(ConversationIngestStream)
        .where(ConversationIngestStream.id == stream_id, ConversationIngestStream.conversation_id == conversation_id)
        .with_for_update()
    )
    if row is None:
        raise NotFound(f"ingest stream {stream_id} not found")
    if row.revoked_at is None:
        from ..models import DownloadGrant, UploadSession

        now = clock.now()
        row.revoked_at = now
        session_ids = list(
            db.scalars(
                select(UploadSession.id).where(
                    UploadSession.ingest_stream_id == stream_id,
                    UploadSession.status.in_(["pending", "uploading", "uploaded", "ready"]),
                )
            )
        )
        if session_ids:
            db.execute(
                update(UploadSession)
                .where(UploadSession.id.in_(session_ids))
                .values(status="cancelled", error="ingest stream revoked")
            )
            db.execute(
                update(DownloadGrant)
                .where(
                    DownloadGrant.scope_kind == "upload",
                    DownloadGrant.scope_id.in_(session_ids),
                    DownloadGrant.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
        db.flush()
    return stream_dict(row)


def verify_ingest_bearer(db: Session, raw_token: str, conversation_id: str) -> tuple[ConversationIngestStream, Principal]:
    """Authenticate `Authorization: Bearer cvk_…` and enforce strict single-conversation isolation."""
    ctx = get_current_tenant()
    if ctx is None:
        raise PermissionError("missing tenant context")
    if ctx.space_id is not None:
        sp = db.get(Space, ctx.space_id)
        if sp is None or sp.status != "active":
            raise PermissionError("inactive space")
        if sp.archived_at is not None:
            raise ArchivedConflict("shared project space is archived")
        owner_id = None
    else:
        u = db.get(User, ctx.user_id) if ctx.user_id is not None else None
        if u is None or u.status != "active" or u.disabled_at is not None:
            raise PermissionError("inactive user")
        owner_id = u.id

    if not raw_token or not raw_token.startswith(INGEST_KEY_PREFIX):
        raise PermissionError("invalid ingest token")
    stream = db.scalar(
        select(ConversationIngestStream).where(ConversationIngestStream.token_hash == sha256_hex(raw_token))
    )
    if stream is None:
        raise PermissionError("invalid ingest token")
    now = clock.now()
    if stream.revoked_at is not None or (stream.expires_at is not None and stream.expires_at <= now):
        raise PermissionError("ingest token expired or revoked")
    if ctx.space_id is not None:
        from ..models import SpaceMember

        if stream.created_by_user_id is None:
            raise PermissionError("ingest stream issuer missing")
        issuer = db.get(User, stream.created_by_user_id)
        member = db.get(SpaceMember, (ctx.space_id, stream.created_by_user_id))
        if (
            issuer is None
            or issuer.status != "active"
            or issuer.disabled_at is not None
            or member is None
            or member.role not in ("owner", "admin")
            or member.joined_at > stream.created_at
        ):
            raise PermissionError("ingest stream issuer no longer holds space management access")
    if not constant_time_eq(stream.conversation_id, conversation_id):
        raise PermissionDenied("this ingest key is bound to another conversation")

    conv = get_conversation(db, conversation_id)
    if conv.archived_at is not None:
        raise ArchivedConflict("target conversation is archived")

    principal = Principal(
        kind="ingest",
        owner_user_id=owner_id,
        space_id=ctx.space_id,
        conversation_ids=frozenset([stream.conversation_id]),
        token_expires_at=stream.expires_at,
        permissions=frozenset(),
        token_name=stream.name,
        ingest_stream_id=stream.id,
    )
    return stream, principal


def find_staged_by_key(
    db: Session,
    *,
    conversation_id: str,
    stream_id: str,
    idempotency_key: str | None,
    expected_sha256: str | None = None,
) -> Attachment | None:
    if not idempotency_key:
        return None
    if not IDEMPOTENCY_KEY_RE.match(idempotency_key):
        raise Invalid("idempotency_key must be 1–120 ASCII key characters")
    candidates = list(
        db.scalars(
            select(Attachment)
            .where(Attachment.conversation_id == conversation_id, Attachment.status == "staged")
            .order_by(Attachment.created_at.desc())
            .limit(200)
        )
    )
    for att in candidates:
        prov = att.provenance or {}
        if prov.get("ingest_stream_id") == stream_id and prov.get("idempotency_key") == idempotency_key:
            if expected_sha256 and att.sha256 != expected_sha256:
                raise Invalid("idempotency_key was already used for a file with a different sha256")
            return att
    return None


def clone_existing_blob_by_sha256(
    db: Session,
    settings: Settings,
    store: BlobStore,
    *,
    conversation_id: str,
    stream_id: str,
    sha256: str,
    size_bytes: int,
    filename: str,
    mime_type: str | None = None,
    idempotency_key: str | None = None,
) -> Attachment | None:
    """Clone an already-verified blob inside the same conversation into a fresh staged Attachment.

    Preserves Convault's invariant that each Attachment owns a distinct `storage_key` on disk
    (so deleting one message never breaks another), while saving 100% of client upload bandwidth.
    """
    sha = (sha256 or "").strip().lower()
    if not up_svc.SHA_RE.match(sha):
        raise Invalid("sha256 must be 64 hexadecimal characters")
    if size_bytes < 0 or size_bytes > settings.max_upload_bytes:
        raise Invalid(f"size_bytes must be between 0 and {settings.max_upload_bytes}")

    replayed = find_staged_by_key(
        db,
        conversation_id=conversation_id,
        stream_id=stream_id,
        idempotency_key=idempotency_key,
        expected_sha256=sha,
    )
    if replayed is not None:
        return replayed

    donor = db.scalar(
        select(Attachment)
        .where(
            Attachment.conversation_id == conversation_id,
            Attachment.status.in_(("staged", "bound")),
            Attachment.sha256 == sha,
            Attachment.size_bytes == size_bytes,
            Attachment.provenance["ingest_stream_id"].astext == stream_id,
        )
        .order_by(Attachment.created_at.desc())
        .limit(1)
    )
    if donor is None or not store.exists(donor.storage_key):
        return None

    def _read_donor():
        with store.open(donor.storage_key) as f:
            while True:
                buf = f.read(1024 * 1024)
                if not buf:
                    break
                yield buf

    prov: dict[str, Any] = {"ingest_stream_id": stream_id, "reused_from_sha256": True}
    if idempotency_key:
        prov["idempotency_key"] = idempotency_key
    return att_svc.store_chunks(
        db,
        settings,
        store,
        _read_donor(),
        conversation_id=conversation_id,
        original_name=filename,
        reported_mime=mime_type,
        source_kind="im",
        provenance=prov,
    )


def _normalize_timestamp(dt: datetime | None) -> datetime | None:
    if dt is None:
        return None
    if dt.tzinfo is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _dedupe_client_id(scope_id: str, provider: str, external_chat_id: str, external_message_id: str) -> str:
    digest = sha256_hex(f"{scope_id}\x00{provider}\x00{external_chat_id}\x00{external_message_id}")[:48]
    return f"ing:{digest}"


def ingest_batch(
    db: Session,
    settings: Settings,
    *,
    conversation_id: str,
    stream_id: str,
    provider: str | None,
    external_chat_id: str | None,
    cursor: str | None,
    items: list[dict[str, Any]],
    expected_cursor_version: int | None = None,
) -> dict[str, Any]:
    """Atomically deduplicate & append external messages and commit the stream's `cursor`."""
    if not items and cursor is None:
        raise Invalid("provide at least one message or a cursor checkpoint to commit")

    conv = get_conversation(db, conversation_id, lock=True)
    if conv.archived_at is not None:
        raise ArchivedConflict("target conversation is archived")

    stream = db.scalar(
        select(ConversationIngestStream)
        .where(
            ConversationIngestStream.id == stream_id,
            ConversationIngestStream.conversation_id == conversation_id,
        )
        .with_for_update()
    )
    now = clock.now()
    if stream is None or stream.revoked_at is not None or (stream.expires_at and stream.expires_at <= now):
        raise PermissionError("ingest stream is no longer active")

    # Check while holding the stream lock, before any messages/attachments change.
    # Cursors are opaque: comparing their strings cannot determine which is newer.
    if cursor is not None:
        if expected_cursor_version is None:
            raise Invalid("expected_cursor_version from GET ingest/state is required when committing a cursor")
        if expected_cursor_version != stream.cursor_version:
            raise CheckpointConflict("checkpoint changed; read GET ingest/state and resume from its cursor")

    if len(items) > MAX_BATCH_MESSAGES:
        raise Invalid(f"at most {MAX_BATCH_MESSAGES} messages per batch; curate chatter in your bot before syncing")

    prov_name = _clean_provider(provider, fallback=stream.default_provider)
    explicit_chat = (external_chat_id or "").strip()[:200] or None
    if explicit_chat is not None:
        if stream.bound_chat_id is not None and stream.bound_chat_id != explicit_chat:
            raise ChatBindingConflict(
                f"this ingest stream is locked to external_chat_id {stream.bound_chat_id!r}; "
                "use a separate conversation/stream for another chat"
            )
    chat_key = explicit_chat or stream.bound_chat_id or f"conv:{conversation_id}"

    # Pre-validate attachments referenced anywhere in this batch: each attachment ID may be used
    # at most once across the batch and must have been uploaded by THIS ingest stream.
    seen_att_ids: set[str] = set()
    all_att_ids: list[str] = []
    for idx, item in enumerate(items):
        text = item.get("text") or ""
        if any(sha256_hex(m.group(0)) == stream.token_hash for m in OWN_SECRET_RE.finditer(text)):
            raise Invalid(f"messages[{idx}] contains this stream's own ingest key; strip it before syncing")
        aids = list(dict.fromkeys(item.get("attachment_ids") or []))
        for aid in aids:
            if aid in seen_att_ids:
                raise Invalid(f"attachment {aid} is referenced more than once in the same batch")
            seen_att_ids.add(aid)
            all_att_ids.append(aid)

    att_by_id: dict[str, Attachment] = {}
    if all_att_ids:
        for a in db.scalars(select(Attachment).where(Attachment.id.in_(all_att_ids)).with_for_update()):
            att_by_id[a.id] = a
        for aid in all_att_ids:
            a = att_by_id.get(aid)
            if a is None or a.conversation_id != conversation_id:
                raise Invalid(f"attachment {aid} not found in this conversation")
            if (a.provenance or {}).get("ingest_stream_id") != stream.id:
                raise PermissionDenied(f"attachment {aid} was not uploaded by this ingest stream")
            # A deleted attachment is acceptable only on a replayed (duplicate) message: an earlier replay
            # already discarded it. A new message referencing it is rejected below.

    inserted = 0
    skipped = 0
    bound_att_ids: list[str] = []
    orphan_att_ids: list[str] = []
    results: list[dict[str, Any]] = []
    batch_ext_to_msg_id: dict[str, str] = {}

    recent_min: int | None = None
    recent_hour: int | None = None

    for item in items:
        ext_id = (item.get("external_message_id") or "").strip()
        if not ext_id or len(ext_id) > 200:
            raise Invalid("each message requires an external_message_id (1–200 chars)")

        # Dedupe per conversation, not per key: rotating a leaked key (revoke + mint a new one whose
        # cursor starts over) must not insert the history a second time. The stream-scoped id is still
        # matched for messages written before this change.
        client_id = _dedupe_client_id(conversation_id, prov_name, chat_key, ext_id)
        legacy_client_id = _dedupe_client_id(stream.id, prov_name, chat_key, ext_id)
        existing = db.scalar(
            select(Message).where(
                Message.conversation_id == conversation_id,
                Message.client_message_id.in_((client_id, legacy_client_id)),
            ).limit(1)
        )
        if existing is None:
            existing = db.scalar(
                select(Message).where(
                    Message.conversation_id == conversation_id,
                    Message.provider == prov_name,
                    Message.external_chat_id == chat_key,
                    Message.external_message_id == ext_id,
                ).limit(1)
            )
        aids = list(dict.fromkeys(item.get("attachment_ids") or []))
        if existing is not None:
            skipped += 1
            batch_ext_to_msg_id[ext_id] = existing.id
            for aid in aids:
                a = att_by_id.get(aid)
                if a is not None and a.status == "staged":
                    a.status = "deleted"
                    a.deleted_at = now
                    orphan_att_ids.append(a.id)
            results.append(
                {
                    "external_message_id": ext_id,
                    "message_id": existing.id,
                    "seq": existing.seq,
                    "created": False,
                }
            )
            continue

        for aid in aids:
            a = att_by_id[aid]
            if a.status == "deleted":
                raise Invalid(f"attachment {aid} not found in this conversation")
            if a.status != "staged":
                raise Invalid(f"attachment {aid} is already bound to another message")

        # Enforce anti-flood volume caps on genuinely new messages only (replays and cursor-only commits never trip this).
        if recent_min is None:
            recent_min = int(
                db.scalar(
                    select(func.count(Message.id)).where(
                        Message.conversation_id == conversation_id,
                        Message.source_kind == "im",
                        # Only this conversation's ingest streams: an IM bridge bound here has its own budget.
                        Message.connection_id.in_(
                            select(ConversationIngestStream.id).where(ConversationIngestStream.conversation_id == conversation_id)
                        ),
                        Message.created_at >= now - timedelta(minutes=1),
                    )
                )
                or 0
            )
            recent_hour = int(
                db.scalar(
                    select(func.count(Message.id)).where(
                        Message.conversation_id == conversation_id,
                        Message.source_kind == "im",
                        # Only this conversation's ingest streams: an IM bridge bound here has its own budget.
                        Message.connection_id.in_(
                            select(ConversationIngestStream.id).where(ConversationIngestStream.conversation_id == conversation_id)
                        ),
                        Message.created_at >= now - timedelta(hours=1),
                    )
                )
                or 0
            )
        if recent_min + inserted + 1 > INGEST_MAX_PER_MINUTE or (recent_hour or 0) + inserted + 1 > INGEST_MAX_PER_HOUR:
            raise TooBusy(
                f"external ingest rate limit exceeded (max {INGEST_MAX_PER_MINUTE}/min, {INGEST_MAX_PER_HOUR}/hour "
                "per conversation): filter or summarize group chatter in your bot before syncing"
            )

        reply_id: str | None = item.get("reply_to_message_id") or None
        if not reply_id and item.get("reply_to_external_id"):
            rep_ext = str(item["reply_to_external_id"]).strip()
            reply_id = batch_ext_to_msg_id.get(rep_ext)
            if not reply_id and rep_ext:
                reply_id = db.scalar(
                    select(Message.id).where(
                        Message.conversation_id == conversation_id,
                        Message.provider == prov_name,
                        Message.external_chat_id == chat_key,
                        Message.external_message_id == rep_ext,
                    )
                )

        sender_in = item.get("sender")
        sender_dict: dict[str, Any] | None = None
        if isinstance(sender_in, dict):
            sname = " ".join(str(sender_in.get("name") or "").split()).strip()[:160]
            sid = str(sender_in.get("id") or "").strip()[:160]
            if sname or sid:
                sender_dict = {"display_name": sname or sid, "external_id": sid or None}

        meta_in = item.get("metadata")
        prov = Provenance(
            source_kind="im",
            provider=prov_name,
            connection_id=stream.id,
            external_chat_id=chat_key,
            external_message_id=ext_id,
            sender=sender_dict,
            original_event_at=_normalize_timestamp(item.get("sent_at")),
            provider_metadata=meta_in if isinstance(meta_in, dict) else None,
        )
        msg, created = conv_svc.post_message(
            db,
            conversation_id,
            item.get("text") or "",
            aids,
            client_message_id=client_id,
            reply_to_message_id=reply_id,
            provenance=prov,
            max_chars=settings.max_message_chars,
            max_attachments=settings.max_attachments_per_message,
        )
        batch_ext_to_msg_id[ext_id] = msg.id
        if created:
            inserted += 1
            bound_att_ids.extend(aids)
        else:
            skipped += 1
        results.append(
            {
                "external_message_id": ext_id,
                "message_id": msg.id,
                "seq": msg.seq,
                "created": created,
            }
        )

    if bound_att_ids:
        up_svc.mark_attached(db, bound_att_ids)
    if orphan_att_ids:
        enqueue(db, "purge_deleted", {}, max_attempts=5)

    if explicit_chat is not None and stream.bound_chat_id is None:
        stream.bound_chat_id = explicit_chat
    if cursor is not None:
        stream.cursor = cursor
        stream.cursor_version += 1
        stream.cursor_updated_at = now
    if inserted > 0:
        stream.ingested_messages = int(stream.ingested_messages or 0) + inserted
    if bound_att_ids:
        stream.ingested_attachments = int(stream.ingested_attachments or 0) + len(bound_att_ids)
    if inserted > 0 or cursor is not None:
        stream.last_ingested_at = now
    db.flush()

    return {
        "ok": True,
        "conversation_id": conversation_id,
        "stream_id": stream.id,
        "bound_chat_id": stream.bound_chat_id,
        "inserted": inserted,
        "skipped": skipped,
        "cursor": stream.cursor,
        "cursor_version": stream.cursor_version,
        "cursor_updated_at": iso(stream.cursor_updated_at),
        "results": results,
    }
