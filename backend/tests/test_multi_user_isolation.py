"""Phase 4 comprehensive multi-user isolation, RBAC, quota, SSE, fair-queue, and DB-role tests."""

from __future__ import annotations

import asyncio
import json
import os
from datetime import timedelta

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app import clock as clock_mod
from app import dbroles, jobs
from app.api.routes_core import _sse_session_live
from app.db import control_session, tenant_session
from app.events import EventHub
from app.models import User

from .conftest import ADMIN_PASSWORD, login, make_token, new_conversation, provision_user, send, upload
from .test_security import mcp_post


def _mcp_call(c: TestClient, token: str, tool: str, arguments: dict) -> dict:
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}}
    r0 = mcp_post(c, init, token)
    assert r0.status_code == 200, r0.text
    sid = r0.headers.get("mcp-session-id")
    headers = {"Mcp-Session-Id": sid} if sid else {}
    call = {"jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": {"name": tool, "arguments": arguments}}
    r = mcp_post(c, call, token, **headers)
    assert r.status_code == 200, r.text
    body = r.text
    if "data:" in body:
        for line in body.splitlines():
            if line.startswith("data:"):
                return json.loads(line[5:].strip())
    return r.json()


# ------------------------------------------------------------ invite-only signup


def test_invite_only_signup_lifecycle(app, client, anon):
    # Open registration without a valid invite is rejected.
    assert anon.get("/api/auth/signup-invites/cvr_not_a_real_invite_secret_0000").status_code == 404
    assert anon.post(
        "/api/auth/register",
        json={"invite": "cvr_not_a_real_invite_secret_0000", "username": "eve", "password": "eve-password-123"},
    ).status_code == 404

    # Admin creates a single-use signup invitation with a quota.
    inv_r = client.post(
        "/api/admin/signup-invites",
        json={"hours": 24, "max_uses": 1, "note": "Bob onboarding", "default_quota_bytes": 1024 * 1024},
    )
    assert inv_r.status_code == 201, inv_r.text
    inv = inv_r.json()
    assert inv["secret"].startswith("cvr_")
    assert f"#/join/{inv['secret']}" in inv["url"]

    # Public preview works and reports open state.
    prev = anon.get(f"/api/auth/signup-invites/{inv['secret']}")
    assert prev.status_code == 200
    assert prev.json()["state"] == "open"
    assert prev.json()["uses_left"] == 1
    assert prev.json()["note"] == "Bob onboarding"

    # Bob registers using the invite and is signed in immediately.
    with TestClient(app) as bob:
        reg = bob.post(
            "/api/auth/register",
            json={"invite": inv["secret"], "username": "bob", "password": "bob-password-123"},
        )
        assert reg.status_code == 201, reg.text
        data = reg.json()
        assert data["status"] == "active" and data["username"] == "bob" and data["role"] == "user"
        bob.headers["X-CSRF-Token"] = bob.cookies.get("cv_csrf")
        me = bob.get("/api/auth/me").json()
        assert me["username"] == "bob" and me["role"] == "user" and me["storage_quota_bytes"] == 1024 * 1024
        # Bob is not an admin.
        assert bob.get("/api/admin/users").status_code == 403
        assert bob.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 1}).status_code == 403

    # Reusing the exhausted single-use invite fails with 410 Gone.
    again = anon.post(
        "/api/auth/register",
        json={"invite": inv["secret"], "username": "charlie", "password": "charlie-password-123"},
    )
    assert again.status_code == 410

    # Revoked invite fails with 410 Gone.
    inv2 = client.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 2}).json()
    assert client.delete(f"/api/admin/signup-invites/{inv2['id']}").status_code == 200
    assert anon.post(
        "/api/auth/register",
        json={"invite": inv2["secret"], "username": "dave", "password": "dave-password-123"},
    ).status_code == 410

    # Expired invite fails with 410 Gone.
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    inv3 = client.post("/api/admin/signup-invites", json={"hours": 1, "max_uses": 1}).json()
    fake.advance(hours=2)
    assert anon.post(
        "/api/auth/register",
        json={"invite": inv3["secret"], "username": "frank", "password": "frank-password-123"},
    ).status_code == 410


# ------------------------------------------------------------ full isolation matrix


def test_full_cross_user_isolation_matrix(app, client, anon, settings):
    # Admin (u_1) populates every resource category.
    secret_phrase = "topsecret_alpha_omega_9941"
    conv = new_conversation(client, f"Admin Secret {secret_phrase}")
    att = upload(client, conv["id"], "confidential.txt", f"Body {secret_phrase}".encode(), "text/plain")
    send(client, conv["id"], f"Message {secret_phrase}", [att["id"]])

    up_sess = client.post(
        f"/api/conversations/{conv['id']}/upload-sessions",
        json={"filename": "pending.bin", "size_bytes": 16},
    ).json()
    exp = client.post(f"/api/conversations/{conv['id']}/exports", json={}).json()
    share = client.post(
        f"/api/conversations/{conv['id']}/share-links",
        json={"hours": 24, "include_files": True},
    ).json()
    wi_r = client.post(
        f"/api/conversations/{conv['id']}/work-items",
        json={"title": f"Task {secret_phrase}", "instructions": "Do work"},
    )
    assert wi_r.status_code == 201, wi_r.text
    wi = wi_r.json()
    client.post(
        f"/api/conversations/{conv['id']}/schedules",
        json={"title": "Admin Schedule", "instructions": "Run daily", "kind": "interval", "interval_minutes": 60},
    )
    admin_tok_r = client.post(
        "/api/tokens",
        json={"name": "admin-agent", "scope": "all_but_private", "conversation_ids": [], "permissions": ["read", "export"]},
    )
    assert admin_tok_r.status_code == 201, admin_tok_r.text
    admin_tok = admin_tok_r.json()
    _mcp_call(anon, admin_tok["token"], "list_conversations", {})

    # Bob (u_2) joins via invite and creates his own broad all_but_private MCP token.
    inv = client.post("/api/admin/signup-invites", json={"hours": 24, "max_uses": 1}).json()
    with TestClient(app) as bob:
        assert bob.post(
            "/api/auth/register",
            json={"invite": inv["secret"], "username": "bob", "password": "bob-password-123"},
        ).status_code == 201
        bob.headers["X-CSRF-Token"] = bob.cookies.get("cv_csrf")
        bob_tok_r = bob.post(
            "/api/tokens",
            json={"name": "bob-agent", "scope": "all_but_private", "conversation_ids": [], "permissions": ["read", "export"]},
        )
        assert bob_tok_r.status_code == 201, bob_tok_r.text
        bob_tok = bob_tok_r.json()
        bob_bearer = {"Authorization": f"Bearer {bob_tok['token']}"}

        # Bob web session: zero visibility into admin's workspace.
        assert bob.get("/api/conversations").json()["items"] == []
        assert bob.get(f"/api/conversations/{conv['id']}").status_code == 404
        assert bob.patch(f"/api/conversations/{conv['id']}", json={"title": "hijack"}).status_code == 404
        assert bob.delete(f"/api/conversations/{conv['id']}").status_code == 404
        assert bob.get(f"/api/conversations/{conv['id']}/messages").status_code == 404
        assert bob.get(f"/api/attachments/{att['id']}/content").status_code == 404
        assert bob.post(f"/api/attachments/{att['id']}/download-url", json={}).status_code == 404
        assert bob.get(f"/api/upload-sessions/{up_sess['upload_id']}").status_code == 404
        assert bob.get(f"/api/exports/{exp['export_id']}").status_code == 404
        assert bob.get(f"/api/search?q={secret_phrase}").json()["items"] == []
        assert bob.get("/api/work-items").json()["items"] == []
        wi_id = wi.get("work_item_id") or wi["work_item"]["work_item_id"]
        assert bob.get(f"/api/work-items/{wi_id}").status_code == 404
        assert bob.get(f"/api/conversations/{conv['id']}/schedules").status_code == 404
        assert bob.get("/api/ops/traces").json()["items"] == []
        assert [t["id"] for t in bob.get("/api/tokens").json()["items"]] == [bob_tok["id"]]

        # Bob cannot access any global admin endpoints.
        for path in ("/api/admin/users", "/api/admin/signup-invites", "/api/ops/status", "/api/staging", "/api/im/connections"):
            assert bob.get(path).status_code == 403, path

        # Bob's all_but_private MCP token: equally isolated from admin's u_1.
        assert anon.get("/api/conversations", headers=bob_bearer).json()["items"] == []
        assert anon.get(f"/api/conversations/{conv['id']}", headers=bob_bearer).status_code == 404
        assert anon.get(f"/api/attachments/{att['id']}/content", headers=bob_bearer).status_code == 404
        assert anon.get(f"/api/exports/{exp['export_id']}", headers=bob_bearer).status_code == 404
        assert anon.get(f"/api/search?q={secret_phrase}", headers=bob_bearer).json()["items"] == []

        # Bob creates his own conversation; Admin does NOT see it either (bidirectional isolation).
        bob_conv = new_conversation(bob, "Bob Private Notes")
        send(bob, bob_conv["id"], "Only for Bob")
        assert all(c["id"] != bob_conv["id"] for c in client.get("/api/conversations").json()["items"])
        assert client.get(f"/api/conversations/{bob_conv['id']}").status_code == 404

    # Public share link from admin (routed via embedded tenant_key) works cleanly for anonymous reader.
    share_secret = share["url"].split("/s/")[1]
    sh = anon.get(f"/s/{share_secret}")
    assert sh.status_code == 200 and secret_phrase in sh.text


# ------------------------------------------------------------ cross-tenant agent collaboration


def test_cross_tenant_agent_collaboration_via_invitation(app, client, anon, settings):
    conv = new_conversation(client, "Shared Project")
    other_admin_conv = new_conversation(client, "Admin Other Secret")
    send(client, conv["id"], "Welcome partner agent")

    inv_r = client.post(
        f"/api/conversations/{conv['id']}/invitations",
        json={"join_hours": 24, "max_uses": 2, "access_days": 30, "allow_files": False},
    )
    assert inv_r.status_code == 201, inv_r.text
    inv_secret = inv_r.json()["url"].split("/i/")[1]
    assert inv_secret.startswith("cvi_")

    provision_user(settings.database_url, "bob", "bob-password-123", role="user")
    with TestClient(app) as bob:
        login(bob, "bob-password-123", username="bob")
        bob_conv = new_conversation(bob, "Bob Own Conv")
        bob_tok = bob.post(
            "/api/tokens",
            json={"name": "bob-mcp", "conversation_ids": [bob_conv["id"]], "permissions": ["read", "append_messages"]},
        ).json()

        # Cross-tenant MCP token trying to attach itself (as_new_participant=False) is refused cleanly.
        res_reuse = _mcp_call(
            anon,
            bob_tok["token"],
            "accept_invitation",
            {"invitation": inv_secret, "name": "Bob Agent", "as_new_participant": False, "idempotency_key": "idem-reuse-001"},
        )
        assert res_reuse["result"].get("isError") is True

        # Calling with as_new_participant=True mints a routed participant token inside admin's tenant (u_1).
        res_new = _mcp_call(
            anon,
            bob_tok["token"],
            "accept_invitation",
            {"invitation": inv_secret, "name": "Bob Partner", "as_new_participant": True, "idempotency_key": "idem-new-002"},
        )
        assert not res_new["result"].get("isError"), res_new
        payload = json.loads(res_new["result"]["content"][0]["text"])
        partner_tok = payload["token"]
        assert partner_tok.startswith("cvt_")
        partner_h = {"Authorization": f"Bearer {partner_tok}"}

        # Partner token sees ONLY the invited conversation in u_1 — not admin's other conv, not Bob's conv.
        listed = anon.get("/api/conversations", headers=partner_h).json()["items"]
        assert [c["id"] for c in listed] == [conv["id"]]
        assert anon.get(f"/api/conversations/{other_admin_conv['id']}", headers=partner_h).status_code == 404
        assert anon.get(f"/api/conversations/{bob_conv['id']}", headers=partner_h).status_code == 404


# ------------------------------------------------------------ disable user lockout


def test_disable_user_revokes_all_surfaces_immediately(app, client, anon, settings):
    bob_info = provision_user(settings.database_url, "bob", "bob-password-123", role="user")
    bob_id = bob_info["id"]

    # Admin cannot disable or demote self.
    assert client.put("/api/admin/users/1", json={"disabled": True}).status_code == 400
    assert client.put("/api/admin/users/1", json={"role": "user"}).status_code == 400

    with TestClient(app) as bob:
        login(bob, "bob-password-123", username="bob")
        conv = new_conversation(bob, "Bob Work")
        att = upload(bob, conv["id"], "f.txt", b"hello bob", "text/plain")
        send(bob, conv["id"], "hi", [att["id"]])
        tok = bob.post(
            "/api/tokens",
            json={"name": "bob-agent", "conversation_ids": [conv["id"]], "permissions": ["read", "export"]},
        ).json()["token"]
        dl = anon.post(
            f"/api/attachments/{att['id']}/download-url",
            headers={"Authorization": f"Bearer {tok}"},
            json={"ttl_seconds": 300},
        ).json()
        dl_path = "/dl/" + dl["url"].split("/dl/")[1]
        assert anon.get(dl_path).status_code == 200
        assert _sse_session_live(bob_id, None) is True

        # Admin disables Bob.
        r = client.put(f"/api/admin/users/{bob_id}", json={"disabled": True})
        assert r.status_code == 200 and r.json()["disabled"] is True

        # Every surface immediately rejects Bob.
        assert bob.get("/api/conversations").status_code == 401
        assert bob.get("/api/auth/me").status_code == 401
        assert anon.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"}).status_code == 403
        assert anon.get("/api/conversations", headers={"Authorization": f"Bearer {tok}"}).status_code == 401
        assert mcp_post(
            anon,
            {"jsonrpc": "2.0", "id": 1, "method": "initialize",
             "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}},
            tok,
        ).status_code == 401
        assert anon.get(dl_path).status_code == 401
        assert _sse_session_live(bob_id, None) is False

    # Re-enabling restores login and Bob's data is intact.
    assert client.put(f"/api/admin/users/{bob_id}", json={"disabled": False}).status_code == 200
    with TestClient(app) as bob2:
        login(bob2, "bob-password-123", username="bob")
        convs = bob2.get("/api/conversations").json()["items"]
        assert len(convs) == 1 and convs[0]["title"] == "Bob Work"


# ------------------------------------------------------------ per-user quota & usage


def test_per_user_quota_and_account_usage(app, client):
    created = client.post(
        "/api/admin/users",
        json={"username": "quota_bob", "password": "bob-password-123", "role": "user", "storage_quota_bytes": 500},
    )
    assert created.status_code == 201, created.text

    with TestClient(app) as bob:
        login(bob, "bob-password-123", username="quota_bob")
        conv = new_conversation(bob, "Quota Test")
        a1 = upload(bob, conv["id"], "a.bin", b"x" * 300)
        send(bob, conv["id"], "", [a1["id"]])
        # Next 300 bytes exceeds Bob's 500-byte quota.
        r = bob.post(
            f"/api/conversations/{conv['id']}/uploads?filename=b.bin",
            content=b"y" * 300,
            headers={"Content-Type": "application/octet-stream"},
        )
        assert r.status_code == 507, r.text

        usage = bob.get("/api/account/usage").json()
        assert usage["username"] == "quota_bob"
        assert usage["quota_bytes"] == 500
        assert usage["conversation_count"] == 1
        assert usage["storage"]["attachment_bytes"] == 300

    # Admin (global quota = 0 unlimited) is unaffected.
    admin_conv = new_conversation(client, "Admin Big")
    upload(client, admin_conv["id"], "big.bin", b"z" * 2000)


# ------------------------------------------------------------ per-user SSE isolation


def test_per_user_sse_event_isolation():
    async def run():
        loop = asyncio.get_running_loop()
        hub = EventHub(None)
        q1 = hub.subscribe(1, loop)
        q2 = hub.subscribe(2, loop)
        hub.broadcast(json.dumps({"_uid": 1, "kind": "message", "conversation_id": "conv_secret_1"}))
        hub.broadcast(json.dumps({"kind": "message", "conversation_id": "unscoped_dropped"}))
        await asyncio.sleep(0.02)
        assert q1.qsize() == 1
        assert q2.qsize() == 0
        got = json.loads(await q1.get())
        assert got == {"kind": "message", "conversation_id": "conv_secret_1"}
        assert "_uid" not in got
        hub.unsubscribe(1, q1)
        hub.unsubscribe(2, q2)

    asyncio.run(run())


def test_seen_event_only_reaches_same_member_in_same_space():
    from app.events import publish_event
    from unittest.mock import Mock

    async def run():
        hub = EventHub(None)
        loop = asyncio.get_running_loop()
        personal = hub.subscribe(1, loop)
        other_space = hub.subscribe(1, loop, space_id=20)
        reader = hub.subscribe(1, loop, space_id=10)
        peer = hub.subscribe(2, loop, space_id=10)
        db = Mock(info={})
        publish_event(db, "work", "c", space_id=10, user_id=1, action="seen")
        hub.broadcast(db.execute.call_args.args[1]["pl"])
        assert json.loads(await asyncio.wait_for(reader.get(), 1)) == {
            "kind": "work", "action": "seen", "conversation_id": "c",
        }
        assert all(q.empty() for q in (personal, other_space, peer))
        hub.broadcast(json.dumps({"_sid": 10, "kind": "message"}))
        assert await asyncio.wait_for(reader.get(), 1) == await asyncio.wait_for(peer.get(), 1)

    asyncio.run(run())


# ------------------------------------------------------------ fair job queue


def test_fair_job_queue_prevents_starvation(settings):
    bob = provision_user(settings.database_url, "fair_bob", "bob-password-123", role="user")
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)

    with control_session() as db:
        for i in range(4):
            jobs.enqueue(db, "index_attachment", {"n": f"u1-{i}"}, user_id=1)
        fake.advance(seconds=1)
        for i in range(2):
            jobs.enqueue(db, "index_attachment", {"n": f"u2-{i}"}, user_id=bob["id"])

    claimed_users: list[int] = []
    for _ in range(6):
        fake.advance(seconds=2)
        with control_session() as db:
            j = jobs.claim(db, "w1", lease_seconds=60, kinds=["index_attachment"])
            assert j is not None
            claimed_users.append(j.user_id)
            jobs.complete(db, j.id)

    # First 4 claims must alternate cleanly between user 1 and bob rather than draining all 4 of user 1 first.
    assert claimed_users[:4] == [1, bob["id"], 1, bob["id"]]
    assert claimed_users[4:] == [1, 1]


# ------------------------------------------------------------ DB roles isolation across tenants


def test_db_roles_multi_tenant_isolation(settings, monkeypatch):
    bob = provision_user(settings.database_url, "role_bob", "bob-password-123", role="user")
    base_url = settings.database_url
    app_pw = "app_test_password_24_chars_min_01"
    idx_pw = "idx_test_password_24_chars_min_02"
    monkeypatch.setenv("DATABASE_URL", base_url)
    monkeypatch.setenv("APP_DB_USER", "convault_app_test")
    monkeypatch.setenv("APP_DB_PASSWORD", app_pw)
    monkeypatch.setenv("INDEXER_DB_USER", "convault_idx_test")
    monkeypatch.setenv("INDEXER_DB_PASSWORD", idx_pw)
    assert dbroles.main() == 0

    # Provision a third user AFTER dbroles.main() to verify provisioner grants roles automatically.
    carol = provision_user(base_url, "role_carol", "carol-password-123", role="user")

    scheme, rest = base_url.split("://", 1)
    _, host_db = rest.split("@", 1)
    app_url = f"{scheme}://convault_app_test:{app_pw}@{host_db}"
    idx_url = f"{scheme}://convault_idx_test:{idx_pw}@{host_db}"

    # convault_app: can read/write core, u_1, u_2, and newly provisioned u_3; CANNOT run DDL.
    app_eng = create_engine(app_url)
    try:
        with app_eng.connect() as c:
            assert c.scalar(text("SELECT count(*) FROM core.users")) >= 3
            assert c.scalar(text("SELECT count(*) FROM u_1.conversations")) == 0
            assert c.scalar(text(f'SELECT count(*) FROM "{bob["schema"]}".conversations')) == 0
            assert c.scalar(text(f'SELECT count(*) FROM "{carol["schema"]}".conversations')) == 0
            with pytest.raises(Exception):
                c.execute(text("CREATE SCHEMA evil_schema"))
            c.rollback()
            with pytest.raises(Exception):
                c.execute(text("CREATE TABLE u_1.evil_tbl (id int)"))
            c.rollback()
    finally:
        app_eng.dispose()

    # convault_indexer: minimal column/table grants across core & tenants (including newly provisioned u_3).
    idx_eng = create_engine(idx_url)
    try:
        with idx_eng.connect() as c:
            rows = list(c.execute(text("SELECT id, tenant_schema, status FROM core.users")))
            assert len(rows) >= 3
            assert c.scalar(text(f'SELECT count(*) FROM "{carol["schema"]}".attachments')) == 0
            with pytest.raises(Exception):
                c.execute(text("SELECT password_hash FROM core.users"))
            c.rollback()
            with pytest.raises(Exception):
                c.execute(text("SELECT * FROM u_1.api_tokens"))
            c.rollback()
            with pytest.raises(Exception):
                c.execute(text("INSERT INTO core.jobs (user_id, kind, status, payload, attempts, max_attempts, run_at, created_at) "
                               "VALUES (1, 'x', 'queued', '{}'::jsonb, 0, 1, now(), now())"))
            c.rollback()
    finally:
        idx_eng.dispose()


# ------------------------------------------------------------ post-deploy audit regressions


def test_cross_tenant_upload_and_derived_sweeps_are_isolated(app, client, settings, worker):
    import os
    from app.services import attachments as att_svc, deletion as del_svc, uploads as up_svc
    from . import samples

    provision_user(settings.database_url, "sweep_bob", "bob-password-123", role="user")
    with TestClient(app) as bob:
        login(bob, "bob-password-123", username="sweep_bob")
        bconv = new_conversation(bob, "Bob Uploads")
        # Bob starts a resumable upload and uploads chunk 0, then pauses >10 minutes.
        up = bob.post(
            f"/api/conversations/{bconv['id']}/upload-sessions",
            json={"filename": "paused.bin", "size_bytes": 10},
        ).json()
        assert bob.put(
            f"/api/upload-sessions/{up['upload_id']}/chunks/0",
            content=b"hello",
            headers={"Content-Type": "application/octet-stream"},
        ).status_code == 200
        with tenant_session(2, "u_2"):
            bob_part = up_svc.part_path(settings, up["upload_id"])
            assert bob_part.exists()
            os.utime(bob_part, (0, 0))  # make older than 600s grace period

        # Bob also uploads a PNG and generates a cached thumbnail.
        png = upload(bob, bconv["id"], "pic.png", samples.png(), "image/png")
        send(bob, bconv["id"], "img", [png["id"]])
        assert bob.get(f"/api/attachments/{png['id']}/thumbnail").status_code == 200
        with tenant_session(2, "u_2"):
            bob_thumb = att_svc.thumbnail_path(settings, png["id"])
            assert bob_thumb.exists()

        # Admin (u_1) runs both uploads.sweep() and deletion.purge_deleted() (which calls sweep_orphan_thumbnails).
        with tenant_session(1, "u_1"):
            up_svc.sweep(settings, worker.store)
            del_svc.purge_deleted(settings, worker.store)

        # Bob's paused upload .part AND cached thumbnail MUST remain intact!
        assert bob_part.exists(), "u_1 sweep deleted u_2 active resumable upload!"
        assert bob_thumb.exists(), "u_1 purge_deleted wiped u_2 cached thumbnail!"

        # Bob can still resume chunk 1 and finalize cleanly.
        assert bob.put(
            f"/api/upload-sessions/{up['upload_id']}/chunks/5",
            content=b"world",
            headers={"Content-Type": "application/octet-stream"},
        ).status_code == 200
        done = bob.post(f"/api/upload-sessions/{up['upload_id']}/complete", json={})
        assert done.status_code == 200, done.text


def test_cookie_parsing_unknown_key_and_capability_precedence(app, client, anon, settings):
    conv = new_conversation(client, "Admin Share Conv")
    send(client, conv["id"], "hello shared world")
    share_url = client.post(f"/api/conversations/{conv['id']}/share-links", json={"hours": 24}).json()["url"]
    share_secret = share_url.split("/s/")[1]

    provision_user(settings.database_url, "cookie_bob", "bob-password-123", role="user")
    with TestClient(app) as bob:
        login(bob, "bob-password-123", username="cookie_bob")
        bob_conv = new_conversation(bob, "Bob Only")
        bob_cookie = bob.cookies.get("cv_session")
        bob_tok = bob.post(
            "/api/tokens",
            json={"name": "bob-tok", "conversation_ids": [bob_conv["id"]], "permissions": ["read"]},
        ).json()["token"]

        # Empty __Host-cv_session + valid cv_session, and RFC-2109-invalid sibling cookie, must still bind to Bob's u_2 (no 500, no u_1 leak).
        for raw_cookie in (
            f"__Host-cv_session=; cv_session={bob_cookie}",
            f"bad[=1; cv_session={bob_cookie}",
        ):
            r = anon.get("/api/conversations", headers={"Cookie": raw_cookie})
            assert r.status_code == 200, r.text
            assert [c["id"] for c in r.json()["items"]] == [bob_conv["id"]]

        # Forged unknown 8-char tenant_key must fail closed (401), never fall back to admin u_1.
        assert anon.get("/api/conversations", headers={"Authorization": "Bearer cvt_00000000_aaaaaaaaaaaaaaaaaaaaaaaaaa"}).status_code == 401

        # Capability URL /s/{admin_share} takes precedence over Bob's incidental Authorization: Bearer header.
        r_share = anon.get(f"/s/{share_secret}", headers={"Authorization": f"Bearer {bob_tok}"})
        assert r_share.status_code == 200 and "hello shared world" in r_share.text


def test_mcp_accept_invitation_disabled_user_returns_clean_error(app, client, anon, settings):
    bob = provision_user(settings.database_url, "inv_bob", "bob-password-123", role="user")
    assert client.put(f"/api/admin/users/{bob['id']}", json={"disabled": True}).status_code == 200
    admin_tok = make_token(client)["token"]
    fake_disabled_inv = f"cvi_{bob['tenant_key']}_aaaaaaaaaaaaaaaaaaaaaaaaaa"
    res = _mcp_call(
        anon,
        admin_tok,
        "accept_invitation",
        {"invitation": fake_disabled_inv, "name": "probe", "idempotency_key": "idem-probe-01"},
    )
    assert res["result"].get("isError") is True
    txt = res["result"]["content"][0]["text"]
    assert "NameError" not in txt and "not found" in txt.lower()


def test_disabled_user_blocked_from_im_ingest_and_worker_jobs(app, client, settings):
    from app.messaging.base import InboundEvent as NormEvent
    from app.models import ImConnection

    bob = provision_user(settings.database_url, "im_bob", "bob-password-123", role="user")
    with control_session() as db:
        conn = ImConnection(
            provider="mock",
            external_account_id="bob-acc",
            display_name="Bob IM",
            target_user_id=bob["id"],
            config={"secret_env": {}},
        )
        db.add(conn)
        db.flush()
        conn_id = conn.id

    assert client.put(f"/api/admin/users/{bob['id']}", json={"disabled": True}).status_code == 200

    # Ingesting for disabled Bob's connection must be ignored and NEVER misrouted into admin u_1.
    ev = NormEvent(
        provider="mock",
        connection_id=conn_id,
        event_type="message.created",
        external_chat_id="chat-1",
        external_message_id="m-1",
        text="should not land in admin",
    )
    res = app.state.ingestion.ingest(ev)
    assert res["status"] == "ignored", res
    assert client.get("/api/conversations").json()["items"] == []

    # Active work job queued for disabled Bob must NOT be claimed by worker.
    with control_session() as db:
        jobs.enqueue(db, "build_export", {"export_id": "exp_dummy"}, user_id=bob["id"])
    with control_session() as db:
        assert jobs.claim(db, "w1", lease_seconds=60, kinds=["build_export"]) is None


def test_admin_password_reset_revokes_browser_download_grants(app, client, anon, settings):
    bob = provision_user(settings.database_url, "pw_bob", "bob-password-123", role="user")
    with TestClient(app) as bob_c:
        login(bob_c, "bob-password-123", username="pw_bob")
        conv = new_conversation(bob_c, "Bob Docs")
        att = upload(bob_c, conv["id"], "doc.txt", b"secret bytes", "text/plain")
        send(bob_c, conv["id"], "here", [att["id"]])
        dl = bob_c.post(f"/api/attachments/{att['id']}/download-url", json={"ttl_seconds": 3600}).json()
        dl_path = "/dl/" + dl["url"].split("/dl/")[1]
        assert anon.get(dl_path).status_code == 200

        # Admin resets Bob's password -> both session AND browser-issued /dl/ grant must stop working.
        r = client.put(f"/api/admin/users/{bob['id']}", json={"new_password": "new-bob-password-456"})
        assert r.status_code == 200, r.text
        assert bob_c.get("/api/conversations").status_code == 401
        assert anon.get(dl_path).status_code == 401


def test_poison_pill_job_and_expired_export_conversation_purge(client, settings, worker):
    from app.models import Conversation, Job
    from app.services import deletion as del_svc, exports as exp_svc

    # 1. Poison-pill job (worker crashes twice without calling fail()) is reaped to 'failed', never loops forever.
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    with control_session() as db:
        j = jobs.enqueue(db, "build_export", {"export_id": "exp_oom"}, max_attempts=2, user_id=1)
        jid = j.id
    with control_session() as db:
        assert jobs.claim(db, "w1", lease_seconds=30, kinds=["build_export"]).id == jid
    fake.advance(seconds=31)
    with control_session() as db:
        assert jobs.claim(db, "w1", lease_seconds=30, kinds=["build_export"]).id == jid
    fake.advance(seconds=31)
    with control_session() as db:
        assert jobs.claim(db, "w1", lease_seconds=30, kinds=["build_export"]) is None
        assert db.get(Job, jid).status == "failed"

    # 2. Expired export clears archive_key so later deleting the conversation allows physical purge.
    conv = new_conversation(client, "Expire Then Delete")
    send(client, conv["id"], "msg")
    e = client.post(f"/api/conversations/{conv['id']}/exports", json={}).json()
    worker.drain()
    assert client.get(f"/api/exports/{e['export_id']}").json()["status"] == "ready"
    fake.advance(hours=settings.export_ttl_hours + 1)
    with tenant_session(1, "u_1") as db:
        assert exp_svc.expire_exports(db, settings) >= 1
    assert client.delete(f"/api/conversations/{conv['id']}").status_code == 200
    with tenant_session(1, "u_1"):
        stats = del_svc.purge_deleted(settings, worker.store)
        assert stats["conversations_removed"] == 1
    with tenant_session(1, "u_1") as db:
        assert db.get(Conversation, conv["id"]) is None
