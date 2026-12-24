"""End-to-end tests for Shared Project Spaces (up to 8 members, schema-per-space `s_<id>`)."""

from __future__ import annotations

from fastapi.testclient import TestClient

from app.config import Settings
from app.worker import Worker
from tests.conftest import login, provision_user


def _login_user(app, username: str, password: str = "member-pass-1234") -> TestClient:
    c = TestClient(app)
    return login(c, password=password, username=username)


def _space_headers(c: TestClient, space_id: int) -> dict[str, str]:
    return {"X-Convault-Space": str(space_id), "X-CSRF-Token": c.headers["X-CSRF-Token"]}


def test_space_quota_is_instance_managed_without_granting_membership(app, client, settings):
    provision_user(settings.database_url, "quotaowner", "member-pass-1234")
    owner = _login_user(app, "quotaowner")
    assert client.put("/api/admin/self-host-settings", json={"default_space_quota_bytes": 8192}).is_success
    assert owner.post("/api/spaces", json={"name": "Custom", "storage_quota_bytes": 0}).status_code == 403
    space = owner.post("/api/spaces", json={"name": "Standard"}).json()
    assert space["storage_quota_bytes"] == 8192
    path = f"/api/spaces/{space['id']}"
    for change in ({"storage_quota_bytes": 0}, {"storage_quota_bytes": 16384}, {"clear_quota": True}):
        assert owner.patch(path, json={"name": "Changed", **change}).status_code == 403
    assert owner.get(path).json()["name"] == "Standard"
    assert owner.patch(path, json={"name": "Edited"}).json()["storage_quota_bytes"] == 8192
    assert client.patch(path, json={"name": "Nonmember"}).status_code in (403, 404)
    managed = client.post("/api/spaces", json={"name": "Managed", "storage_quota_bytes": 4096}).json()
    assert managed["storage_quota_bytes"] == 4096
    assert client.patch(f"/api/spaces/{managed['id']}", json={"storage_quota_bytes": 2048}).json()["storage_quota_bytes"] == 2048


def test_space_lifecycle_isolation_and_8_member_cap(app, client: TestClient, settings: Settings):
    # Create 8 additional users (total 9 users including admin)
    users = [provision_user(settings.database_url, f"teammate{i}", "member-pass-1234") for i in range(1, 9)]

    # Admin creates a shared project space
    r = client.post("/api/spaces", json={"name": "Alpha Project", "description": "Core R&D"})
    assert r.status_code == 201, r.text
    space = r.json()
    sid = space["id"]
    assert space["status"] == "active"
    assert space["role"] == "owner"
    assert space["member_count"] == 1
    assert space["max_members"] == 8

    # Space is completely isolated from personal space
    r_personal = client.post("/api/conversations", json={"title": "Personal Secret"})
    assert r_personal.status_code == 201
    r_space_conv = client.post(
        "/api/conversations",
        json={"title": "Alpha Spec"},
        headers=_space_headers(client, sid),
    )
    assert r_space_conv.status_code == 201, r_space_conv.text
    space_conv_id = r_space_conv.json()["id"]

    # Listing personal conversations must NOT include Alpha Spec
    personal_titles = [c["title"] for c in client.get("/api/conversations").json()["items"]]
    assert "Personal Secret" in personal_titles
    assert "Alpha Spec" not in personal_titles

    # Listing space conversations must NOT include Personal Secret
    space_titles = [
        c["title"] for c in client.get("/api/conversations", headers=_space_headers(client, sid)).json()["items"]
    ]
    assert space_titles == ["Alpha Spec"]

    # Non-member cannot access space conversations (fail closed -> 401)
    with _login_user(app, "teammate1") as c1:
        denied = c1.get("/api/conversations", headers=_space_headers(c1, sid))
        assert denied.status_code == 401

    # Add 7 more members (reaching 8 total: owner + 7)
    for i in range(7):
        role = "admin" if i == 0 else "member"
        add_r = client.post(f"/api/spaces/{sid}/members", json={"username": f"teammate{i + 1}", "role": role})
        assert add_r.status_code == 201, add_r.text

    # 9th member MUST be rejected with 409 SpaceFull
    over_r = client.post(f"/api/spaces/{sid}/members", json={"username": "teammate8", "role": "member"})
    assert over_r.status_code == 409, over_r.text

    # Create an invite link; preview reports is_full=True and accept rejects 9th member with 409
    inv_r = client.post(f"/api/spaces/{sid}/invites", json={"role": "member", "max_uses": 2, "expires_in_hours": 24})
    assert inv_r.status_code == 201, inv_r.text
    secret = inv_r.json()["secret"]
    assert secret.startswith("cvp_")

    prev_r = client.get(f"/api/space-invites/{secret}")
    assert prev_r.status_code == 200
    assert prev_r.json()["is_full"] is True
    assert prev_r.json()["member_count"] == 8

    with _login_user(app, "teammate8") as c8:
        full_accept = c8.post(f"/api/space-invites/{secret}/accept")
        assert full_accept.status_code == 409

    # Remove teammate7 -> teammate8 can now join via invite link!
    rem_r = client.delete(f"/api/spaces/{sid}/members/{users[6]['id']}")
    assert rem_r.status_code == 200
    with _login_user(app, "teammate7") as c7:
        assert c7.post(f"/api/space-invites/{secret}/accept").status_code == 410
        # Immediately blocked from accessing the space
        assert c7.get("/api/conversations", headers=_space_headers(c7, sid)).status_code == 401

    with _login_user(app, "teammate8") as c8:
        ok_accept = c8.post(f"/api/space-invites/{secret}/accept")
        assert ok_accept.status_code == 200, ok_accept.text
        assert ok_accept.json()["already_member"] is False
        # Idempotent second accept does not error or consume another slot
        again = c8.post(f"/api/space-invites/{secret}/accept")
        assert again.status_code == 200
        assert again.json()["already_member"] is True
        # Can read space conversation immediately
        got = c8.get(f"/api/conversations/{space_conv_id}", headers=_space_headers(c8, sid))
        assert got.status_code == 200
        assert got.json()["title"] == "Alpha Spec"


def test_space_roles_author_attribution_and_routed_tokens(app, client: TestClient, settings: Settings):
    alice = provision_user(settings.database_url, "alice", "member-pass-1234")
    bob = provision_user(settings.database_url, "bob", "member-pass-1234")

    sid = client.post("/api/spaces", json={"name": "Design Team"}).json()["id"]
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "alice", "role": "admin"}).status_code == 201
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "bob", "role": "member"}).status_code == 201

    conv_id = client.post("/api/conversations", json={"title": "Sprint 1"}, headers=_space_headers(client, sid)).json()["id"]

    # Owner posts message #1
    m1 = client.post(
        f"/api/conversations/{conv_id}/messages",
        json={"text": "Owner note"},
        headers=_space_headers(client, sid),
    ).json()
    assert m1["source"]["author_name"] == "admin"
    assert m1["source"]["author_user_id"] == 1

    with _login_user(app, "bob") as cbob, _login_user(app, "alice") as calice:
        # Bob (member) posts message #2
        m2_r = cbob.post(
            f"/api/conversations/{conv_id}/messages",
            json={"text": "Bob draft"},
            headers=_space_headers(cbob, sid),
        )
        assert m2_r.status_code == 201, m2_r.text
        m2 = m2_r.json()
        assert m2["source"]["author_user_id"] == bob["id"]
        assert m2["source"]["author_name"] == "bob"

        # Bob CAN edit his own message
        edit_own = cbob.patch(
            f"/api/messages/{m2['id']}",
            json={"text": "Bob updated", "base_revision": m2["text_revision"]},
            headers=_space_headers(cbob, sid),
        )
        assert edit_own.status_code == 200, edit_own.text

        # Bob CANNOT edit or delete Owner's message
        assert cbob.patch(
            f"/api/messages/{m1['id']}",
            json={"text": "hijack", "base_revision": m1["text_revision"]},
            headers=_space_headers(cbob, sid),
        ).status_code == 403
        assert cbob.delete(f"/api/messages/{m1['id']}", headers=_space_headers(cbob, sid)).status_code == 403

        # Bob CANNOT delete conversation or create space API token or edit Steward
        assert cbob.delete(f"/api/conversations/{conv_id}", headers=_space_headers(cbob, sid)).status_code == 403
        assert cbob.post(
            "/api/tokens",
            json={"name": "Unauthorized Bot", "conversation_ids": [conv_id], "permissions": ["read"]},
            headers=_space_headers(cbob, sid),
        ).status_code == 403
        assert cbob.put(
            "/api/steward",
            json={"paused": True},
            headers=_space_headers(cbob, sid),
        ).status_code == 403

        # The owner grants access. Alice can moderate messages.
        tok_r = client.post(
            "/api/tokens",
            json={"name": "Space Bot"},
            headers=_space_headers(client, sid),
        )
        assert tok_r.status_code == 201, tok_r.text
        raw_token = tok_r.json()["token"]
        assert raw_token.startswith("cvt_")

        # Routed Bearer token resolves directly into `s_<sid>` without X-Convault-Space header!
        with TestClient(app) as bot:
            bot_convs = bot.get("/api/conversations", headers={"Authorization": f"Bearer {raw_token}"})
            assert bot_convs.status_code == 200, bot_convs.text
            assert [c["id"] for c in bot_convs.json()["items"]] == [conv_id]

            # Shared agents cannot export; human members still can.
            assert bot.post(f"/api/conversations/{conv_id}/exports", json={},
                            headers={"Authorization": f"Bearer {raw_token}"}).status_code == 403
            exp_r = cbob.post(
                f"/api/conversations/{conv_id}/exports",
                json={},
                headers=_space_headers(cbob, sid),
            )
            assert exp_r.status_code == 202, exp_r.text
            exp_id = exp_r.json()["export_id"]
            worker = Worker(settings)
            assert worker.drain() >= 1
            exp_ready = cbob.get(f"/api/exports/{exp_id}", headers=_space_headers(cbob, sid))
            assert exp_ready.status_code == 200
            assert exp_ready.json()["status"] == "ready"
            assert bot.get(exp_ready.json()["download"]["url"]).status_code == 200
            h = _space_headers(cbob, sid)
            assert cbob.post(f"/api/conversations/{conv_id}/share-links", json={}, headers=h).status_code == 403
            url = cbob.get(f"/api/exports/{exp_id}", headers=h).json()["download"]["url"]
            assert bot.get(url).status_code == 200
            invitation_path = f"/api/conversations/{conv_id}/invitations"
            assert cbob.post(invitation_path, json={}, headers=h).status_code == 403
            invite = client.post(invitation_path, json={"space_wide":True}, headers=_space_headers(client,sid)).json()
            joined = bot.post("/api/invitations/accept", json={"invitation":invite["url"],
                              "name":"participant", "idempotency_key":"space-participant-1"})
            assert joined.status_code == 201
            auth = {"Authorization":"Bearer " + joined.json()["token"]}
            assert bot.get(f"/api/conversations/{conv_id}",headers=auth).status_code == 200
            task_path = f"/api/conversations/{conv_id}/work-items"
            for name in ("one", "two"):
                executor = client.post("/api/tokens", headers=_space_headers(client,sid),
                    json={"name":f"executor-{name}"}).json()
                task = cbob.post(task_path, headers=h, json={"title":"Test", "instructions":"Review",
                                                             "executor_token_id":executor["id"]})
                assert task.status_code == 201, task.text
            messages = cbob.get(f"/api/conversations/{conv_id}/messages",headers=h).json()["items"]
            assert any(m["work"] and m["source"]["author_user_id"]==bob["id"] for m in messages)
            path = f"/api/spaces/{sid}/members/{bob['id']}"
            assert client.patch(path, json={"role":"viewer"}).status_code == 200
            assert cbob.get("/api/conversations", headers=h).status_code == 200
            assert cbob.post("/api/conversations", json={"title":"blocked"}, headers=h).status_code == 403
            assert client.delete(path).status_code == 200
            assert bot.get(url).status_code == 401

        # Alice (admin) can delete Bob's message
        assert calice.delete(f"/api/messages/{m2['id']}", headers=_space_headers(calice, sid)).status_code == 200

    # Transfer ownership to Alice, then Alice deletes the space
    shared = client.post(f"/api/conversations/{conv_id}/share-links", json={}, headers=_space_headers(client,sid)).json()["url"]
    assert client.get(shared).status_code == 200
    tr_r = client.patch(f"/api/spaces/{sid}/members/{alice['id']}", json={"role": "owner"})
    assert client.get(shared).status_code == 410
    assert tr_r.status_code == 200, tr_r.text
    with _login_user(app, "alice") as calice:
        del_r = calice.delete(f"/api/spaces/{sid}")
        assert del_r.status_code == 200, del_r.text
        missing = calice.get(f"/api/spaces/{sid}")
        assert missing.status_code == 404 and missing.json()["code"] == "space_not_found"


def test_copy_selection(client):
    from .conftest import new_conversation, upload, send
    sid = client.post("/api/spaces", json={"name":"Project"}).json()["id"]
    members = client.get(f"/api/spaces/{sid}").json()["members"]
    cid = new_conversation(client,"Personal")["id"]
    a = upload(client,cid,"sample.txt",b"original")
    m = send(client,cid,"selected",[a["id"]])
    send(client,cid,"not shared")
    payload = dict(title="Copy",request_id="copy-selection-test",member_ids=[u["user_id"] for u in members],
                   messages=[dict(id=m["id"],revision=m["text_revision"],attachment_ids=[a["id"]])])
    path=f"/api/spaces/{sid}/copy"
    assert client.post(path,json=dict(payload,member_ids=[])).status_code == 409
    r=client.post(path,json=payload)
    assert r.status_code==201,r.text
    assert client.post(path,json=payload).json()==r.json()
    h=_space_headers(client,sid)
    rows=client.get("/api/conversations/"+r.json()["id"]+"/messages",headers=h).json()["items"]
    assert len(rows)==1 and rows[0]["text"]=="selected"
    copied=rows[0]["attachments"][0]["id"]
    assert copied!=a["id"]
    assert client.get(f"/api/attachments/{copied}/content",headers=h).content==b"original"
    assert client.get(f"/api/attachments/{copied}/content").status_code==404
    assert client.get("/api/attachments/"+a["id"]+"/content").content==b"original"


def test_project_transfer_archive_and_member_receipts(app, client, settings, monkeypatch):
    from app.db import space_session
    from app.models import WorkItem
    from app.services.recorder import web_url

    uid = provision_user(settings.database_url, "reader", "member-pass-1234")["id"]
    sid = client.post("/api/spaces", json={"name": "Review"}).json()["id"]
    project = f"/api/spaces/{sid}"
    h = _space_headers(client, sid)
    assert client.post(project + "/members", json={"username": "reader", "role": "viewer"}).status_code == 201
    cid = client.post("/api/conversations", headers=h, json={"title": "Review"}).json()["id"]
    conv = f"/api/conversations/{cid}"
    mid = client.post(conv + "/messages", headers=h, json={"text": "Result"}).json()["id"]
    with space_session(sid) as db:
        assert web_url(settings, cid).endswith(f"/#/w/{sid}/c/{cid}")
        item = WorkItem(conversation_id=cid, title="Review", created_by={"kind": "user"},
                        status="completed", latest_result_message_id=mid, result_seen_id=mid)
        db.add(item)
        db.flush()
        seen = f"/api/work-items/{item.id}/seen"

    def unread(c, result):
        r = c.post(seen, headers=_space_headers(c, sid), json={"result_message_id": result})
        assert r.status_code == 200, r.text
        return r.json()["phase"]["new_result"]

    from app.services import work
    events = []
    with monkeypatch.context() as patch:
        patch.setattr(work, "publish_event", lambda *args, **kwargs: events.append(kwargs))
        assert unread(client, "stale")
        assert not unread(client, mid)
        assert not unread(client, mid)
    assert len(events) == 1
    assert events[0]["action"] == "seen" and events[0]["space_id"] == sid
    assert events[0]["user_id"] == client.get("/api/auth/me").json()["user_id"]
    with _login_user(app, "reader") as reader:
        assert unread(reader, "stale")
        assert not unread(reader, mid)
    assert not unread(client, "stale")

    share = client.post(conv + "/share-links", headers=h, json={}).json()["url"]
    invite = client.post(conv + "/invitations", headers=h, json={"space_wide":True}).json()["url"]
    assert client.post(conv + "/exports", headers=h).status_code == 202
    assert client.patch(project, json={"archived": True}).status_code == 200
    from app import jobs
    from app.db import control_session
    with control_session() as db:
        assert jobs.claim(db, "test", 30, ["build_export"]).space_id == sid
    assert client.get(conv, headers=h).status_code == 200
    assert client.post(conv + "/messages", headers=h, json={"text": "test"}).status_code == 409
    assert client.post(conv + "/exports", headers=h, json={}).status_code == 409
    assert client.patch(project, headers=h, json={"archived": False}).status_code == 200
    transfer = project + f"/members/{uid}"
    assert client.put(f"/api/admin/users/{uid}", json={"disabled": True}).status_code == 200
    assert client.patch(transfer, json={"role": "owner"}).status_code == 400
    assert client.get(share).status_code == 200
    assert client.put(f"/api/admin/users/{uid}", json={"disabled": False}).status_code == 200
    assert client.patch(transfer, json={"role": "owner"}).status_code == 200
    with _login_user(app, "reader") as reader:
        assert reader.patch(project + "/members/1", json={"role": "owner"}).status_code == 200
    assert client.get(share).status_code == 410
    assert client.post("/api/invitations/accept", json={"invitation": invite, "name": "test",
                                                        "idempotency_key": "review-12345678"}).status_code == 410


def test_legacy_project_invitation_upgrade(client, settings):
    from alembic import command
    from app.migrations import _cfg, upgrade_tenant

    sid = client.post("/api/spaces", json={"name": "Upgrade"}).json()["id"]
    for schema, headers, expected in [(f"s_{sid}", _space_headers(client, sid), 410), ("u_1", {}, 201)]:
        cid = client.post("/api/conversations", headers=headers, json={"title": "Legacy"}).json()["id"]
        url = client.post(f"/api/conversations/{cid}/invitations", headers=headers, json={"space_wide": bool(headers)}).json()["url"]
        cfg = _cfg("alembic_tenant.ini", "alembic_tenant", settings.database_url, tenant_schema=schema)
        command.downgrade(cfg, "t0004_space_authors")
        upgrade_tenant(settings.database_url, schema)
        r = client.post("/api/invitations/accept", json={
            "invitation": url, "name": "test", "idempotency_key": "legacy-12345678"})
        assert r.status_code == expected


def test_direct_upgrade_keeps_legacy_token_scope_and_closes_project_invites(client, settings, anon):
    from alembic import command
    from sqlalchemy import create_engine, text
    from app.migrations import _cfg, upgrade_tenant

    sid = client.post("/api/spaces", json={"name": "Smooth upgrade"}).json()["id"]
    engine = create_engine(settings.database_url)
    try:
        for schema, headers in [(f"s_{sid}", _space_headers(client, sid)), ("u_1", {})]:
            cid = client.post("/api/conversations", headers=headers, json={"title": "Legacy"}).json()["id"]
            token = client.post("/api/tokens", headers=headers, json={"name": "Legacy", **({} if headers else {"conversation_ids": [cid]})})
            assert token.status_code == 201
            tid = token.json()["id"]
            url = client.post(f"/api/conversations/{cid}/invitations", headers=headers, json={"space_wide": bool(headers)}).json()["url"]
            with engine.begin() as db:
                db.execute(
                    text(f"UPDATE {schema}.api_tokens SET webhook_url='https://example.com/hook', "
                         "webhook_events='[\"work_assigned\",\"work_answered\"]'::jsonb WHERE id=:id"),
                    {"id": tid},
                )
            cfg = _cfg("alembic_tenant.ini", "alembic_tenant", settings.database_url, tenant_schema=schema)
            if headers:
                other = client.post("/api/conversations", headers=headers, json={"title": "Other"}).json()["id"]
                revoked = client.post("/api/tokens", headers=headers, json={"name": "Disabled"}).json()
                assert client.delete("/api/tokens/" + revoked["id"], headers=headers).status_code == 200
            command.downgrade(cfg, "t0005_project_access")
            if headers:
                with engine.begin() as db:
                    db.execute(text(f"UPDATE {schema}.api_tokens SET scopes=jsonb_build_array('read','export') "
                                    "WHERE id=:id"), {"id": tid})
                    db.execute(text(f"INSERT INTO {schema}.api_token_conversations(token_id,conversation_id,created_at) "
                                    "VALUES (:id,:cid,now())"), {"id": tid, "cid": cid})
            upgrade_tenant(settings.database_url, schema)
            with engine.connect() as db:
                row = db.execute(
                    text(f"SELECT revoked_at, webhook_events FROM {schema}.api_tokens WHERE id=:id"),
                    {"id": tid},
                ).mappings().one()
            assert row["revoked_at"] is None
            if headers:
                from .test_recorder import tool
                upgrade_tenant(settings.database_url, schema)
                bearer = {"Authorization": "Bearer " + token.json()["token"]}
                assert anon.get("/api/conversations/" + cid, headers=bearer).status_code == 200
                assert anon.get("/api/conversations/" + other, headers=bearer).status_code in (403, 404)
                assert "error" in tool(anon, token.json(), "get_conversation", conversation_id=other)
                assert "error" in tool(anon, token.json(), "append_message", conversation_id=cid,
                                       text="forbidden", idempotency_key="smooth-no-write")
                assert "error" in tool(anon, revoked, "get_conversation", conversation_id=cid)
                from app.db import space_context, session_scope
                from app.models import ApiToken
                from app.api.routes_exports import token_dict
                from app.services.handoff import token_item
                with space_context(sid), session_scope() as db:
                    tok = db.get(ApiToken, tid)
                    assert tok.token_hash.startswith("s8:")
                    item = token_dict(db, tok)
                    assert item["legacy_space_scope"] and not item["space_wide"]
                    assert item["permissions"] == ["read"]
                    tok.all_but_private = True
                    h_item = token_item(db, tok, explicit=False, conversation_count=1, private=False)
                    assert h_item["all_but_private"] is True and h_item["via"] == "all_but_private"
                    tok.all_but_private = False
            assert "attention" in row["webhook_events"]
            result = client.post("/api/invitations/accept", json={
                "invitation": url, "name": "guest", "idempotency_key": "smooth-role-upgrade"})
            assert result.status_code == (410 if headers else 201)
    finally:
        engine.dispose()


def test_current_space_upgrade_preserves_fixed_role_and_never_revives_revoked(client, anon, settings):
    from alembic import command
    from app.migrations import _cfg, upgrade_tenant
    from .test_recorder import tool

    sid = client.post("/api/spaces", json={"name": "Current"}).json()["id"]
    h = _space_headers(client, sid)
    live, dead = [client.post("/api/tokens", headers=h, json={"name": name}).json()
                  for name in ("live", "dead")]
    assert client.delete("/api/tokens/" + dead["id"], headers=h).status_code == 200
    schema = f"s_{sid}"
    cfg = _cfg("alembic_tenant.ini", "alembic_tenant", settings.database_url, tenant_schema=schema)
    command.downgrade(cfg, "t0007_collaboration")
    upgrade_tenant(settings.database_url, schema)
    cid = client.post("/api/conversations", headers=h, json={"title": "Later"}).json()["id"]
    assert "error" not in tool(anon, live, "get_conversation", conversation_id=cid)
    assert "error" in tool(anon, dead, "get_conversation", conversation_id=cid)


def test_copy_into_existing_conversation(client):
    from .conftest import new_conversation, send
    sid = client.post('/api/spaces', json={'name': 'Existing project'}).json()['id']
    h = {'X-Convault-Space': str(sid)}
    cid = client.post('/api/conversations', headers=h, json={'title':'Existing context'}).json()['id']
    client.post(f'/api/conversations/{cid}/messages', headers=h, json={'text':'Keep existing context'})
    personal = new_conversation(client, 'Private inbox')['id']
    m = send(client, personal, 'Selected material')
    detail = client.get(f'/api/spaces/{sid}').json()
    options = client.get(f'/api/spaces/{sid}/copy-targets')
    assert options.status_code == 200, options.text
    assert options.json()['conversations'] == [{'id': cid, 'title':'Existing context'}]
    payload = dict(title='Ignored rename', target_conversation_id=cid, request_id='copy-existing-request',
        member_ids=[x['user_id'] for x in detail['members']], messages=[dict(id=m['id'], revision=0, attachment_ids=[])])
    path = f'/api/spaces/{sid}/copy'
    for _ in range(2):
        r = client.post(path, json=payload)
        assert r.status_code == 201, r.text
        assert r.json()['id'] == cid
    assert client.get(f'/api/conversations/{cid}', headers=h).json()['title'] == 'Existing context'
    rows = client.get(f'/api/conversations/{cid}/messages', headers=h).json()['items']
    assert [m['text'] for m in rows] == ['Keep existing context', 'Selected material']
    assert client.post(path, json={**payload, 'request_id':'copy-invalid-request', 'target_conversation_id':personal}).status_code == 404
    client.patch(f'/api/conversations/{cid}', headers=h, json={'archived':True})
    assert client.post(path, json={**payload, 'request_id':'copy-archived-request'}).status_code == 409


def test_one_project_link_five_signups_explicit_join_and_revocation(app, client, anon):
    space = client.post("/api/spaces", json={"name": "One link"}).json()
    path = f"/api/spaces/{space['id']}/invites"
    link = client.post(path, json={"max_uses": 6, "include_signup": True}).json()
    secret = link["secret"]
    preview = f"/api/space-invites/{secret}"
    assert anon.get(preview).json()["include_signup"]
    for i in range(5):
        with TestClient(app) as new:
            result = new.post("/api/auth/register", json={
                "invite": secret, "username": f"guest{i}", "password": "new-member-password",
            })
            assert result.status_code == 201, result.text
            new.headers["X-CSRF-Token"] = new.cookies.get("cv_csrf")
            assert not new.get("/api/spaces").json()["items"]
            assert new.get(preview).json()["uses_left"] == 6 - i
            assert new.post(preview + "/accept").json()["space"]["role"] == "member"
            assert new.post(preview + "/accept").json()["already_member"]
    assert anon.get(preview).json()["uses_left"] == 1
    assert client.delete(path + "/" + link["invite"]["id"]).is_success
    assert anon.get(preview).status_code == 410
    assert anon.get("/api/auth/signup-invites/" + secret).json()["state"] == "revoked"
    assert client.get(f"/api/spaces/{space['id']}").json()["member_count"] == 6


def test_only_system_admin_can_attach_signup_and_only_for_project_members(app, client, settings, anon):
    provision_user(settings.database_url, "projectowner", "member-pass-1234")
    owner = _login_user(app, "projectowner")
    sid = owner.post("/api/spaces", json={"name": "Private"}).json()["id"]
    path = f"/api/spaces/{sid}/invites"
    assert owner.post(path, json={"include_signup": True}).status_code == 403
    assert not owner.get(f"/api/spaces/{sid}").json()["invites"]
    plain = owner.post(path, json={}).json()["secret"]
    assert anon.post("/api/auth/register", json={
        "invite": plain, "username": "stranger", "password": "new-member-password",
    }).status_code == 410
    sid = client.post("/api/spaces", json={"name": "Small", "max_members": 2}).json()["id"]
    path = f"/api/spaces/{sid}/invites"
    assert client.post(path, json={"include_signup": True, "role": "admin"}).status_code == 403
    assert client.post(path, json={"include_signup": True, "max_uses": 2}).status_code == 409
    link = client.post(path, json={"include_signup": True, "role": "viewer"}).json()
    assert owner.post(f"/api/space-invites/{link['secret']}/accept").json()["space"]["role"] == "viewer"
    assert anon.post("/api/auth/register", json={
        "invite": link["secret"], "username": "late", "password": "new-member-password",
    }).status_code == 410


def test_combined_signup_google_and_independent_revocation(client, anon, settings):
    from app.services.google_oauth import authenticate_or_register_google

    sid = client.post("/api/spaces", json={"name": "Mixed registration"}).json()["id"]
    path = f"/api/spaces/{sid}"
    link = client.post(path + "/invites", json={"include_signup": True, "max_uses": 2}).json()
    secret = link["secret"]
    assert client.get(path).json()["invites"][0]["include_signup"]
    _, _, status = authenticate_or_register_google(settings, claims={
        "sub": "combined-google", "email": "combined@example.invalid", "email_verified": True,
    }, invite_secret=secret)
    assert status == "active"
    signup = client.get("/api/admin/signup-invites").json()["items"][0]
    assert signup["use_count"] == 1
    assert client.delete("/api/admin/signup-invites/" + signup["id"]).is_success
    preview = anon.get("/api/space-invites/" + secret).json()
    assert not preview["include_signup"] and preview["uses_left"] == 2
    assert anon.post("/api/auth/register", json={
        "invite": secret, "username": "newbie", "password": "new-member-password",
    }).status_code == 410


def test_accept_checks_preview_before_any_membership_or_seat_change(app, client, settings):
    provision_user(settings.database_url, "targetcheck", "member-pass-1234")
    source, other = [client.post("/api/spaces", json={"name": n}).json()["id"] for n in ("Source", "Other")]
    invite = client.post(f"/api/spaces/{source}/invites", json={"role": "viewer", "max_uses": 2}).json()
    preview = f"/api/space-invites/{invite['secret']}"
    url = preview + "/accept"
    with _login_user(app, "targetcheck") as guest:
        assert guest.post(url, json={"space_id": other}).status_code == 400
        assert guest.post(url, params={"space_id": other}).status_code == 400
        assert guest.post(url, json={"space_id": None}).status_code == 400
        for bad in ({"space_id": True}, {"space_id": str(source)}, {"role": "admin"}, {"target": other}):
            assert guest.post(url, json=bad).status_code == 422
        assert guest.get("/api/spaces").json()["items"] == []
        assert guest.get(preview).json()["uses_left"] == 2
        joined = guest.post(url, json={"space_id": source}).json()
        assert (joined["space"]["id"], joined["space"]["role"]) == (source, "viewer")
        assert guest.post(url, json={"space_id": other}).status_code == 400
        assert guest.post(url, json={}).json()["already_member"]
        assert guest.post(url).json()["already_member"]
        assert guest.get(preview).json()["uses_left"] == 1
