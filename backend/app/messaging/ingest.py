"""Idempotent ingestion of normalized inbound IM events.

Idempotency: `inbound_events` is unique on (provider, connection_id, dedupe_key)
where the key derives from the provider's external chat+message id (or event
id). Duplicate deliveries of a processed event are no-ops. Failed events are
retried by re-delivery (providers retry) or `retry_failed_events`.

Ordering: messages are appended in ingestion order (the conversation seq);
the provider's original timestamp is preserved in `original_event_at` and in
exports, so consumers can re-sort when providers deliver out of order.
"""

from __future__ import annotations

import logging
import os
from dataclasses import asdict
from datetime import datetime, timedelta
from typing import Any

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import control_session, tenant_session
from ..models import ChatBinding, ImConnection, Message
from ..models import InboundEvent as InboundEventRow
from ..services.attachments import store_chunks
from ..services.conversations import Provenance, create_conversation, post_message
from ..storage.blobs import BlobStore
from ..tenant import im_connection_tenant
from .base import ConnectionContext, InboundAttachmentRef, InboundEvent, MessagingAdapter, SenderInfo

log = logging.getLogger(__name__)


def connection_context(conn: ImConnection) -> ConnectionContext:
    """Secrets are referenced by env-var name in config['secret_env'] and never stored in the DB."""
    secrets: dict[str, str] = {}
    for key, env_name in (conn.config.get("secret_env") or {}).items():
        val = os.environ.get(env_name)
        if val:
            secrets[key] = val
    return ConnectionContext(
        id=conn.id, provider=conn.provider, external_account_id=conn.external_account_id,
        config=conn.config, secrets=secrets,
    )


class IngestionService:
    def __init__(self, settings: Settings, store: BlobStore, adapters: dict[str, MessagingAdapter]):
        self.settings = settings
        self.store = store
        self.adapters = adapters

    def _target_tenant(self, db: Session, connection_id: str) -> tuple[int, str] | None:
        ctx = im_connection_tenant(db, db.get(ImConnection, connection_id))
        return (ctx.user_id, ctx.schema) if ctx is not None else None

    def ingest(self, event: InboundEvent) -> dict[str, Any]:
        key = event.dedupe_key()
        with control_session() as db:
            db.execute(
                pg_insert(InboundEventRow)
                .values(
                    id=_new_event_id(),
                    provider=event.provider,
                    connection_id=event.connection_id,
                    dedupe_key=key,
                    event_type=event.event_type,
                    external_chat_id=event.external_chat_id,
                    external_message_id=event.external_message_id,
                    occurred_at=event.occurred_at,
                    received_at=clock.now(),
                    status="received",
                    attempts=0,
                    normalized=event.to_json(),
                )
                .on_conflict_do_nothing(constraint="uq_inbound_event")
            )
            target = self._target_tenant(db, event.connection_id)

        if target is None:
            with control_session() as db:
                row = db.scalar(
                    select(InboundEventRow).where(
                        InboundEventRow.provider == event.provider,
                        InboundEventRow.connection_id == event.connection_id,
                        InboundEventRow.dedupe_key == key,
                    ).with_for_update()
                )
                if row is not None and row.status not in ("processed", "ignored"):
                    row.status, row.last_error = "ignored", "no active target tenant for connection"
                    return {"status": "ignored", "reason": row.last_error, "event_id": row.id}
            return {"status": "ignored", "reason": "no active target tenant for connection"}

        created_keys: list[str] = []
        try:
            with tenant_session(target[0], target[1]) as db:
                row = db.scalar(
                    select(InboundEventRow)
                    .where(
                        InboundEventRow.provider == event.provider,
                        InboundEventRow.connection_id == event.connection_id,
                        InboundEventRow.dedupe_key == key,
                    )
                    .with_for_update()
                )
                assert row is not None
                if row.status in ("processed", "ignored"):
                    return {"status": "duplicate", "event_id": row.id, "message_id": row.message_id, "original_status": row.status}
                row.attempts += 1
                result = self._process(db, row, event, created_keys)
                return result
        except Exception as e:  # noqa: BLE001
            for k in created_keys:  # roll back stored bytes of this failed attempt
                self.store.delete(k)
            with control_session() as db:
                row = db.scalar(
                    select(InboundEventRow).where(
                        InboundEventRow.provider == event.provider,
                        InboundEventRow.connection_id == event.connection_id,
                        InboundEventRow.dedupe_key == key,
                    ).with_for_update()
                )
                if row is not None and row.status not in ("processed", "ignored"):
                    row.status = "failed"
                    row.attempts = (row.attempts or 0) + 1
                    row.last_error = f"{type(e).__name__}: {e}"[:2000]
            log.warning("ingest of %s/%s failed: %s", event.provider, key, e)
            return {"status": "failed", "error": f"{type(e).__name__}: {e}"}

    def _process(self, db: Session, row: InboundEventRow, event: InboundEvent, created_keys: list[str]) -> dict[str, Any]:
        conn = db.get(ImConnection, event.connection_id)
        if conn is None or not conn.enabled or conn.provider != event.provider:
            row.status, row.last_error = "ignored", "connection missing, disabled or provider mismatch"
            return {"status": "ignored", "reason": row.last_error, "event_id": row.id}
        if event.event_type != "message.created":
            row.status, row.processed_at = "ignored", clock.now()
            row.last_error = f"event type {event.event_type} is recorded but not applied in V1"
            return {"status": "ignored", "reason": row.last_error, "event_id": row.id}

        allowed_chats = (conn.config or {}).get("allowed_chat_ids") or []
        if allowed_chats and str(event.external_chat_id) not in {str(x) for x in allowed_chats}:
            row.status, row.processed_at = "ignored", clock.now()
            row.last_error = "chat_id not in allowed_chat_ids"
            return {"status": "ignored", "reason": row.last_error, "event_id": row.id}

        if event.external_message_id:
            existing = db.scalar(
                select(Message).where(
                    Message.provider == event.provider,
                    Message.connection_id == event.connection_id,
                    Message.external_chat_id == event.external_chat_id,
                    Message.external_message_id == event.external_message_id,
                )
            )
            if existing is not None:
                row.status, row.processed_at, row.message_id = "processed", clock.now(), existing.id
                return {"status": "duplicate", "event_id": row.id, "message_id": existing.id}

        conversation_id = self._resolve_binding(db, conn, event)
        if conversation_id is None:
            row.status, row.processed_at = "ignored", clock.now()
            row.last_error = "no chat binding and auto-create disabled"
            return {"status": "ignored", "reason": row.last_error, "event_id": row.id}

        adapter = self.adapters[event.provider]
        ctx = connection_context(conn)
        att_ids: list[str] = []
        for ref in event.attachments:
            att = store_chunks(
                db, self.settings, self.store, adapter.fetch_attachment(ctx, ref),
                conversation_id=conversation_id,
                original_name=ref.filename or f"{ref.kind}-{ref.provider_file_id}",
                reported_mime=ref.mime,
                source_kind="im",
                provenance={
                    "provider": event.provider,
                    "connection_id": event.connection_id,
                    "external_chat_id": event.external_chat_id,
                    "external_message_id": event.external_message_id,
                    "provider_file_id": ref.provider_file_id,
                    "provider_reported_size": ref.size_bytes,
                    "kind": ref.kind,
                },
            )
            created_keys.append(att.storage_key)
            att_ids.append(att.id)

        if not event.text.strip() and not att_ids:
            row.status, row.processed_at = "ignored", clock.now()
            row.last_error = "event has no text or retrievable attachments"
            return {"status": "ignored", "reason": row.last_error, "event_id": row.id}

        msg, _ = post_message(
            db, conversation_id, event.text, att_ids,
            provenance=Provenance(
                source_kind="im",
                provider=event.provider,
                connection_id=event.connection_id,
                external_chat_id=event.external_chat_id,
                external_message_id=event.external_message_id,
                sender=asdict(event.sender) if event.sender else None,
                original_event_at=event.occurred_at,
                provider_metadata=event.provider_metadata or None,
            ),
            max_chars=self.settings.max_message_chars,
            max_attachments=max(self.settings.max_attachments_per_message, len(att_ids)),
        )
        row.status, row.processed_at, row.message_id, row.last_error = "processed", clock.now(), msg.id, None
        return {"status": "created", "event_id": row.id, "message_id": msg.id, "conversation_id": conversation_id}

    def _resolve_binding(self, db: Session, conn: ImConnection, event: InboundEvent) -> str | None:
        b = db.scalar(
            select(ChatBinding).where(ChatBinding.connection_id == conn.id, ChatBinding.external_chat_id == event.external_chat_id)
        )
        if b is not None:
            return b.conversation_id
        if not conn.auto_create_conversations:
            return None
        title = f"{event.external_chat_title or event.external_chat_id} · {conn.provider}"
        conv = create_conversation(db, title[:300], via="im")
        db.execute(
            pg_insert(ChatBinding)
            .values(id=_new_id("bind"), provider=conn.provider, connection_id=conn.id,
                    external_chat_id=event.external_chat_id, external_chat_title=event.external_chat_title,
                    conversation_id=conv.id, created_at=clock.now())
            .on_conflict_do_nothing(constraint="uq_chat_binding")
        )
        b = db.scalar(
            select(ChatBinding).where(ChatBinding.connection_id == conn.id, ChatBinding.external_chat_id == event.external_chat_id)
        )
        assert b is not None
        return b.conversation_id

    def retry_event(self, event_id: str) -> dict[str, Any]:
        """Re-ingest a failed InboundEvent from its stored normalized payload."""
        with control_session() as db:
            row = db.get(InboundEventRow, event_id)
            if row is None:
                raise ValueError("event not found")
            if row.status != "failed":
                raise ValueError(f"only failed events can be retried (status={row.status})")
            norm = dict(row.normalized or {})
        ev = inbound_event_from_json(norm)
        return self.ingest(ev)


def inbound_event_from_json(d: dict[str, Any]) -> InboundEvent:
    occurred = datetime.fromisoformat(d["occurred_at"]) if d.get("occurred_at") else None
    sender_d = d.get("sender")
    sender = SenderInfo(
        external_id=sender_d.get("external_id"),
        display_name=sender_d.get("display_name"),
        username=sender_d.get("username"),
        is_bot=sender_d.get("is_bot"),
        extra=dict(sender_d.get("extra") or {}),
    ) if isinstance(sender_d, dict) else None
    atts = [
        InboundAttachmentRef(
            provider_file_id=str(a["provider_file_id"]),
            filename=a.get("filename"),
            mime=a.get("mime"),
            size_bytes=a.get("size_bytes"),
            kind=a.get("kind") or "file",
            fetch_hint=dict(a.get("fetch_hint") or {}),
        )
        for a in (d.get("attachments") or [])
        if isinstance(a, dict) and a.get("provider_file_id")
    ]
    return InboundEvent(
        provider=str(d["provider"]),
        connection_id=str(d["connection_id"]),
        external_chat_id=str(d["external_chat_id"]),
        event_type=str(d.get("event_type") or "message.created"),
        event_id=d.get("event_id"),
        external_message_id=d.get("external_message_id"),
        external_chat_title=d.get("external_chat_title"),
        occurred_at=occurred,
        sender=sender,
        text=str(d.get("text") or ""),
        attachments=atts,
        provider_metadata=dict(d.get("provider_metadata") or {}),
    )


def poll_telegram_connections(settings: Settings, store: BlobStore,
                              adapters: dict[str, MessagingAdapter]) -> dict[str, int]:
    """Poll enabled Telegram connections configured with mode='polling'. Safe no-op when none exist."""
    from .telegram import TelegramAdapter

    adapter = adapters.get("telegram")
    if not isinstance(adapter, TelegramAdapter):
        return {"connections": 0, "ingested": 0, "failed": 0}
    with control_session() as db:
        conns = [
            c for c in db.scalars(select(ImConnection).where(
                ImConnection.provider == "telegram", ImConnection.enabled.is_(True)
            ))
            if (c.config or {}).get("mode") == "polling"
        ]
        targets = [(c.id, connection_context(c), (c.config or {}).get("polling_offset")) for c in conns]
    if not targets:
        return {"connections": 0, "ingested": 0, "failed": 0}

    ingestion = IngestionService(settings, store, adapters)
    ingested = failed = 0
    for conn_id, ctx, offset in targets:
        if not ctx.secrets.get("bot_token"):
            continue
        try:
            updates = adapter.fetch_updates(ctx, offset=offset if isinstance(offset, int) else None, timeout=0)
        except Exception as e:  # noqa: BLE001
            log.warning("telegram poll for %s failed: %s", conn_id, e)
            failed += 1
            continue
        next_offset: int | None = None
        for upd in updates:
            uid = upd.get("update_id")
            events = adapter.parse_update(ctx, upd)
            for ev in events:
                res = ingestion.ingest(ev)
                if res.get("status") == "failed":
                    failed += 1
                else:
                    ingested += 1
            # ingest commits failed events with their normalized payload. They remain
            # available for manual retry without blocking unrelated updates.
            if isinstance(uid, int):
                next_offset = uid + 1
        if next_offset is not None:
            with control_session() as db:
                row = db.get(ImConnection, conn_id, with_for_update=True)
                if row is not None:
                    current = (row.config or {}).get("polling_offset")
                    row.config = {
                        **(row.config or {}),
                        "polling_offset": max(current, next_offset) if isinstance(current, int) else next_offset,
                    }
    return {"connections": len(targets), "ingested": ingested, "failed": failed}


def bind_chat(db: Session, connection_id: str, external_chat_id: str, conversation_id: str, title: str | None = None) -> ChatBinding:
    conn = db.get(ImConnection, connection_id)
    if conn is None:
        raise ValueError("connection not found")
    b = db.scalar(select(ChatBinding).where(ChatBinding.connection_id == connection_id, ChatBinding.external_chat_id == external_chat_id))
    if b is None:
        b = ChatBinding(provider=conn.provider, connection_id=connection_id, external_chat_id=external_chat_id,
                        external_chat_title=title, conversation_id=conversation_id)
        db.add(b)
    else:
        b.conversation_id = conversation_id
    db.flush()
    return b


def failed_events(db: Session, older_than: timedelta = timedelta(0)) -> list[InboundEventRow]:
    cutoff = clock.now() - older_than
    return list(db.scalars(select(InboundEventRow).where(InboundEventRow.status == "failed", InboundEventRow.received_at <= cutoff)))


def _new_id(prefix: str) -> str:
    from ..models import new_id

    return new_id(prefix)


def _new_event_id() -> str:
    return _new_id("evt")
