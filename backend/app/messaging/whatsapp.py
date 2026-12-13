"""WhatsApp Business Platform (Cloud API) adapter — ENTRY POINT, NOT USABLE LIVE IN V1.

Platform facts that shape the design (do not assume Telegram parity):
  * Only WhatsApp Business accounts via Meta's Cloud API (or an approved BSP);
    personal WhatsApp accounts cannot be integrated officially.
  * Webhooks: GET verification handshake (`hub.mode=subscribe`,
    `hub.verify_token`, echo `hub.challenge`) and POST deliveries signed with
    `X-Hub-Signature-256: sha256=HMAC_SHA256(app_secret, raw_body)`.
  * Inbound media arrives as a media id; `GET /{media-id}` returns a
    short-lived URL which must be fetched with the access token. The bytes
    must be downloaded and stored; the URL is not durable.
  * Business-initiated outbound messages outside the 24h customer-service
    window require approved templates.

Implemented and unit-tested: GET handshake and POST signature verification.
Not implemented: payload parsing (entry[].changes[].value.messages[]), media
retrieval, outbound.

Secrets: app_secret, verify_token, access_token (via connection `secret_env`).
"""

from __future__ import annotations

import hashlib
import hmac
from collections.abc import Mapping

from .base import (
    AdapterCapabilities,
    AdapterNotImplemented,
    ConnectionContext,
    InboundEvent,
    MessagingAdapter,
)


class WhatsAppAdapter(MessagingAdapter):
    provider = "whatsapp"
    label = "WhatsApp (Cloud API)"
    implementation_status = "unimplemented"
    status_note = "Webhook handshake/signature verification only. Message parsing, media download and outbound are NOT implemented."
    capabilities = AdapterCapabilities(
        inbound_webhook=True, attachment_fetch=True, outbound_text=True, outbound_files=True,
        notes="Business accounts only; outbound outside 24h window needs templates; media URLs are short-lived.",
    )

    def verify_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> bool:
        secret = conn.secrets.get("app_secret")
        got = headers.get("x-hub-signature-256", "")
        if not secret or not got.startswith("sha256="):
            return False
        expected = "sha256=" + hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()
        return hmac.compare_digest(expected.encode(), got.encode())

    def challenge_response(self, conn, method, query, headers, body):  # noqa: ANN001
        if method != "GET":
            return None
        token = conn.secrets.get("verify_token")
        if query.get("hub.mode") == "subscribe" and token and hmac.compare_digest(
            query.get("hub.verify_token", "").encode(), token.encode()
        ):
            return 200, "text/plain", query.get("hub.challenge", "")
        return 403, "text/plain", "verification failed"

    def parse_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> list[InboundEvent]:
        raise AdapterNotImplemented("whatsapp: message parsing not implemented")
