"""Telegram Bot API adapter — live webhook & polling ingestion with streamed attachment fetch.

Implemented:
  * webhook verification via the `X-Telegram-Bot-Api-Secret-Token` header
    (set with setWebhook(secret_token=...)), constant-time compared;
  * parsing of `Update.message` / `Update.channel_post` / `edited_*` into InboundEvent
    (text/caption, document, photo (largest size), audio, video, voice, video_note,
    animation, sticker);
  * streamed attachment retrieval via `getFile(file_id)` -> `{api_base}/file/bot<token>/<file_path>`
    (the short-lived file path is never stored as the attachment);
  * webhook management (`setWebhook`, `deleteWebhook`, `getWebhookInfo`, `getMe`) and optional
    `getUpdates` polling for deployments without a public HTTPS endpoint;
  * optional outbound `sendMessage` (strictly disabled unless `OUTBOUND_MESSAGING_ENABLED=true`).

Secrets (env vars referenced from connection config `secret_env`):
  bot_token, webhook_secret (required for webhook mode).
Optional non-secret connection config:
  api_base_url (default https://api.telegram.org; set for self-hosted Bot API Server > 20 MB),
  mode ("webhook" | "polling"),
  allowed_chat_ids (list[str] allowlist; empty = accept all chats reaching the bot).
"""

from __future__ import annotations

import hmac
import json
import urllib.parse
from collections.abc import Iterator, Mapping
from datetime import UTC, datetime
from typing import Any

import requests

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

DEFAULT_API_BASE = "https://api.telegram.org"
CHUNK_SIZE = 64 * 1024

_MEDIA_DEFAULTS: dict[str, tuple[str, str]] = {
    "audio": ("mp3", "audio/mpeg"),
    "video": ("mp4", "video/mp4"),
    "voice": ("ogg", "audio/ogg"),
    "video_note": ("mp4", "video/mp4"),
    "animation": ("mp4", "video/mp4"),
}


def _scrub(text: str, token: str | None) -> str:
    if token:
        return text.replace(token, "<redacted>")
    return text


def normalize_api_base(raw: str | None, *, allow_private: bool = False) -> str:
    if not raw or not str(raw).strip():
        return DEFAULT_API_BASE
    url = str(raw).strip().rstrip("/")
    parsed = urllib.parse.urlparse(url)
    allowed_schemes = ("https", "http") if allow_private else ("https",)
    if parsed.scheme not in allowed_schemes or not parsed.netloc:
        raise ValueError("api_base_url must be a valid https:// URL" + (" or http:// URL" if allow_private else ""))
    if parsed.username or parsed.password:
        raise ValueError("api_base_url must not contain credentials")
    if url != DEFAULT_API_BASE:
        from ..services.conversations import Invalid
        from ..services.webhooks import validate_webhook_url

        try:
            validate_webhook_url(url, allow_private=allow_private)
        except Invalid as exc:
            raise ValueError(str(exc)) from exc
    return url


class TelegramAdapter(MessagingAdapter):
    provider = "telegram"
    label = "Telegram"
    implementation_status = "working"
    status_note = (
        "Live webhook & polling ingestion with streamed attachment download (photos, documents, "
        "audio, video, voice, stickers), chat allowlist, and optional self-hosted Bot API URL. "
        "Bots cannot observe deletions."
    )
    capabilities = AdapterCapabilities(
        inbound_webhook=True, inbound_polling=True, attachment_fetch=True, outbound_text=True, outbound_files=False,
        edits_and_deletes=False,
        notes="Cloud Bot API downloads up to 20 MB; configure a self-hosted Bot API server via api_base_url for larger files. Bots cannot see deletions.",
    )

    def _bot_token(self, conn: ConnectionContext) -> str:
        token = (conn.secrets.get("bot_token") or "").strip()
        if not token:
            env_name = (conn.config.get("secret_env") or {}).get("bot_token", "TELEGRAM_BOT_TOKEN")
            raise RuntimeError(f"Telegram bot_token secret is not set in environment ({env_name})")
        return token

    def _api_base(self, conn: ConnectionContext) -> str:
        from ..config import get_settings

        try:
            # A self-hosted Bot API server on a private network is allowed only when the operator opted in.
            return normalize_api_base(conn.config.get("api_base_url"),
                                      allow_private=get_settings().webhook_allow_private)
        except ValueError as e:
            raise RuntimeError(f"Telegram api_base_url rejected: {e}") from None

    def _api_call(self, conn: ConnectionContext, method: str, payload: dict[str, Any] | None = None,
                  *, timeout: float = 20.0) -> Any:
        token = self._bot_token(conn)
        base = self._api_base(conn)
        url = f"{base}/bot{token}/{method}"
        try:
            resp = requests.post(url, json=payload or {}, timeout=timeout, allow_redirects=False)
        except requests.RequestException as e:
            raise RuntimeError(f"Telegram API {method} network error: {_scrub(str(e), token)}") from None
        try:
            data = resp.json()
        except ValueError:
            raise RuntimeError(f"Telegram API {method} returned HTTP {resp.status_code}") from None
        if resp.status_code != 200 or not data.get("ok"):
            desc = _scrub(str(data.get("description") or f"HTTP {resp.status_code}"), token)
            raise RuntimeError(f"Telegram API {method} failed: {desc}")
        return data.get("result")

    def verify_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> bool:
        expected = conn.secrets.get("webhook_secret")
        got = headers.get("x-telegram-bot-api-secret-token")
        return bool(expected and got and hmac.compare_digest(expected.encode(), got.encode()))

    def parse_update(self, conn: ConnectionContext, upd: Mapping[str, Any]) -> list[InboundEvent]:
        kind = next((k for k in ("message", "channel_post", "edited_message", "edited_channel_post") if k in upd), None)
        if kind is None:
            return []
        m = upd[kind]
        if not isinstance(m, Mapping):
            return []
        chat = m.get("chat") or {}
        frm = m.get("from") or {}
        msg_id = m.get("message_id")
        atts: list[InboundAttachmentRef] = []
        if doc := m.get("document"):
            atts.append(InboundAttachmentRef(
                str(doc["file_id"]), doc.get("file_name"), doc.get("mime_type"), doc.get("file_size"), "file",
                {"file_unique_id": doc.get("file_unique_id")},
            ))
        if photos := m.get("photo"):
            p = max(photos, key=lambda x: x.get("file_size") or x.get("width", 0) * x.get("height", 0))
            atts.append(InboundAttachmentRef(
                str(p["file_id"]), f"photo_{msg_id}.jpg", "image/jpeg", p.get("file_size"), "photo",
                {"file_unique_id": p.get("file_unique_id")},
            ))
        for k, (ext, default_mime) in _MEDIA_DEFAULTS.items():
            if a := m.get(k):
                fname = a.get("file_name") or f"{k}_{msg_id}.{ext}"
                mime = a.get("mime_type") or default_mime
                atts.append(InboundAttachmentRef(
                    str(a["file_id"]), fname, mime, a.get("file_size"), k,
                    {"file_unique_id": a.get("file_unique_id")},
                ))
        if st := m.get("sticker"):
            ext = "webm" if st.get("is_video") else "tgs" if st.get("is_animated") else "webp"
            mime = "video/webm" if st.get("is_video") else "application/x-tgsticker" if st.get("is_animated") else "image/webp"
            atts.append(InboundAttachmentRef(
                str(st["file_id"]), f"sticker_{msg_id}.{ext}", mime, st.get("file_size"), "sticker",
                {"file_unique_id": st.get("file_unique_id"), "emoji": st.get("emoji")},
            ))
        title = chat.get("title") or " ".join(x for x in (chat.get("first_name"), chat.get("last_name")) if x) or chat.get("username")
        meta: dict[str, Any] = {k: m[k] for k in ("media_group_id", "message_thread_id") if k in m}
        if fwd := m.get("forward_origin"):
            if isinstance(fwd, Mapping):
                meta["forward_origin_type"] = fwd.get("type")
        if reply := m.get("reply_to_message"):
            if isinstance(reply, Mapping) and reply.get("message_id") is not None:
                meta["reply_to_message_id"] = str(reply["message_id"])
        return [InboundEvent(
            provider=self.provider,
            connection_id=conn.id,
            event_type="message.edited" if kind.startswith("edited") else "message.created",
            event_id=str(upd.get("update_id")),
            external_chat_id=str(chat.get("id")),
            external_chat_title=title,
            external_message_id=str(msg_id) if msg_id is not None else None,
            occurred_at=datetime.fromtimestamp(m["date"], UTC) if m.get("date") else None,
            sender=SenderInfo(
                external_id=str(frm["id"]) if frm.get("id") is not None else None,
                display_name=" ".join(x for x in (frm.get("first_name"), frm.get("last_name")) if x) or None,
                username=frm.get("username"), is_bot=frm.get("is_bot"),
            ) if frm else None,
            text=m.get("text") or m.get("caption") or "",
            attachments=atts,
            provider_metadata=meta,
        )]

    def parse_webhook(self, conn: ConnectionContext, headers: Mapping[str, str], body: bytes) -> list[InboundEvent]:
        try:
            upd = json.loads(body)
        except json.JSONDecodeError as e:
            raise WebhookRejected(str(e)) from e
        if not isinstance(upd, Mapping):
            raise WebhookRejected("Telegram update must be a JSON object")
        return self.parse_update(conn, upd)

    def fetch_attachment(self, conn: ConnectionContext, ref: InboundAttachmentRef) -> Iterator[bytes]:
        token = self._bot_token(conn)
        base = self._api_base(conn)
        info = self._api_call(conn, "getFile", {"file_id": ref.provider_file_id})
        file_path = str((info or {}).get("file_path") or "").lstrip("/")
        if not file_path or ".." in file_path.split("/"):
            raise RuntimeError("Telegram getFile returned an invalid file_path")
        download_url = f"{base}/file/bot{token}/{file_path}"
        try:
            resp = requests.get(download_url, stream=True, timeout=(10, 60), allow_redirects=False)
        except requests.RequestException as e:
            raise RuntimeError(f"Telegram file download failed: {_scrub(str(e), token)}") from None
        if resp.status_code != 200:
            code = resp.status_code
            resp.close()
            raise RuntimeError(f"Telegram file download returned HTTP {code}")

        def _stream() -> Iterator[bytes]:
            try:
                for chunk in resp.iter_content(chunk_size=CHUNK_SIZE):
                    if chunk:
                        yield chunk
            except requests.RequestException as e:
                raise RuntimeError(f"Telegram file stream interrupted: {_scrub(str(e), token)}") from None
            finally:
                resp.close()

        return _stream()

    def register_webhook(self, conn: ConnectionContext, webhook_url: str) -> dict[str, Any]:
        secret = (conn.secrets.get("webhook_secret") or "").strip()
        if not secret:
            env_name = (conn.config.get("secret_env") or {}).get("webhook_secret", "TELEGRAM_WEBHOOK_SECRET")
            raise RuntimeError(f"Telegram webhook_secret is not set in environment ({env_name})")
        if not webhook_url.startswith("https://"):
            raise ValueError("Telegram webhooks require an https:// PUBLIC_BASE_URL (or switch connection mode to polling)")
        self._api_call(conn, "setWebhook", {
            "url": webhook_url,
            "secret_token": secret,
            "allowed_updates": ["message", "channel_post", "edited_message", "edited_channel_post"],
        })
        return self.get_status(conn)

    def delete_webhook(self, conn: ConnectionContext, *, drop_pending_updates: bool = False) -> None:
        self._api_call(conn, "deleteWebhook", {"drop_pending_updates": drop_pending_updates})

    def get_status(self, conn: ConnectionContext) -> dict[str, Any]:
        me = self._api_call(conn, "getMe") or {}
        wh = self._api_call(conn, "getWebhookInfo") or {}
        return {
            "ok": True,
            "bot_id": me.get("id"),
            "bot_username": me.get("username"),
            "bot_name": " ".join(x for x in (me.get("first_name"), me.get("last_name")) if x) or None,
            "webhook_url": wh.get("url") or "",
            "pending_update_count": wh.get("pending_update_count", 0),
            "last_error_message": wh.get("last_error_message"),
            "last_error_date": datetime.fromtimestamp(wh["last_error_date"], UTC).isoformat() if wh.get("last_error_date") else None,
            "api_base_url": self._api_base(conn),
        }

    def fetch_updates(self, conn: ConnectionContext, *, offset: int | None = None,
                      timeout: int = 0, limit: int = 50) -> list[dict[str, Any]]:
        payload: dict[str, Any] = {
            "timeout": max(0, min(timeout, 30)),
            "limit": max(1, min(limit, 100)),
            "allowed_updates": ["message", "channel_post", "edited_message", "edited_channel_post"],
        }
        if offset is not None:
            payload["offset"] = offset
        res = self._api_call(conn, "getUpdates", payload, timeout=max(20.0, timeout + 10.0))
        return list(res) if isinstance(res, list) else []

    def send_notification(self, conn: ConnectionContext, external_chat_id: str, text: str, *, enabled: bool) -> None:
        if not enabled:
            raise OutboundDisabled("outbound messaging is disabled (OUTBOUND_MESSAGING_ENABLED=false)")
        self._api_call(conn, "sendMessage", {"chat_id": external_chat_id, "text": text})
