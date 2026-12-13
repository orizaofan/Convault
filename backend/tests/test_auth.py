"""Phase 5: authentication & authorization."""

from __future__ import annotations

import logging

from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.logging_setup import RedactFilter, redact

from .conftest import make_token, new_conversation, send, upload


def seeded(client, worker):
    conv = new_conversation(client, "secret")
    a = upload(client, conv["id"], "s.txt", b"secret")
    send(client, conv["id"], "机密内容", [a["id"]])
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    worker.drain()
    return conv, a, e


def test_unauthenticated_access_denied_everywhere(app, client, worker):
    conv, a, e = seeded(client, worker)
    grant_url = client.post(f"/api/attachments/{a['id']}/download-url").json()["url"].replace("http://testserver", "")
    with TestClient(app) as anon:
        for path in [
            "/api/conversations",
            f"/api/conversations/{conv['id']}",
            f"/api/conversations/{conv['id']}/messages",
            f"/api/attachments/{a['id']}",
            f"/api/attachments/{a['id']}/content",
            f"/api/attachments/{a['id']}/thumbnail",
            f"/api/exports/{e['export_id']}",
            f"/api/exports/{e['export_id']}/archive",
            "/api/tokens",
            "/api/ops/status",
            "/api/staging",
            "/api/config",
        ]:
            assert anon.get(path).status_code == 401, path
        assert anon.post("/api/conversations", json={"title": "x"}).status_code == 401
        assert anon.post(f"/api/conversations/{conv['id']}/uploads?filename=a", content=b"x").status_code == 401
        assert anon.get("/dl/cvd_forged-token").status_code == 401
        assert anon.get("/dl/not-even-prefixed").status_code == 401
        assert anon.post("/mcp", json={}).status_code == 401
        # health endpoints are public and leak nothing
        assert anon.get("/healthz").json() == {"status": "ok"}
        # a valid capability URL works without other credentials, but only for its object
        assert anon.get(grant_url).content == b"secret"


def test_csrf_required_for_session_writes(app, client):
    with TestClient(app) as c:
        from .conftest import login

        login(c)
        del c.headers["X-CSRF-Token"]
        assert c.post("/api/conversations", json={"title": "x"}).status_code == 403
        c.headers["X-CSRF-Token"] = "wrong"
        assert c.post("/api/conversations", json={"title": "x"}).status_code == 403
        assert c.get("/api/conversations").status_code == 200  # reads are fine


def test_api_tokens_are_read_export_only(app, client, worker):
    conv, a, e = seeded(client, worker)
    tok = make_token(client)
    with TestClient(app) as t:
        t.headers["Authorization"] = f"Bearer {tok['token']}"
        assert t.get("/api/conversations").status_code == 200
        assert t.get(f"/api/attachments/{a['id']}/content").content == b"secret"
        assert t.get(f"/api/exports/{e['export_id']}/archive").status_code == 200
        assert t.post("/api/conversations", json={"title": "x"}).status_code == 403
        assert t.post(f"/api/conversations/{conv['id']}/messages", json={"text": "x"}).status_code == 403
        assert t.patch(f"/api/conversations/{conv['id']}", json={"archived": True}).status_code == 403
        assert t.post(f"/api/conversations/{conv['id']}/uploads?filename=a", content=b"x").status_code == 403
        assert t.get("/api/tokens").status_code == 403
        assert t.post("/api/tokens", json={"name": "escalate"}).status_code == 403


def test_revoked_token_and_its_grants_stop_working(app, client, worker):
    conv, a, e = seeded(client, worker)
    tok = make_token(client)
    with TestClient(app) as t:
        t.headers["Authorization"] = f"Bearer {tok['token']}"
        st = t.get(f"/api/exports/{e['export_id']}").json()
        grant = st["download"]["url"].replace("http://testserver", "")
        assert t.get(grant).status_code == 200
        assert client.delete(f"/api/tokens/{tok['id']}").status_code == 200
        assert t.get("/api/conversations").status_code == 401
        assert t.get(f"/api/exports/{e['export_id']}/archive").status_code == 401
    with TestClient(app) as anon:
        assert anon.get(grant).status_code == 401, "capability URLs minted for a revoked token die with it"
    listed = client.get("/api/tokens").json()["items"]
    assert listed[0]["active"] is False and "token" not in listed[0]


def test_token_expiry_and_grant_expiry(app, client, worker):
    conv, a, e = seeded(client, worker)
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    r = client.post("/api/tokens", json={"name": "short", "conversation_ids": [conv["id"]], "expires_in_days": 1}).json()
    grant = client.post(f"/api/attachments/{a['id']}/download-url", json={"ttl_seconds": 60}).json()
    with TestClient(app) as t:
        t.headers["Authorization"] = f"Bearer {r['token']}"
        assert t.get("/api/conversations").status_code == 200
        assert t.get(grant["url"].replace("http://testserver", "")).status_code == 200
        fake.advance(seconds=61)
        assert t.get(grant["url"].replace("http://testserver", "")).status_code == 401  # cannot be reused after expiry
        fake.advance(days=2)
        assert t.get("/api/conversations").status_code == 401


def test_login_failures_throttled_and_password_hashed(app, settings, monkeypatch):
    monkeypatch.setattr("app.security.login_captcha._digits", lambda: "01357")
    from app.db import session_scope
    from app.models import User

    with TestClient(app) as c:
        with session_scope() as db:
            h = db.query(User).one().password_hash
        assert h.startswith("$argon2id$") and "test-password" not in h
        payload = {"username": "admin", "password": "nope"}
        for _ in range(settings.login_max_failures):
            response = c.post("/api/auth/login", json=payload)
            assert response.status_code == 401
            if challenge := response.json().get("captcha"):
                payload.update(captcha_id=challenge["id"], captcha_answer="01357")
        assert c.post("/api/auth/login", json={"username": "admin", "password": "test-password-123"}).status_code == 429


def test_logout_revokes_session(app, client):
    assert client.get("/api/auth/me").status_code == 200
    cookie = client.cookies.get("cv_session")
    client.post("/api/auth/logout")
    with TestClient(app) as c:
        c.cookies.set("cv_session", cookie)
        assert c.get("/api/auth/me").status_code == 401


def test_logs_redact_credentials(caplog):
    assert redact("GET /dl/cvd_abcdefghijk12345 HTTP/1.1") == "GET /dl/[redacted] HTTP/1.1"
    assert "cvt_" in redact("token cvt_abcdefghijklmnop") and "abcdefghijklmnop" not in redact("token cvt_abcdefghijklmnop")
    assert "sig123" not in redact("https://b.oss/x?OSSAccessKeyId=AK&Signature=sig123&Expires=1")
    rec = logging.LogRecord("uvicorn.access", logging.INFO, "", 0, '%s - "%s %s HTTP/%s" %d',
                            ("1.2.3.4", "GET", "/dl/cvd_SECRETSECRETSECRET", "1.1", 200), None)
    RedactFilter().filter(rec)
    assert "SECRET" not in rec.getMessage()
