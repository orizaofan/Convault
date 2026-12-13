"""One domestic Feishu app, one paired human, one private conversation. Outbound notices are separately opt-in."""
from __future__ import annotations

import hashlib
import json
import secrets
import time

from sqlalchemy import select

from ..db import control_session, tenant_session
from ..models import ImConnection, User, Message
from ..services import conversations as conv
from ..services.webhooks import _decrypt_secret, _encrypt_secret
from .base import ConnectionContext
from .feishu import FeishuAdapter, _match


def _unpaired_config(cfg: dict, box: str) -> dict:
    """Clear pairing while preserving any encrypted outbound App Secret (`notify_box`) and invalidating old notices."""
    out: dict = {"private_box": box}
    if cfg.get("notify_box"):
        out["notify_box"] = cfg["notify_box"]
        out["notify_generation"] = time.time_ns()
    return out


def _extract_message_text(m: dict) -> str | None:
    """Extract plain text from Feishu `text` or `post` (rich-text) message payloads."""
    mtype = m.get("message_type")
    raw_content = m.get("content")
    if not isinstance(raw_content, str):
        return None
    content = json.loads(raw_content)
    if not isinstance(content, dict):
        return None
    if mtype == "text":
        txt = content.get("text")
        return txt if isinstance(txt, str) else None
    if mtype == "post":
        # Feishu `post` may wrap localized blocks (`{"zh_cn": {"title": ..., "content": [...]}}`) or be flat.
        block = content
        if "content" not in block:
            for val in content.values():
                if isinstance(val, dict) and isinstance(val.get("content"), list):
                    block = val
                    break
        rows = block.get("content")
        if not isinstance(rows, list):
            return None
        lines: list[str] = []
        title = block.get("title")
        if isinstance(title, str) and title.strip():
            lines.append(title.strip())
        for para in rows:
            if not isinstance(para, list):
                continue
            parts: list[str] = []
            for el in para:
                if not isinstance(el, dict):
                    continue
                tag = el.get("tag")
                if tag == "text" and isinstance(el.get("text"), str):
                    parts.append(el["text"])
                elif tag == "a":
                    label = el.get("text") if isinstance(el.get("text"), str) else ""
                    href = el.get("href") if isinstance(el.get("href"), str) else ""
                    parts.append(f"{label} ({href})" if label and href and label != href else (label or href))
            if parts:
                lines.append("".join(parts))
        return "\n".join(lines)
    return None


def configure(db, settings, uid, app_id, encrypt_key, verification_token):
    c = db.scalar(select(ImConnection).where(ImConnection.provider == "feishu",
                  ImConnection.external_account_id == app_id).with_for_update())
    if c:
        raise conv.Invalid("应用已配置 / app already configured")
    c = ImConnection(provider="feishu", external_account_id=app_id, display_name="飞书私聊",
                     target_user_id=uid, auto_create_conversations=False)
    db.add(c)
    db.flush()
    box = _encrypt_secret(settings, "feishu:" + c.id, json.dumps(
        dict(encrypt_key=encrypt_key, verification_token=verification_token)))
    c.config = {"private_box": box}
    return c


def pairing(db, uid, iid, remove):
    c = db.get(ImConnection, iid, with_for_update=True)
    if not c or c.target_user_id != uid or c.provider != "feishu" or not c.config.get("private_box"):
        raise conv.NotFound("connection not found")
    cfg = _unpaired_config(c.config, c.config["private_box"])
    if remove:
        c.config = cfg
        return {}
    if c.config.get("paired") or not c.enabled:
        raise conv.Invalid("Already paired or disabled")
    code = "CV-" + secrets.token_hex(12)
    c.config = dict(cfg, digest=hashlib.sha256(code.encode()).hexdigest(), expires=time.time() + 900)
    return {"code": code}


def receive(settings, iid, headers, raw):
    with control_session() as db:
        c = db.get(ImConnection, iid)
        if not c or not c.enabled or not c.target_user_id or not c.config.get("private_box"):
            raise conv.NotFound("connection not found")
        uid, box = c.target_user_id, c.config["private_box"]
        keys = json.loads(_decrypt_secret(settings, "feishu:" + iid, box))
        ctx = ConnectionContext(iid, "feishu", c.external_account_id, {}, keys)

    # Support both encrypted and plaintext `url_verification` probes during Feishu Console setup;
    # real message events always require valid AES-256-CBC encryption AND HMAC signature.
    plain_probe = None
    if len(raw) <= 4096:
        parsed_raw = json.loads(raw)
        if isinstance(parsed_raw, dict) and "encrypt" not in parsed_raw:
            if parsed_raw.get("type") != "url_verification":
                raise ValueError("Unsigned plaintext Feishu event rejected")
            plain_probe = parsed_raw

    data = plain_probe if plain_probe is not None else FeishuAdapter()._decode(ctx, headers, raw, url_check=True)
    if data.get("type") == "url_verification":
        if (_match(data.get("token"), keys["verification_token"]) and isinstance(data.get("challenge"), str)
                and 0 < len(data["challenge"]) <= 512):
            return {"challenge": data["challenge"]}
        raise ValueError()
    h = data["header"]
    if not (_match(h.get("app_id"), ctx.external_account_id) and _match(h.get("token"), keys["verification_token"])):
        raise ValueError()
    if data.get("schema") != "2.0" or h.get("event_type") != "im.message.receive_v1":
        return {}
    m, s = data["event"]["message"], data["event"]["sender"]
    if (m.get("chat_type") != "p2p" or m.get("message_type") not in ("text", "post")
            or s.get("sender_type") != "user" or s.get("tenant_key") != h.get("tenant_key")):
        return {}
    identity = [h["tenant_key"], s["sender_id"]["open_id"], m["chat_id"]]
    mid = m["message_id"]
    if not all(isinstance(v, str) and 0 < len(v) <= 128 for v in [*identity, mid]):
        raise ValueError()
    text = _extract_message_text(m)
    if not isinstance(text, str) or not text.strip() or len(text) > 100000 or "\x00" in text:
        return {}
    sent = int(m["create_time"])
    with tenant_session(uid) as db:
        c = db.get(ImConnection, iid, with_for_update=True)
        u = db.get(User, uid)
        if (not u or u.status != "active" or u.disabled_at or not c or not c.enabled
                or c.target_user_id != uid or c.config.get("private_box") != box):
            return {}
        cfg = c.config
        if not cfg.get("paired"):
            if cfg.get("expires", 0) < time.time() or not _match(
                    hashlib.sha256(text.strip().encode()).hexdigest(), cfg.get("digest")):
                return {}
            inbox = conv.create_conversation(db, "飞书收件箱", via="im", private=True)
            next_cfg = _unpaired_config(cfg, box)
            next_cfg.update(paired=identity, cid=inbox.id, since=sent)
            c.config = next_cfg
            return {}
        if identity != cfg["paired"] or sent <= cfg["since"] or text.strip().startswith("CV-"):
            return {}
        if text.strip() == "/unbind":
            c.config = _unpaired_config(cfg, box)
            return {}
        # The connection lock serializes retries. Deduplicate across inbox replacements,
        # including soft-deleted conversations, before creating a new inbox.
        if db.scalar(select(Message.id).where(
            Message.provider == "feishu", Message.connection_id == iid,
            Message.external_chat_id == identity[2], Message.external_message_id == mid,
        )) is not None:
            return {}
        try:
            inbox = conv.get_conversation(db, cfg["cid"], lock=True)
        except conv.NotFound:
            inbox = conv.create_conversation(db, "飞书收件箱", via="im", private=True)
            cfg = {**cfg, "cid": inbox.id}
            c.config = cfg
        if not inbox.private or inbox.archived_at:
            return {}
        dedupe = "fs:" + hashlib.sha256((iid + ":" + mid).encode()).hexdigest()
        sender_meta = {"display_name": u.username, "username": u.username, "external_id": identity[1]}
        saved, created = conv.post_message(
            db,
            inbox.id,
            text,
            client_message_id=dedupe,
            provenance=conv.Provenance(
                source_kind="im",
                provider="feishu",
                connection_id=iid,
                external_message_id=mid,
                external_chat_id=identity[2],
                sender=sender_meta,
            ),
        )
        if created:
            from .feishu_notify import queue
            queue(db, uid, 'receipt', inbox.id, saved.id)
    return {}
