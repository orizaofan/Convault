"""Changing a token's expiry after creation (2026-11-11)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app import clock as clock_mod

from .conftest import make_token, new_conversation, send, upload
from . import samples
from .test_handoff import snapshot
from .test_scopes import bearer, rel


def at(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def test_extend_shorten_and_links_follow(client, anon, worker):
    c = new_conversation(client, "有效期")
    a = upload(client, c["id"], "a.png", samples.png())
    send(client, c["id"], "x", [a["id"]])
    t = make_token(client, "要续期的", [c["id"]], expires_in_days=7)
    before = snapshot(t)
    r = client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 90})
    assert r.status_code == 200
    assert abs(at(r.json()["expires_at"]) - (datetime.now(timezone.utc) + timedelta(days=90))) < timedelta(minutes=5)
    after = snapshot(t)
    assert {k: v for k, v in after.items() if k != "expires_at"} == {k: v for k, v in before.items() if k != "expires_at"}
    link = anon.post(f"/api/attachments/{a['id']}/download-url", headers=bearer(t)).json()["url"]
    assert client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 1}).status_code == 200
    fake = clock_mod.FakeClock(clock_mod.now())
    clock_mod.set_clock(fake)
    fake.advance(days=2)
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(t)).status_code == 401
    assert anon.get(rel(link)).status_code == 401  # a link never outlives its token
    # Expired: not revived.
    assert client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 30}).status_code == 400


def test_limits_revoked_legacy_and_admin_only(client, anon):
    c = new_conversation(client, "x")
    t = make_token(client, "t", [c["id"]])
    for bad in (0, 366):
        assert client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": bad}).status_code == 422
    legacy = make_token(client, "旧版不过期")
    r = client.put(f"/api/tokens/{legacy['id']}/expiry", json={"expires_in_days": 30})
    assert r.status_code == 200 and r.json()["expires_at"]  # a legacy token may be given an expiry
    assert anon.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 30}).status_code in (401, 403)
    assert anon.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 365}, headers=bearer(t)).status_code in (401, 403)
    client.delete(f"/api/tokens/{t['id']}")
    assert client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 30}).status_code == 400


def test_extending_does_not_revive_an_expired_link_and_scope_is_kept(client, anon, worker):
    c = new_conversation(client, "链接自己的有效期")
    a = upload(client, c["id"], "b.png", samples.png())
    send(client, c["id"], "y", [a["id"]])
    t = make_token(client, "延长的", [c["id"]], expires_in_days=7)
    link = anon.post(f"/api/attachments/{a['id']}/download-url", headers=bearer(t)).json()["url"]
    assert anon.get(rel(link)).status_code == 200
    fake = clock_mod.FakeClock(clock_mod.now())
    clock_mod.set_clock(fake)
    fake.advance(hours=25)  # past the link's own expiry (download links last minutes, at most 24 h)
    assert anon.get(rel(link)).status_code == 401
    r = client.put(f"/api/tokens/{t['id']}/expiry", json={"expires_in_days": 365})
    assert r.status_code == 200
    assert anon.get(rel(link)).status_code == 401  # extending the token does not revive the link
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(t)).status_code == 200
    assert [x["id"] for x in r.json()["conversations"]] == [c["id"]] and r.json()["permissions"] == t["permissions"]
    fresh = anon.post(f"/api/attachments/{a['id']}/download-url", headers=bearer(t)).json()["url"]
    assert anon.get(rel(fresh)).status_code == 200  # a new link works as usual
