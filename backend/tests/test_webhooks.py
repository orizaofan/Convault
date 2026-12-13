"""Outbound wake-up webhooks for Grok Bot (Standard Webhooks) and generic agent hooks:
SSRF blocking, encrypted secret storage, HMAC-SHA256 verification, work & steward triggers,
and zero-leak payloads."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from app import clock as clock_mod
from app.db import session_scope
from app.models import ApiToken
from app.services import webhooks as wh_svc
from app.worker import Worker

from .conftest import make_token, new_conversation, send
from .test_recorder import tool
from .test_steward import configure as configure_steward
from .test_work import EXECUTOR


def _start_receiver():
    received: list[dict] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            n = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(n)
            received.append({
                "path": self.path,
                "headers": {k.lower(): v for k, v in self.headers.items()},
                "raw": raw,
                "json": json.loads(raw.decode("utf-8")),
            })
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"accepted":true}')

        def log_message(self, fmt, *args):  # noqa: ANN001
            pass

    srv = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    port = srv.server_address[1]
    th = threading.Thread(target=srv.serve_forever, daemon=True)
    th.start()
    return srv, f"http://127.0.0.1:{port}/grok-hook", received


def _verify_standard_webhook(req: dict, whsec: str) -> None:
    wid = req["headers"]["webhook-id"]
    ts = req["headers"]["webhook-timestamp"]
    sig = req["headers"]["webhook-signature"]
    assert sig.startswith("v1,"), sig
    key = base64.b64decode(whsec.removeprefix("whsec_"))
    expected = "v1," + base64.b64encode(
        hmac.new(key, f"{wid}.{ts}.".encode("utf-8") + req["raw"], hashlib.sha256).digest()
    ).decode("ascii")
    assert hmac.compare_digest(sig, expected), f"signature mismatch: {sig} != {expected}"


def test_ssrf_blocks_http_and_private_ips(client):
    conv = new_conversation(client, "SSRF 检查")
    tok = make_token(client, "Grok", [conv["id"]], permissions=EXECUTOR)
    for bad in (
        "http://example.com/hook",
        "https://127.0.0.1/hook",
        "https://localhost/hook",
        "https://169.254.169.254/latest/meta-data/",
        "https://10.0.0.1/hook",
        "https://224.0.0.1/hook",
        "https://[::ffff:127.0.0.1]/hook",
        "https://[64:ff9b::127.0.0.1]/hook",
        "https://[2002:7f00:0001::1]/hook",
        "https://user:pass@example.com/hook",
    ):
        r = client.put(f"/api/tokens/{tok['id']}/webhook", json={
            "url": bad, "auth_mode": "standard_webhooks", "secret": "whsec_dGVzdGtleQ==",
        })
        assert r.status_code == 400, f"expected 400 for {bad}, got {r.status_code} {r.text}"
    # Embedded CR/LF in webhook secret is rejected on save.
    bad_sec = client.put(f"/api/tokens/{tok['id']}/webhook", json={
        "url": "https://1.1.1.1/hook", "auth_mode": "bearer", "secret": "tok\r\nX-Injected: 1",
    })
    assert bad_sec.status_code == 400


def test_send_http_pins_resolved_ip_against_dns_rebinding(monkeypatch):
    import socket

    srv, hook_url, received = _start_receiver()
    port = srv.server_address[1]
    calls = 0

    def fake_getaddrinfo(host, p, *args, **kwargs):  # noqa: ANN001
        nonlocal calls
        calls += 1
        assert host == "rebind.example.test"
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("127.0.0.1", p or port))]

    monkeypatch.setattr(socket, "getaddrinfo", fake_getaddrinfo)
    try:
        ok, status, err = wh_svc._send_http(
            f"http://rebind.example.test:{port}/grok-hook",
            {"Content-Type": "application/json"},
            b'{"event":"test"}',
            timeout=5,
            allow_private=True,
        )
        assert ok is True and status == 200 and err is None
        assert calls == 1  # single DNS resolution; connection pinned directly to the resolved IP
        assert len(received) == 1 and received[0]["headers"]["host"] == f"rebind.example.test:{port}"
    finally:
        srv.shutdown()


def test_grok_standard_webhook_end_to_end_and_zero_leak(client, anon, settings):
    settings.webhook_allow_private = True
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    srv, hook_url, received = _start_receiver()
    try:
        conv = new_conversation(client, "Grok 远程唤醒")
        secret_body = "机密消息正文-ABSOLUTE-SECRET-DO-NOT-LEAK"
        msg = send(client, conv["id"], secret_body)
        grok = make_token(client, "Grok Bot", [conv["id"]], permissions=EXECUTOR)
        whsec = "whsec_" + base64.b64encode(b"grok-bot-signing-key-32-bytes!!").decode("ascii")

        # 1. Save Grok Bot Standard Webhook
        r = client.put(f"/api/tokens/{grok['id']}/webhook", json={
            "url": hook_url,
            "auth_mode": "standard_webhooks",
            "secret": whsec,
            "events": ["work_assigned", "work_answered", "steward_requested"],
        })
        assert r.status_code == 200, r.text
        wh = r.json()["webhook"]
        assert wh["configured"] is True and wh["has_secret"] is True and "secret" not in wh
        assert whsec not in r.text  # never echoed back

        # Verify encrypted at rest in DB
        with session_scope() as db:
            row = db.get(ApiToken, grok["id"])
            assert row.webhook_secret_box and whsec not in row.webhook_secret_box

        # 2. Synchronous test wake verifies Standard Webhooks HMAC signature
        t = client.post(f"/api/tokens/{grok['id']}/webhook/test")
        assert t.status_code == 200 and t.json()["ok"] is True and t.json()["status"] == 200
        assert client.post(f"/api/tokens/{grok['id']}/webhook/test").status_code == 429
        assert len(received) == 1
        _verify_standard_webhook(received[0], whsec)
        assert received[0]["json"]["event"] == "test"

        # 3. Updating URL with secret=None preserves encrypted secret
        r2 = client.put(f"/api/tokens/{grok['id']}/webhook", json={
            "url": hook_url + "?v=2",
            "auth_mode": "standard_webhooks",
            "events": ["work_assigned", "work_answered", "steward_requested"],
        })
        assert r2.status_code == 200 and r2.json()["webhook"]["has_secret"] is True

        # 4. Creating work item assigned to Grok -> async worker delivers signed work_assigned (no secret text!)
        wi = client.post(f"/api/conversations/{conv['id']}/work-items", json={
            "title": "验证唤醒任务",
            "instructions": secret_body,
            "material_ids": [],
            "executor_token_id": grok["id"],
        })
        assert wi.status_code == 201, wi.text
        wid = wi.json()["work_item"]["work_item_id"]
        assert wi.json()["work_item"]["executor"]["has_webhook"] is True
        # Webhook-enabled bot is waiting_claim (calm), NOT waiting_executor (red alarm)!
        assert wi.json()["work_item"]["phase"]["code"] == "waiting_claim"
        assert wi.json()["work_item"]["phase"]["executor_wake"] == "webhook"

        # Burst coalescing: a second rapid wake for the same token merges into the queued job
        with session_scope() as db:
            wh_svc.enqueue_wake(db, grok["id"], "work_assigned", conversation_id=conv["id"], work_item_id=wid, force=True)

        worker = Worker(settings, role="main")
        assert worker.drain() == 1  # coalesced into 1 HTTP POST instead of 2!
        assert len(received) == 2
        _verify_standard_webhook(received[1], whsec)
        assert received[1]["json"]["event"] == "work_assigned"
        assert received[1]["json"]["coalesced_count"] == 2
        assert received[1]["json"]["work_item_id"] == wid
        assert secret_body not in received[1]["raw"].decode("utf-8")

        # Verify recent delivery history is recorded with latency_ms
        tok_list = client.get("/api/tokens").json()["items"]
        g_item = next(x for x in tok_list if x["id"] == grok["id"])
        assert len(g_item["webhook"]["history"]) >= 2
        assert g_item["webhook"]["history"][0]["ok"] is True
        assert isinstance(g_item["webhook"]["history"][0]["latency_ms"], int)

        # 5. Grok asks a question -> user answers -> worker delivers work_answered
        fake.advance(seconds=10)
        cl = tool(anon, grok, "claim_work_item", work_item_id=wid, idempotency_key="wh-claim-0001")
        tool(anon, grok, "request_user_input", run_id=cl["run_id"], question="确认格式？", idempotency_key="wh-ask-0001")
        ans = client.post(f"/api/work-items/{wid}/inputs", json={"kind": "answer", "text": "JSON 即可-" + secret_body})
        assert ans.status_code == 201
        assert worker.drain() >= 1
        assert len(received) == 3
        _verify_standard_webhook(received[2], whsec)
        assert received[2]["json"]["event"] == "work_answered"
        assert secret_body not in received[2]["raw"].decode("utf-8")

        # 6. Configure Grok as Steward -> user clicks "让管家总结" -> worker delivers steward_requested
        fake.advance(seconds=10)
        configure_steward(client, grok, [conv["id"]], actions={"index": False, "rename": False, "describe": False,
                                                               "summarize": True, "cool": False, "propose": False})
        sr = client.post(f"/api/messages/{msg['id']}/summarize")
        assert sr.status_code == 200
        assert worker.drain() >= 1
        assert len(received) == 4
        _verify_standard_webhook(received[3], whsec)
        assert received[3]["json"]["event"] == "steward_requested"
        assert received[3]["json"]["message_id"] == msg["id"]
        assert secret_body not in received[3]["raw"].decode("utf-8")

        # 7. Manual wake endpoint works directly
        mw = client.post(f"/api/tokens/{grok['id']}/wake", json={"conversation_id": conv["id"], "work_item_id": wid})
        assert mw.status_code == 200 and mw.json()["ok"] is True
        repeated = client.post(f"/api/tokens/{grok['id']}/wake")
        assert repeated.status_code == 429 and int(repeated.headers["retry-after"]) == mw.json()["retry_after"]
        assert len(received) == 5 and received[4]["json"]["event"] == "manual"

        # 8. Bearer & Custom Header modes work cleanly
        b = client.put(f"/api/tokens/{grok['id']}/webhook", json={
            "url": hook_url, "auth_mode": "bearer", "secret": "tok-bearer-xyz",
        })
        assert b.status_code == 200
        client.post(f"/api/tokens/{grok['id']}/webhook/test")
        assert received[-1]["headers"]["authorization"] == "Bearer tok-bearer-xyz"

        h = client.put(f"/api/tokens/{grok['id']}/webhook", json={
            "url": hook_url, "auth_mode": "header", "header_name": "X-Grok-Secret", "secret": "hdr-123",
        })
        assert h.status_code == 200
        client.post(f"/api/tokens/{grok['id']}/webhook/test")
        assert received[-1]["headers"]["x-grok-secret"] == "hdr-123"

        # 9. Disable & clear
        clr = client.put(f"/api/tokens/{grok['id']}/webhook", json={"url": ""})
        assert clr.status_code == 200 and clr.json()["webhook"]["configured"] is False
    finally:
        srv.shutdown()
        settings.webhook_allow_private = False


def test_webhook_retry_preserves_stable_webhook_id(client, settings):
    from app.models import Job

    conv = new_conversation(client, "重试幂等")
    tok = make_token(client, "RetryBot", [conv["id"]], permissions=EXECUTOR)
    whsec = "whsec_" + base64.b64encode(b"retry-idempotency-secret-key-32b").decode("ascii")
    srv, hook_url, received = _start_receiver()
    cfg = settings.model_copy(update={"webhook_allow_private": True})
    try:
        with session_scope() as db:
            wh_svc.configure_webhook(db, cfg, tok["id"], url=hook_url, secret=whsec,
                                     events=["work_assigned"], auth_mode="standard_webhooks")
        client.post(f"/api/conversations/{conv['id']}/work-items",
                    json={"title": "重试检查", "instructions": "执行", "executor_token_id": tok["id"]})
        with session_scope() as db:
            job = db.query(Job).filter(Job.kind == wh_svc.JOB_KIND).order_by(Job.id.desc()).first()
            payload = dict(job.payload)
        assert payload.get("webhook_id", "").startswith("msg_")
        wh_svc.deliver_wake_job(cfg, payload)
        wh_svc.deliver_wake_job(cfg, payload)
        assert len(received) == 2
        _verify_standard_webhook(received[0], whsec)
        _verify_standard_webhook(received[1], whsec)
        assert received[0]["headers"]["webhook-id"] == received[1]["headers"]["webhook-id"] == payload["webhook_id"]
    finally:
        srv.shutdown()
