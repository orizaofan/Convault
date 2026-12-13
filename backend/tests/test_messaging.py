"""Phase 3: normalized IM ingestion, idempotency, provenance, adapters."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import socket

import pytest

from app.db import session_scope
from app.messaging.base import ConnectionContext, OutboundDisabled
from app.messaging.mock import sign
from app.models import ChatBinding, InboundEvent, Message

from .conftest import new_conversation

SECRET = "mock-secret-for-tests"


@pytest.fixture
def mock_conn(client, monkeypatch):
    monkeypatch.setenv("TEST_MOCK_SECRET", SECRET)
    r = client.post("/api/im/connections", json={
        "provider": "mock", "external_account_id": "bot-1", "display_name": "测试机器人",
        "secret_env": {"webhook_secret": "TEST_MOCK_SECRET"},
    })
    assert r.status_code == 201, r.text
    return r.json()


def event(msg_id="m-1", chat="chat-42", text="来自IM的消息", attachments=None, event_id=None, date="2026-10-01T08:00:00Z", **kw):
    d = {"chat": {"id": chat, "title": "项目群"},
         "message": {"id": msg_id, "date": date, "text": text, "from": {"id": "u-7", "name": "李四", "username": "lisi"},
                     "attachments": attachments or []}}
    if event_id:
        d["event_id"] = event_id
    d.update(kw)
    return d


def post_webhook(client, conn_id, payload, secret=SECRET):
    body = json.dumps(payload, ensure_ascii=False).encode()
    return client.post(f"/api/im/webhooks/{conn_id}", content=body, headers={"X-Mock-Signature": sign(body, secret)})


def test_ingest_creates_conversation_binding_and_provenance(client, mock_conn):
    data = b"%PDF-1.4 im attachment"
    r = post_webhook(client, mock_conn["id"], event(attachments=[
        {"file_id": "file-9", "name": "群文件.pdf", "mime": "application/pdf", "content_b64": base64.b64encode(data).decode()}]))
    assert r.status_code == 200, r.text
    res = r.json()["results"][0]
    assert res["status"] == "created"
    convs = client.get("/api/conversations").json()["items"]
    assert convs[0]["title"] == "项目群 · mock" and convs[0]["created_via"] == "im"
    msg = client.get(f"/api/conversations/{res['conversation_id']}/messages").json()["items"][0]
    src = msg["source"]
    assert src["kind"] == "im" and src["provider"] == "mock" and src["connection_id"] == mock_conn["id"]
    assert src["external_chat_id"] == "chat-42" and src["external_message_id"] == "m-1"
    assert src["sender"]["display_name"] == "李四" and src["sender"]["external_id"] == "u-7"
    assert src["original_event_at"] == "2026-10-01T08:00:00Z" and src["ingested_at"]
    att = msg["attachments"][0]
    assert att["source_kind"] == "im" and att["provenance"]["provider_file_id"] == "file-9"
    assert att["sha256"] == hashlib.sha256(data).hexdigest()
    assert client.get(f"/api/attachments/{att['id']}/content").content == data  # bytes stored, not a URL
    b = client.get(f"/api/im/connections/{mock_conn['id']}/bindings").json()["items"]
    assert b[0]["external_chat_id"] == "chat-42" and b[0]["conversation_id"] == res["conversation_id"]


def test_duplicate_delivery_is_idempotent(client, mock_conn, app):
    p = event(msg_id="dup-1", attachments=[{"file_id": "f", "name": "a.txt", "content_b64": base64.b64encode(b"a").decode()}])
    results = [post_webhook(client, mock_conn["id"], p).json()["results"][0] for _ in range(3)]
    assert [r["status"] for r in results] == ["created", "duplicate", "duplicate"]
    # Same message delivered again inside a different event envelope (new event_id)
    p2 = dict(p, event_id="another-envelope")
    assert post_webhook(client, mock_conn["id"], p2).json()["results"][0]["status"] == "duplicate"
    with session_scope() as db:
        assert db.query(Message).filter(Message.external_message_id == "dup-1").count() == 1
        assert db.query(InboundEvent).count() == 1
    conv = client.get("/api/conversations").json()["items"][0]
    assert conv["message_count"] == 1 and conv["attachment_count"] == 1


def test_failed_attachment_fetch_then_retry(client, mock_conn, app, settings):
    app.state.adapters["mock"].fetch_failures["flaky"] = 1
    p = event(msg_id="retry-1", attachments=[{"file_id": "flaky", "name": "f.bin", "content_b64": base64.b64encode(b"zz").decode()}])
    r1 = post_webhook(client, mock_conn["id"], p)
    assert r1.status_code == 500 and r1.json()["results"][0]["status"] == "failed"  # provider will redeliver
    with session_scope() as db:
        ev = db.query(InboundEvent).one()
        assert ev.status == "failed" and ev.attempts == 1 and "simulated" in ev.last_error
        assert db.query(Message).count() == 0
    blobs_after_failure = list(settings.blobs_dir.rglob("*"))
    assert [p for p in blobs_after_failure if p.is_file()] == []  # partial attempt cleaned up
    r2 = post_webhook(client, mock_conn["id"], p)
    assert r2.status_code == 200 and r2.json()["results"][0]["status"] == "created"
    with session_scope() as db:
        ev = db.query(InboundEvent).one()
        assert ev.status == "processed" and ev.attempts == 2


def test_out_of_order_events_preserve_original_timestamps(client, mock_conn):
    post_webhook(client, mock_conn["id"], event(msg_id="late", text="second", date="2026-10-01T09:00:00Z"))
    post_webhook(client, mock_conn["id"], event(msg_id="early", text="first", date="2026-10-01T08:00:00Z"))
    conv = client.get("/api/conversations").json()["items"][0]
    msgs = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"]
    assert [m["text"] for m in msgs] == ["second", "first"]  # ingestion order
    assert sorted(msgs, key=lambda m: m["source"]["original_event_at"])[0]["text"] == "first"


def test_explicit_binding_routes_to_existing_conversation(client, mock_conn):
    target = new_conversation(client, "手动绑定的会话")
    r = client.post(f"/api/im/connections/{mock_conn['id']}/bindings", json={"external_chat_id": "chat-bound", "conversation_id": target["id"]})
    assert r.status_code == 201
    post_webhook(client, mock_conn["id"], event(msg_id="b1", chat="chat-bound"))
    assert client.get(f"/api/conversations/{target['id']}").json()["message_count"] == 1
    with session_scope() as db:
        assert db.query(ChatBinding).count() == 1


def test_webhook_signature_and_unimplemented_providers(client, mock_conn):
    assert post_webhook(client, mock_conn["id"], event(), secret="wrong").status_code == 401
    unsigned = client.post(f"/api/im/webhooks/{mock_conn['id']}", content=b"{}")
    assert unsigned.status_code == 401
    assert client.post("/api/im/webhooks/imc_unknown", content=b"{}").status_code == 404
    # Unimplemented providers cannot be "connected" in this build; Telegram & Mock are working.
    for prov in ("whatsapp", "feishu"):
        r = client.post("/api/im/connections", json={"provider": prov, "external_account_id": "x", "display_name": "x"})
        assert r.status_code == 400, r.text
        assert "connections cannot be created" in r.json()["detail"]
    adapters = {a["provider"]: a for a in client.get("/api/im/adapters").json()["items"]}
    assert adapters["mock"]["implementation_status"] == "working"
    assert adapters["telegram"]["implementation_status"] == "working"
    assert adapters["whatsapp"]["implementation_status"] == "unimplemented"
    assert adapters["feishu"]["implementation_status"] == "private_only"
    # Webhooks are not session-authenticated, and the session cannot be used to bypass signatures.
    assert client.get("/api/im/events").status_code == 200


def test_edits_are_recorded_but_not_applied(client, mock_conn):
    post_webhook(client, mock_conn["id"], event(msg_id="e1", text="orig"))
    r = post_webhook(client, mock_conn["id"], event(msg_id="e1", text="edited", type="message.edited"))
    assert r.json()["results"][0]["status"] == "ignored"
    conv = client.get("/api/conversations").json()["items"][0]
    assert [m["text"] for m in client.get(f"/api/conversations/{conv['id']}/messages").json()["items"]] == ["orig"]


def test_no_outbound_messages_by_default(app, settings, monkeypatch):
    calls = []
    real_connect = socket.socket.connect

    def guard(self, addr):  # any real network egress during this test would be recorded
        calls.append(addr)
        return real_connect(self, addr)

    monkeypatch.setattr(socket.socket, "connect", guard)
    ctx = ConnectionContext(id="imc_x", provider="mock", external_account_id="a", config={}, secrets={})
    assert settings.outbound_messaging_enabled is False
    for adapter in app.state.adapters.values():
        with pytest.raises((OutboundDisabled, NotImplementedError)):
            adapter.send_notification(ctx, "chat", "hello", enabled=settings.outbound_messaging_enabled)
    assert app.state.adapters["mock"].outbox == []
    assert calls == []


def test_provider_verification_helpers():
    from app.messaging.feishu import FeishuAdapter
    from app.messaging.telegram import TelegramAdapter
    from app.messaging.whatsapp import WhatsAppAdapter

    tg = TelegramAdapter()
    ctx = ConnectionContext("c", "telegram", "bot", {}, {"webhook_secret": "s3cr3t"})
    assert tg.verify_webhook(ctx, {"x-telegram-bot-api-secret-token": "s3cr3t"}, b"{}")
    assert not tg.verify_webhook(ctx, {"x-telegram-bot-api-secret-token": "nope"}, b"{}")
    upd = {"update_id": 9001, "message": {"message_id": 77, "date": 1767225600, "chat": {"id": -100123, "title": "群"},
           "from": {"id": 5, "first_name": "Ann", "is_bot": False}, "caption": "看图",
           "photo": [{"file_id": "small", "file_size": 10}, {"file_id": "big", "file_size": 999}],
           "document": {"file_id": "doc1", "file_name": "a.pdf", "mime_type": "application/pdf", "file_size": 3}}}
    ev = tg.parse_webhook(ctx, {}, json.dumps(upd).encode())[0]
    assert ev.external_chat_id == "-100123" and ev.external_message_id == "77" and ev.text == "看图"
    assert {a.provider_file_id for a in ev.attachments} == {"doc1", "big"}
    # Missing bot_token raises RuntimeError (never leaks credentials)
    with pytest.raises(RuntimeError, match="bot_token"):
        list(tg.fetch_attachment(ctx, ev.attachments[0]))

    wa = WhatsAppAdapter()
    wctx = ConnectionContext("c", "whatsapp", "pn", {}, {"app_secret": "appsecret", "verify_token": "vt"})
    body = b'{"object":"whatsapp_business_account"}'
    good = "sha256=" + hmac.new(b"appsecret", body, hashlib.sha256).hexdigest()
    assert wa.verify_webhook(wctx, {"x-hub-signature-256": good}, body)
    assert not wa.verify_webhook(wctx, {"x-hub-signature-256": "sha256=00"}, body)
    assert wa.challenge_response(wctx, "GET", {"hub.mode": "subscribe", "hub.verify_token": "vt", "hub.challenge": "123"}, {}, b"") == (200, "text/plain", "123")
    assert wa.challenge_response(wctx, "GET", {"hub.mode": "subscribe", "hub.verify_token": "bad"}, {}, b"")[0] == 403

    fs = FeishuAdapter()
    fctx = ConnectionContext("c", "feishu", "app", {}, {"encrypt_key": "ek", "verification_token": "vt"})
    import time
    ts = str(int(time.time()))
    sig = hashlib.sha256(ts.encode() + b"nonce" + b"ek" + body).hexdigest()
    assert fs.verify_webhook(fctx, {"x-lark-request-timestamp": ts, "x-lark-request-nonce": "nonce", "x-lark-signature": sig}, body)
    ch = fs.challenge_response(fctx, "POST", {}, {}, json.dumps({"type": "url_verification", "challenge": "abc", "token": "vt"}).encode())
    assert ch == (200, "application/json", '{"challenge": "abc"}')


def test_telegram_live_webhook_media_allowlist_and_retry(client, monkeypatch):
    import requests as req_lib

    monkeypatch.setenv("TEST_TG_TOKEN", "999:SUPER-SECRET-TOKEN")
    monkeypatch.setenv("TEST_TG_SECRET", "tg-hook-secret")

    # Reject raw bot token accidentally pasted into secret_env
    bad = client.post("/api/im/connections", json={
        "provider": "telegram", "external_account_id": "@mybot", "display_name": "TG",
        "secret_env": {"bot_token": "999:SUPER-SECRET-TOKEN"},
    })
    assert bad.status_code == 400 and "environment variable name" in bad.json()["detail"]

    created = client.post("/api/im/connections", json={
        "provider": "telegram", "external_account_id": "@mybot", "display_name": "个人 Telegram",
        "secret_env": {"bot_token": "TEST_TG_TOKEN", "webhook_secret": "TEST_TG_SECRET"},
        "allowed_chat_ids": ["-100555"],
    })
    assert created.status_code == 201, created.text
    conn = created.json()
    assert conn["secrets_present"] == {"bot_token": True, "webhook_secret": True}
    assert conn["allowed_chat_ids"] == ["-100555"]

    fail_once = {"flag": True}
    pdf_bytes = b"%PDF-1.4 telegram file"

    class FakeResp:
        def __init__(self, status_code=200, json_data=None, chunks=None):
            self.status_code = status_code
            self._json = json_data
            self._chunks = chunks or []
            self.closed = False

        def json(self):
            return self._json

        def iter_content(self, chunk_size=65536):
            yield from self._chunks

        def close(self):
            self.closed = True

    def fake_post(url, json=None, timeout=None, **kw):
        if url.endswith("/getFile"):
            if fail_once["flag"]:
                fail_once["flag"] = False
                raise req_lib.ConnectionError("transient boom for 999:SUPER-SECRET-TOKEN")
            return FakeResp(200, {"ok": True, "result": {"file_path": "documents/doc_1.pdf"}})
        if url.endswith("/getMe"):
            return FakeResp(200, {"ok": True, "result": {"id": 42, "username": "mybot", "first_name": "MyBot"}})
        if url.endswith("/getWebhookInfo"):
            return FakeResp(200, {"ok": True, "result": {"url": "https://example.test/api/im/webhooks/" + conn["id"], "pending_update_count": 0}})
        if url.endswith("/setWebhook"):
            return FakeResp(200, {"ok": True, "result": True})
        raise AssertionError(f"unexpected POST {url}")

    def fake_get(url, stream=True, timeout=None, **kw):
        assert "/file/bot999:SUPER-SECRET-TOKEN/documents/doc_1.pdf" in url
        return FakeResp(200, chunks=[pdf_bytes[:8], pdf_bytes[8:]])

    monkeypatch.setattr(req_lib, "post", fake_post)
    monkeypatch.setattr(req_lib, "get", fake_get)

    # Disallowed chat is ignored cleanly without creating a conversation
    unallowed_upd = {"update_id": 100, "message": {"message_id": 1, "date": 1767225600, "chat": {"id": 777, "first_name": "Stranger"}, "text": "spam"}}
    r_ign = client.post(
        f"/api/im/webhooks/{conn['id']}",
        content=json.dumps(unallowed_upd).encode(),
        headers={"X-Telegram-Bot-Api-Secret-Token": "tg-hook-secret"},
    )
    assert r_ign.status_code == 200 and r_ign.json()["results"][0]["status"] == "ignored"
    assert client.get("/api/conversations").json()["items"] == []

    # Allowed chat with document: first attempt fails (token scrubbed from error), then retry succeeds
    good_upd = {
        "update_id": 101,
        "message": {
            "message_id": 2, "date": 1767225700,
            "chat": {"id": -100555, "title": "收集群"},
            "from": {"id": 10, "first_name": "Alice", "username": "alice"},
            "caption": "合同附件",
            "document": {"file_id": "tg_doc_1", "file_name": "contract.pdf", "mime_type": "application/pdf", "file_size": len(pdf_bytes)},
        },
    }
    r_fail = client.post(
        f"/api/im/webhooks/{conn['id']}",
        content=json.dumps(good_upd).encode(),
        headers={"X-Telegram-Bot-Api-Secret-Token": "tg-hook-secret"},
    )
    assert r_fail.status_code == 500
    assert "SUPER-SECRET-TOKEN" not in r_fail.text
    events = client.get("/api/im/events?status=failed").json()["items"]
    assert len(events) == 1 and "SUPER-SECRET-TOKEN" not in (events[0]["last_error"] or "")

    r_retry = client.post(f"/api/im/events/{events[0]['id']}/retry")
    assert r_retry.status_code == 200 and r_retry.json()["status"] == "created"
    convs = client.get("/api/conversations").json()["items"]
    assert len(convs) == 1 and convs[0]["title"] == "收集群 · telegram"
    msgs = client.get(f"/api/conversations/{convs[0]['id']}/messages").json()["items"]
    assert msgs[0]["text"] == "合同附件"
    att = msgs[0]["attachments"][0]
    assert att["original_name"] == "contract.pdf"
    assert client.get(f"/api/attachments/{att['id']}/content").content == pdf_bytes

    # Status check works
    st = client.get(f"/api/im/connections/{conn['id']}/telegram/status")
    assert st.status_code == 200 and st.json()["bot_username"] == "mybot"

    # Patch & delete connection
    patched = client.patch(f"/api/im/connections/{conn['id']}", json={"enabled": False, "mode": "polling"})
    assert patched.status_code == 200 and patched.json()["enabled"] is False and patched.json()["mode"] == "polling"
    deleted = client.delete(f"/api/im/connections/{conn['id']}")
    assert deleted.status_code == 200 and deleted.json()["deleted"] is True


def test_telegram_polling_advances_offset(client, settings, app, monkeypatch):
    import requests as req_lib
    from app.messaging.ingest import poll_telegram_connections

    monkeypatch.setenv("TEST_TG_POLL_TOKEN", "888:POLL-TOKEN")
    r = client.post("/api/im/connections", json={
        "provider": "telegram", "external_account_id": "@pollbot", "display_name": "Poll Bot",
        "mode": "polling", "secret_env": {"bot_token": "TEST_TG_POLL_TOKEN"},
    })
    assert r.status_code == 201, r.text
    seen_offsets = []

    class FakeResp:
        status_code = 200

        def __init__(self, data):
            self._data = data

        def json(self):
            return self._data

    def fake_post(url, json=None, timeout=None, **kw):
        assert url.endswith("/getUpdates")
        seen_offsets.append(json.get("offset"))
        if len(seen_offsets) == 1:
            return FakeResp({"ok": True, "result": [
                {"update_id": 500, "message": {"message_id": 11, "date": 1767225800, "chat": {"id": 99, "first_name": "Bob"}, "text": "轮询消息"}},
            ]})
        return FakeResp({"ok": True, "result": []})

    monkeypatch.setattr(req_lib, "post", fake_post)
    store = app.state.store
    out1 = poll_telegram_connections(settings, store, app.state.adapters)
    assert out1["ingested"] == 1 and out1["failed"] == 0
    out2 = poll_telegram_connections(settings, store, app.state.adapters)
    assert out2["ingested"] == 0 and seen_offsets == [None, 501]
    convs = client.get("/api/conversations").json()["items"]
    assert len(convs) == 1 and convs[0]["message_count"] == 1


def test_polling_failed_attachment_keeps_later_messages_and_retry(client, settings, app, monkeypatch):
    from app.messaging.ingest import poll_telegram_connections
    import requests

    monkeypatch.setenv("REVIEW_TG_TOKEN", "123:review")
    c = client.post("/api/im/connections", json={
        "provider": "telegram", "external_account_id": "@review_bot", "display_name": "review",
        "mode": "polling", "secret_env": {"bot_token": "REVIEW_TG_TOKEN"}
    }).json()
    class Response:
        def __init__(self, data):
            self.status_code = 200
            self.data = data
        def json(self):
            return self.data

    offsets = []
    download_ready = False
    def post(url, json=None, timeout=None, **kw):
        if url.endswith("/getUpdates"):
            offsets.append(json.get("offset"))
            return Response({"ok": True, "result": [] if json.get("offset") == 502 else [
                {"update_id": 500, "message": {"message_id": 1, "chat": {"id": 99},
                    "document": {"file_id": "too_large", "file_name": "large.zip", "file_size": 30000000}}},
                {"update_id": 501, "message": {"message_id": 2, "chat": {"id": 99}, "text": "later text"}}
            ]})
        if url.endswith("/getFile"):
            return Response({"ok": True, "result": {"file_path": "documents/test.txt"}}) if download_ready else Response({"ok": False, "description": "Bad Request: file is too big"})
        raise AssertionError(url)
    monkeypatch.setattr(requests, "post", post)
    result = poll_telegram_connections(settings, app.state.store, app.state.adapters)
    assert result["failed"] == 1 and result["ingested"] == 1
    poll_telegram_connections(settings, app.state.store, app.state.adapters)
    assert offsets == [None, 502]
    conv = client.get("/api/conversations").json()["items"][0]
    messages = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"]
    assert len(messages) == 1 and messages[0]["text"] == "later text"
    failed = client.get("/api/im/events").json()["items"]
    failed = next(e for e in failed if e["status"] == "failed")
    download_ready = True

    class Download:
        status_code = 200
        def iter_content(self, chunk_size):
            yield b"restored file"
        def close(self):
            pass

    monkeypatch.setattr(requests, "get", lambda *args, **kwargs: Download())
    retried = client.post(f"/api/im/events/{failed['id']}/retry")
    assert retried.status_code == 200 and retried.json()["status"] == "created"
    messages = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"]
    assert len(messages) == 2
    assert sum(m["text"] == "later text" for m in messages) == 1
