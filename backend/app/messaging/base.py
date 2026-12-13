"""Provider-neutral messaging adapter contract and normalized event model.

Every inbound IM integration (Telegram, WhatsApp, Feishu/Lark, mock...) turns
provider payloads into `InboundEvent`s. Ingestion (messaging/ingest.py) then
uses the same conversation + attachment services as the web UI.

Identifiers are always strings: providers differ (Telegram int64 chat ids,
WhatsApp phone-number ids/wamid strings, Feishu open_chat_id/message_id).
Capabilities differ per provider; consult `AdapterCapabilities` rather than
assuming Telegram-like behavior everywhere.
"""

from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Iterator, Mapping
from dataclasses import asdict, dataclass, field
from datetime import datetime
from typing import Any


class OutboundDisabled(Exception):
    """Raised when outbound messaging is attempted while disabled (the default)."""


class AdapterNotImplemented(NotImplementedError):
    pass


class WebhookRejected(Exception):
    pass


@dataclass
class SenderInfo:
    external_id: str | None = None
    display_name: str | None = None
    username: str | None = None
    is_bot: bool | None = None
    extra: dict[str, Any] = field(default_factory=dict)


@dataclass
class InboundAttachmentRef:
    """Reference to provider-hosted media. Never stored as an attachment itself:
    ingestion always calls `fetch_attachment` and stores the bytes."""

    provider_file_id: str
    filename: str | None = None
    mime: str | None = None
    size_bytes: int | None = None
    kind: str = "file"  # file | photo | audio | video | voice | sticker | other
    fetch_hint: dict[str, Any] = field(default_factory=dict)  # provider-specific (may hold short-lived URLs)


@dataclass
class InboundEvent:
    provider: str
    connection_id: str
    external_chat_id: str
    event_type: str = "message.created"  # message.created | message.edited | message.deleted | other
    event_id: str | None = None
    external_message_id: str | None = None
    external_chat_title: str | None = None
    occurred_at: datetime | None = None
    sender: SenderInfo | None = None
    text: str = ""
    attachments: list[InboundAttachmentRef] = field(default_factory=list)
    provider_metadata: dict[str, Any] = field(default_factory=dict)

    def dedupe_key(self) -> str:
        if self.external_message_id:
            return f"msg:{self.external_chat_id}:{self.external_message_id}:{self.event_type}"
        if self.event_id:
            return f"evt:{self.event_id}"
        raise ValueError("event has neither external_message_id nor event_id; cannot deduplicate")

    def to_json(self) -> dict[str, Any]:
        d = asdict(self)
        d["occurred_at"] = self.occurred_at.isoformat() if self.occurred_at else None
        for a in d["attachments"]:
            a["fetch_hint"] = {k: v for k, v in a["fetch_hint"].items() if k not in ("content_b64", "url")}
        return d


@dataclass
class AdapterCapabilities:
    inbound_webhook: bool = False
    inbound_polling: bool = False
    attachment_fetch: bool = False
    outbound_text: bool = False
    outbound_files: bool = False
    edits_and_deletes: bool = False
    notes: str = ""


@dataclass
class ConnectionContext:
    """Runtime view of an ImConnection row plus secrets resolved from env vars."""

    id: str
    provider: str
    external_account_id: str
    config: dict[str, Any]
    secrets: dict[str, str]


class MessagingAdapter(ABC):
    provider: str = "abstract"
    label: str = ""
    # "working"      — usable end to end in this build
    # "partial"      — some pieces implemented & unit-tested, not usable live
    # "unimplemented"— entry point only
    implementation_status: str = "unimplemented"
    status_note: str = ""
    capabilities = AdapterCapabilities()

    def verify_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> bool:
        raise AdapterNotImplemented(f"{self.provider}: webhook verification not implemented")

    def challenge_response(self, conn: ConnectionContext, method: str, query: Mapping[str, str],
                           headers: Mapping[str, str], body: bytes) -> tuple[int, str, str] | None:
        """Provider URL-verification handshakes (e.g. WhatsApp hub.challenge,
        Feishu url_verification). Returns (status, content_type, body) or None."""
        return None

    @abstractmethod
    def parse_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> list[InboundEvent]: ...

    def fetch_attachment(self, conn: ConnectionContext, ref: InboundAttachmentRef) -> Iterator[bytes]:
        raise AdapterNotImplemented(f"{self.provider}: attachment retrieval not implemented")

    def send_notification(self, conn: ConnectionContext, external_chat_id: str, text: str, *, enabled: bool) -> None:
        """Optional outbound capability. `enabled` must come from settings
        (OUTBOUND_MESSAGING_ENABLED, default false)."""
        if not enabled:
            raise OutboundDisabled("outbound messaging is disabled (OUTBOUND_MESSAGING_ENABLED=false)")
        raise AdapterNotImplemented(f"{self.provider}: outbound messaging not implemented")

    def describe(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "label": self.label,
            "implementation_status": self.implementation_status,
            "status_note": self.status_note,
            "capabilities": asdict(self.capabilities),
        }
