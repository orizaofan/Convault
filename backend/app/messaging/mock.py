"""Mock IM adapter: a working, credential-free implementation of the contract.

Webhook body (JSON)::

    {
      "event_id": "evt-123",                       # optional if message.id given
      "type": "message.created",                   # or message.edited / message.deleted
      "chat": {"id": "chat-1", "title": "项目群"},
      "message": {
        "id": "m-1",
        "date": "2026-10-29T10:00:00Z",
        "text": "你好",
        "from": {"id": "u-1", "name": "张三", "username": "zhangsan"},
        "attachments": [
          {"file_id": "f-1", "name": "a.pdf", "mime": "application/pdf", "content_b64": "..."}
        ]
      }
    }

Signature: header `X-Mock-Signature: sha256=<hex HMAC-SHA256(body, secret)>`
with the secret from the connection's `secret_env.webhook_secret` env var.

Outbound sends are only *recorded in memory* (never leave the process), and
only when outbound messaging is explicitly enabled.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
from collections.abc import Iterator, Mapping
from datetime import datetime

from .base import (
    AdapterCapabilities,
    ConnectionContext,
    InboundAttachmentRef,
    InboundEvent,
    MessagingAdapter,
    OutboundDisabled,
    SenderInfo,
    WebhookRejected,
)


def sign(body: bytes, secret: str) -> str:
    return "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


class MockAdapter(MessagingAdapter):
    provider = "mock"
    label = "Mock / 本地事件注入"
    implementation_status = "working"
    status_note = "Local test adapter. Accepts signed JSON events; attachments are carried inline as base64."
    capabilities = AdapterCapabilities(
        inbound_webhook=True, attachment_fetch=True, outbound_text=True,
        notes="Outbound text is recorded in-process only (never sent anywhere).",
    )

    def __init__(self) -> None:
        self.outbox: list[dict[str, str]] = []
        self.fetch_failures: dict[str, int] = {}  # file_id -> remaining simulated failures (tests)

    def verify_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> bool:
        secret = conn.secrets.get("webhook_secret")
        if not secret:
            return False
        got = headers.get("x-mock-signature", "")
        return hmac.compare_digest(got.encode(), sign(body, secret).encode())

    def parse_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> list[InboundEvent]:
        try:
            data = json.loads(body)
        except json.JSONDecodeError as e:
            raise WebhookRejected(f"invalid JSON: {e}") from e
        items = data if isinstance(data, list) else [data]
        return [self.event_from_dict(conn.id, d) for d in items]

    def event_from_dict(self, connection_id: str, d: dict) -> InboundEvent:
        chat = d.get("chat") or {}
        msg = d.get("message") or {}
        if "id" not in chat:
            raise WebhookRejected("chat.id is required")
        sender = msg.get("from")
        date = msg.get("date")
        atts = [
            InboundAttachmentRef(
                provider_file_id=str(a["file_id"]),
                filename=a.get("name"),
                mime=a.get("mime"),
                size_bytes=a.get("size"),
                kind=a.get("kind", "file"),
                fetch_hint={"content_b64": a.get("content_b64", "")},
            )
            for a in msg.get("attachments", [])
        ]
        return InboundEvent(
            provider=self.provider,
            connection_id=connection_id,
            event_type=d.get("type", "message.created"),
            event_id=str(d["event_id"]) if d.get("event_id") is not None else None,
            external_chat_id=str(chat["id"]),
            external_chat_title=chat.get("title"),
            external_message_id=str(msg["id"]) if msg.get("id") is not None else None,
            occurred_at=datetime.fromisoformat(date.replace("Z", "+00:00")) if date else None,
            sender=SenderInfo(
                external_id=str(sender.get("id")) if sender.get("id") is not None else None,
                display_name=sender.get("name"),
                username=sender.get("username"),
                is_bot=sender.get("is_bot"),
            ) if sender else None,
            text=msg.get("text", "") or "",
            attachments=atts,
            provider_metadata={k: v for k, v in (d.get("metadata") or {}).items()},
        )

    def fetch_attachment(self, conn: ConnectionContext, ref: InboundAttachmentRef) -> Iterator[bytes]:
        remaining = self.fetch_failures.get(ref.provider_file_id, 0)
        if remaining > 0:
            self.fetch_failures[ref.provider_file_id] = remaining - 1
            raise ConnectionError(f"simulated fetch failure for {ref.provider_file_id}")
        data = base64.b64decode(ref.fetch_hint.get("content_b64", ""))
        for i in range(0, len(data), 65536):
            yield data[i : i + 65536]
        if not data:
            yield b""

    def send_notification(self, conn: ConnectionContext, external_chat_id: str, text: str, *, enabled: bool) -> None:
        if not enabled:
            raise OutboundDisabled("outbound messaging is disabled (OUTBOUND_MESSAGING_ENABLED=false)")
        self.outbox.append({"connection_id": conn.id, "chat_id": external_chat_id, "text": text})
