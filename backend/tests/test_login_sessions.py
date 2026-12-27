"""Signed-in browsers: what the list shows, and ending one or all of the others."""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import select

from app import clock as clock_mod
from app.db import control_session, session_scope
from app.models import DownloadGrant, WebSession
from app.services.sessions import describe

from .conftest import login, make_token, new_conversation, provision_user, send, upload

MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36"
IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1"


def signed_in(app, ua: str, **kw) -> TestClient:
    return login(TestClient(app, headers={"User-Agent": ua}), **kw)


def items(c: TestClient) -> list[dict]:
    r = c.get("/api/auth/sessions")
    assert r.status_code == 200, r.text
    return r.json()["items"]


@pytest.mark.parametrize("ua,browser,system,kind", [
    (MAC, "Chrome", "macOS", "computer"),
    (IPHONE, "Safari", "iPhone", "phone"),
    (MAC + " Edg/151.0.0.0", "Edge", "macOS", "computer"),
    ("Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox", "Windows", "computer"),
    ("Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Mobile Safari/537.36", "Chrome", "Android", "phone"),
    ("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0", "WeChat", "iPhone", "phone"),
    ("curl/8.9", None, None, "unknown"),
    (None, None, None, "unknown"),
])
def test_describe(ua, browser, system, kind):
    assert describe(ua) == {"browser": browser, "system": system, "kind": kind}


def test_list_shows_own_live_sessions_without_credentials(app, settings):
    provision_user(settings.database_url, "bob", "bob-password-123")
    here, phone = signed_in(app, MAC), signed_in(app, IPHONE)
    signed_in(app, IPHONE, username="bob", password="bob-password-123")
    signed_out = signed_in(app, MAC)
    signed_out.post("/api/auth/logout")

    shown = items(here)
    assert [(i["current"], i["system"]) for i in shown] == [(True, "macOS"), (False, "iPhone")]
    assert [i["current"] for i in items(phone)] == [True, False]
    with control_session() as db:
        stored = set(db.scalars(select(WebSession.id)))
    assert not stored & {i["id"] for i in shown}


def test_expired_sessions_are_not_listed(app, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    signed_in(app, IPHONE)
    fake.advance(seconds=settings.session_ttl_hours * 3600 - 60)
    here = signed_in(app, MAC)
    assert len(items(here)) == 2
    fake.advance(seconds=61)
    assert len(items(here)) == 1


def test_end_one_session(app, settings):
    provision_user(settings.database_url, "bob", "bob-password-123")
    here, phone, other = signed_in(app, MAC), signed_in(app, IPHONE), signed_in(app, MAC)
    bob = signed_in(app, MAC, username="bob", password="bob-password-123")
    ref = next(i["id"] for i in items(here) if i["system"] == "iPhone")

    assert bob.delete(f"/api/auth/sessions/{ref}").status_code == 404  # someone else's
    assert phone.delete(f"/api/auth/sessions/{ref}").status_code == 404  # signing out is a separate action
    assert here.delete(f"/api/auth/sessions/{ref}", headers={"X-CSRF-Token": "wrong"}).status_code == 403
    assert phone.get("/api/conversations").status_code == 200

    assert here.delete(f"/api/auth/sessions/{ref}").status_code == 200
    assert phone.get("/api/conversations").status_code == 401
    assert other.get("/api/conversations").status_code == 200
    assert here.delete(f"/api/auth/sessions/{ref}").status_code == 404


def test_end_others_keeps_this_browser_and_ends_download_links(app):
    here, phone, other = signed_in(app, MAC), signed_in(app, IPHONE), signed_in(app, MAC)
    conv = new_conversation(here, "files")
    att = upload(here, conv["id"], "a.txt", b"hello", "text/plain")
    send(here, conv["id"], "x", [att["id"]])
    link = phone.post(f"/api/attachments/{att['id']}/download-url")
    assert link.status_code in (200, 201), link.text

    assert here.post("/api/auth/sessions/end-others").json() == {"ended": 2}
    assert [phone.get("/api/auth/me").status_code, other.get("/api/auth/me").status_code] == [401, 401]
    assert [i["current"] for i in items(here)] == [True]
    with session_scope() as db:
        assert db.scalars(select(DownloadGrant).where(DownloadGrant.revoked_at.is_(None))).all() == []
    assert here.post("/api/auth/sessions/end-others").json() == {"ended": 0}


def test_agent_tokens_cannot_see_or_end_sessions(app):
    here = signed_in(app, MAC)
    token = {"Authorization": f"Bearer {make_token(here)['token']}"}
    with TestClient(app) as agent:
        assert agent.get("/api/auth/sessions", headers=token).status_code in (401, 403)
        assert agent.post("/api/auth/sessions/end-others", headers=token).status_code in (401, 403)
    assert len(items(here)) == 1
