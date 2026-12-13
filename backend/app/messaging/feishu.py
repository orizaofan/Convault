"""Domestic Feishu pilot decoder. Private deliveries use feishu_private. Group ingestion remains disabled."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import time
from collections.abc import Mapping

from cryptography.hazmat.primitives import padding
from cryptography.hazmat.primitives.ciphers import Cipher, algorithms, modes

from .base import AdapterCapabilities, ConnectionContext, InboundEvent, MessagingAdapter, SenderInfo

MAX_BYTES = 512 * 1024


def _match(actual, expected):
    return bool(expected and isinstance(actual, str) and hmac.compare_digest(actual.encode(), expected.encode()))


class FeishuAdapter(MessagingAdapter):
    provider = "feishu"
    label = "飞书"
    implementation_status = "private_only"
    status_note = "Paired private text only. Group ingestion disabled."
    capabilities = AdapterCapabilities(
        inbound_webhook=True, attachment_fetch=False, outbound_text=False, outbound_files=False, edits_and_deletes=False,
        notes="Domestic Feishu only. Requires a configured tenant, chat and explicit bot mention.",
    )

    def verify_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> bool:
        key = conn.secrets.get("encrypt_key")
        ts = headers.get("x-lark-request-timestamp", "")
        nonce = headers.get("x-lark-request-nonce", "")
        sig = headers.get("x-lark-signature", "")
        if not (key and ts.isascii() and ts.isdigit() and len(ts) <= 12 and 0 < len(nonce) <= 256
                and len(body) <= MAX_BYTES and abs(time.time() - int(ts)) <= 300):
            return False
        return _match(sig, hashlib.sha256((ts + nonce + key).encode() + body).hexdigest())

    def _decode(self, conn, headers, body, *, url_check=False):
        # Feishu's setup probe may omit signature headers. Only a small encrypted,
        # token-authenticated URL challenge may use that path, never a message.
        signed = self.verify_webhook(conn, headers, body)
        if not signed and not (url_check and len(body) <= 4096):
            raise ValueError("Invalid Feishu signature")
        try:
            raw = base64.b64decode(json.loads(body)["encrypt"], validate=True)
            key = hashlib.sha256(conn.secrets["encrypt_key"].encode()).digest()
            dec = Cipher(algorithms.AES(key), modes.CBC(raw[:16])).decryptor()
            padded = dec.update(raw[16:]) + dec.finalize()
            unpad = padding.PKCS7(128).unpadder()
            data = json.loads(unpad.update(padded) + unpad.finalize())
            if not isinstance(data, dict):
                raise ValueError()
            if not signed and (data.get("type") != "url_verification" or
                               not _match(data.get("token"), conn.secrets.get("verification_token"))):
                raise ValueError()
            return data
        except (KeyError, TypeError, ValueError, RecursionError):
            raise ValueError("Invalid Feishu envelope") from None

    def challenge_response(self, conn, method, query, headers, body):
        if method != "POST" or len(body) > MAX_BYTES:
            return None
        try:
            data = json.loads(body)
            if not isinstance(data, dict):
                return None
            if "encrypt" in data:
                data = self._decode(conn, headers, body)
            if data.get("type") != "url_verification":
                return None
            if not _match(data.get("token"), conn.secrets.get("verification_token")):
                raise ValueError()
            challenge = data.get("challenge")
            if not isinstance(challenge, str) or not 0 < len(challenge) <= 512:
                raise ValueError()
            return 200, "application/json", json.dumps({"challenge": challenge})
        except (ValueError, RecursionError):
            return 403, "application/json", '{"error":"invalid verification"}'

    def parse_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> list[InboundEvent]:
        data = self._decode(conn, headers, body)
        try:
            h = data["header"]
            if not (_match(h.get("token"), conn.secrets.get("verification_token"))
                    and _match(h.get("app_id"), conn.external_account_id)
                    and _match(h.get("tenant_key"), conn.config.get("tenant_key"))):
                raise ValueError()
            if data.get("schema") != "2.0" or h.get("event_type") != "im.message.receive_v1":
                return []
            m, s = data["event"]["message"], data["event"]["sender"]
            if (m.get("chat_type") != "group" or m.get("message_type") != "text"
                    or s.get("sender_type") != "user" or s.get("tenant_key") != h["tenant_key"]
                    or not _match(m.get("chat_id"), conn.config.get("chat_id"))):
                return []
            bot = conn.config.get("bot_open_id")
            if not bot or not any(v.get("id", {}).get("open_id") == bot for v in m.get("mentions", [])):
                return []
            sender = s["sender_id"]["open_id"]
            text = json.loads(m["content"])["text"]
            if not all(isinstance(x, str) and x for x in (sender, text, h["event_id"], m["message_id"])):
                raise ValueError()
            return [InboundEvent(provider=self.provider, connection_id=conn.id, external_chat_id=m["chat_id"],
                                 event_id=h["event_id"], external_message_id=m["message_id"], text=text,
                                 sender=SenderInfo(external_id=sender, is_bot=False),
                                 provider_metadata={k: m[k] for k in ("thread_id", "root_id", "parent_id") if m.get(k)})]
        except (KeyError, TypeError, AttributeError, ValueError, RecursionError):
            raise ValueError("Invalid Feishu event") from None
