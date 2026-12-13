"""The shared collaboration role is space-wide, fixed and independent of personal scopes."""
from datetime import timedelta

from app import clock
from app.db import session_scope, space_context
from app.models import ApiToken, Conversation
from app.security import token_permissions
from app.security.permissions import SHARED_SPACE_PERMISSIONS
from .conftest import make_token, new_conversation
from .test_organizations import ok, setup
from .test_recorder import tool, upload_file
from .test_security import mcp_post


def test_native_shared_token_covers_future_private_conversations_and_own_tasks(client, anon):
    personal = new_conversation(client, "Personal")
    sid = ok(client.post("/api/spaces", json={"name": "Shared"}), 201)["id"]
    headers = {"X-Convault-Space": str(sid)}
    token = ok(client.post("/api/tokens", headers=headers, json={"name": "Bot"}), 201)
    assert set(token["permissions"]) == set(SHARED_SPACE_PERMISSIONS)
    assert token["space_wide"]
    cid = ok(client.post("/api/conversations", headers=headers, json={"title": "Future"}), 201)["id"]
    # A persisted legacy private flag does not narrow the fixed shared-space scope.
    with space_context(sid), session_scope() as db:
        db.get(Conversation, cid).private = True
        db.get(ApiToken, token["id"]).scopes = ["read", "export", "organize", "manage_work"]
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=cid)
    assert "error" in tool(anon, token, "get_conversation", conversation_id=personal["id"])
    uid, uploaded = upload_file(anon, token, cid, "shared.txt", b"shared", "shared-policy-upload")
    assert uploaded["file_stored"]
    assert tool(anon, token, "append_message", conversation_id=cid, text="Shared",
                attachment_upload_ids=[uid], idempotency_key="shared-policy-message")["saved"]
    task = ok(client.post(f"/api/conversations/{cid}/work-items", headers=headers,
                          json={"title": "Review", "instructions": "Review", "executor_token_id": token["id"]}), 201)
    other_token = ok(client.post("/api/tokens", headers=headers, json={"name": "Other bot"}), 201)
    assert "error" in tool(anon, other_token, "claim_work_item", work_item_id=task["work_item"]["work_item_id"], idempotency_key="shared-policy-not-mine")
    claimed = tool(anon, token, "claim_work_item", work_item_id=task["work_item"]["work_item_id"], idempotency_key="shared-policy-claim")
    assert claimed["claimed"]
    assert "error" not in tool(anon, token, "submit_work_result", run_id=claimed["run_id"], summary="Done", idempotency_key="shared-policy-result")
    for name, args in [
        ("prepare_conversation_export", {"conversation_id": cid}),
        ("create_conversation", {"title": "Forbidden"}),
        ("create_work_item", {"conversation_id": cid, "title": "Forbidden", "instructions": "Forbidden"}),
        ("claim_steward_run", {"assignment_id": "sa_other", "idempotency_key": "shared-policy-steward"}),
        ("organize_conversations", {}),
    ]:
        assert "Shared spaces allow" in tool(anon, token, name, **args)["error"], name
    listed = mcp_post(anon, {"jsonrpc": "2.0", "id": 10, "method": "tools/list"}, token["token"]).json()
    names = {t["name"] for t in listed["result"]["tools"]}
    assert {"get_messages", "append_message", "claim_work_item"} <= names
    assert not names & {"prepare_conversation_export", "create_work_item", "create_conversation", "claim_steward_run", "organize_conversations"}
    assert client.put(f"/api/tokens/{token['id']}/permissions", headers=headers,
                      json={"permissions": ["read"], "base_permissions": list(SHARED_SPACE_PERMISSIONS)}).status_code == 400
    assert client.put(f"/api/tokens/{token['id']}/conversations", headers=headers,
                      json={"conversation_ids": []}).status_code == 400
    assert client.put(f"/api/conversations/{cid}/private", headers=headers, json={"private": True}).status_code == 400
    assert client.post("/api/conversations", headers=headers, json={"title": "Secret", "private": True}).status_code == 400
    assert client.post("/api/clip/conversations", headers=headers, json={"title": "Secret clip", "private": True}).status_code == 400
    assert client.post("/api/clip/content", headers=headers, json={
        "url": "https://example.com", "title": "Clip", "markdown": "body",
        "new_conversation_title": "Secret clip", "private": True,
    }).status_code == 400
    ok(client.delete(f"/api/tokens/{token['id']}", headers=headers))
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)


def test_shared_invitation_reports_actual_space_scope_and_revokes_participant(client, anon):
    sid = ok(client.post("/api/spaces", json={"name": "Invitation space"}), 201)["id"]
    headers = {"X-Convault-Space": str(sid)}
    cid = ok(client.post("/api/conversations", headers=headers, json={"title": "Origin"}), 201)["id"]
    inv = ok(client.post(f"/api/conversations/{cid}/invitations", headers=headers, json={"space_wide": True}), 201)
    assert inv["space_wide"] and set(inv["permissions"]) == set(SHARED_SPACE_PERMISSIONS)
    assert "共享空间" in anon.get(inv["url"]).text
    joined = ok(anon.post("/api/invitations/accept", json={"invitation": inv["url"], "name": "Invitee",
                                                       "idempotency_key": "shared-policy-invite"}), 201)
    assert joined["space_wide"] and set(joined["permissions"]) == set(SHARED_SPACE_PERMISSIONS)
    future = ok(client.post("/api/conversations", headers=headers, json={"title": "Future"}), 201)["id"]
    assert "error" not in tool(anon, joined, "get_conversation", conversation_id=future)
    participants = ok(client.get(f"/api/conversations/{cid}/invitations", headers=headers))["items"][0]["participants"]
    ok(client.delete(f"/api/invitation-participants/{participants[0]['id']}", headers=headers))
    assert "error" in tool(anon, joined, "get_conversation", conversation_id=future)


def test_personal_permissions_stay_scoped(client, anon):
    allowed = new_conversation(client, "Allowed")
    other = new_conversation(client, "Other")
    token = make_token(client, "Reader", [allowed["id"]], permissions=["read"])
    with session_scope() as db:
        assert token_permissions(db, db.get(ApiToken, token["id"])) == {"read"}
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=allowed["id"])
    assert "error" in tool(anon, token, "get_conversation", conversation_id=other["id"])
    assert "error" in tool(anon, token, "append_message", conversation_id=allowed["id"], text="Denied", idempotency_key="personal-policy-deny")


def test_readonly_source_keeps_project_work_and_cannot_reach_unjoined_space(client, anon):
    _, _, token, personal, projects = setup(client)
    with session_scope() as db:
        db.get(ApiToken, token["id"]).scopes = ["read"]
    reported = tool(anon, token, "report_executor_status", status={"convault_executor_status": 1, "max_concurrent": 1})
    assert "error" not in reported
    tasks = tool(anon, token, "list_my_work")
    assert {item["work_item_id"] for item in tasks["items"]} == {p["wid"] for p in projects}
    other = ok(client.post("/api/spaces", json={"name": "Unjoined"}), 201)["id"]
    assert "error" in tool(anon, token, "list_conversations", space_id=other)
    assert "error" in tool(anon, token, "append_message", conversation_id=personal["id"], text="Denied", idempotency_key="source-policy-deny")
    with session_scope() as db:
        db.get(ApiToken, token["id"]).expires_at = clock.now() - timedelta(seconds=1)
    assert "error" in tool(anon, token, "get_conversation", conversation_id=projects[0]["cid"])


def test_obsolete_requests_fail_and_invited_agent_outlives_origin(client, anon, settings):
    from app.worker import Worker

    sid = ok(client.post("/api/spaces", json={"name": "Project"}), 201)["id"]
    h = {"X-Convault-Space": str(sid)}
    a, b = [ok(client.post("/api/conversations", headers=h, json={"title": n}), 201)["id"] for n in ("A", "B")]
    for scope in ({"permissions": ["read"]}, {"conversation_ids": [a]}, {"scope": "selected"}, {"conversation_ids": []}):
        assert client.post("/api/tokens", headers=h, json={"name": "Old", **scope}).status_code == 400
    path = f"/api/conversations/{a}/invitations"
    for legacy in ({}, {"allow_files": True}, {"space_wide": True, "allow_files": False}):
        assert client.post(path, headers=h, json=legacy).status_code == 400
    inv = ok(client.post(path, headers=h, json={"space_wide": True, "max_uses": 2}), 201)
    accept = {"invitation": inv["url"], "name": "Guest", "idempotency_key": "accepted-guest"}
    guest = ok(anon.post("/api/invitations/accept", json=accept), 201)
    with space_context(sid), session_scope() as db:
        db.get(Conversation, b).private = True
        tid = db.query(ApiToken).filter_by(invitation_id=inv["id"]).one().id
    ok(client.delete(f"/api/conversations/{a}", headers=h))
    assert anon.post("/api/invitations/accept", json={**accept, "idempotency_key": "next-guest"}).status_code in (404, 410)
    Worker(settings).drain()
    assert "error" not in tool(anon, guest, "get_conversation", conversation_id=b)
    ok(client.post(f"/api/conversations/{b}/schedules", headers=h, json={
        "title": "Review", "instructions": "Review", "kind": "daily", "time_of_day": "10:30",
        "executor_token_id": tid}), 201)
    ok(client.delete(f"/api/tokens/{tid}", headers=h))
    assert "error" in tool(anon, guest, "get_conversation", conversation_id=b)


def test_organization_consent_and_rotation_never_restore_old_links(client, anon):
    from app.db import control_session
    from app.models import ProjectAgent, SpaceMember
    from app.security import create_download_grant, resolve_download_grant
    from app.services.agents import rotate

    _, shared, original, conv, projects = setup(client)
    a = projects[0]
    sid, grant = a["sid"], a["grant"]
    assert client.post(f"/api/spaces/{sid}/agents", json={
        "organization_agent_id": shared["id"], "conversation_ids": [a["cid"]]}).status_code == 400
    replacement = make_token(client, "replacement", [conv["id"]])
    with space_context(sid), session_scope() as db:
        raw = create_download_grant(db, "attachment", "att_synthetic", 300, token_id=grant["token_id"])[1]
        assert resolve_download_grant(db, raw)
        old, unknown = create_download_grant(db, "attachment", "att_synthetic", 300, token_id=grant["token_id"])
        old.connection_version = None
        db.flush()
        assert resolve_download_grant(db, unknown) is None
    ok(client.delete("/api/tokens/" + original["id"]))
    rotate(1, grant["agent_id"], replacement["id"])
    with space_context(sid), session_scope() as db:
        assert resolve_download_grant(db, raw) is None
        fresh = create_download_grant(db, "attachment", "att_synthetic", 300, token_id=grant["token_id"])[1]
        assert resolve_download_grant(db, fresh)
    with control_session() as db:
        db.get(ProjectAgent, grant["id"]).joined_by_user_id = None
    assert "error" in tool(anon, replacement, "get_conversation", conversation_id=a["cid"])
    with control_session() as db:
        db.get(ProjectAgent, grant["id"]).joined_by_user_id = 1
        db.delete(db.get(SpaceMember, (sid, 1)))
    assert "error" in tool(anon, replacement, "get_conversation", conversation_id=a["cid"])


def test_scoped_executor_cannot_be_assigned_outside_unexpired_grants(client, anon, settings):
    from alembic import command
    from sqlalchemy import text
    from app.migrations import _cfg, upgrade_tenant

    sid = ok(client.post("/api/spaces", json={"name": "Legacy execution"}), 201)["id"]
    h = {"X-Convault-Space": str(sid)}
    a, b = [ok(client.post("/api/conversations", headers=h, json={"title": n}), 201)["id"] for n in ("A", "B")]
    t = ok(client.post("/api/tokens", headers=h, json={"name": "Runner"}), 201)
    expired = ok(client.post("/api/tokens", headers=h, json={"name": "Expired"}), 201)
    schema = f"s_{sid}"
    command.downgrade(_cfg("alembic_tenant.ini", "alembic_tenant", settings.database_url,
                           tenant_schema=schema), "t0005_project_access")
    with space_context(sid), session_scope() as db:
        db.execute(text("UPDATE api_tokens SET expires_at=now()-interval '1 hour' WHERE id=:id"),
                   {"id": expired["id"]})
        db.execute(text("INSERT INTO api_token_conversations(token_id,conversation_id,created_at,expires_at) "
                        "VALUES (:t,:a,now(),NULL), (:t,:b,now(),now()-interval '1 hour')"),
                   {"t": t["id"], "a": a, "b": b})
    upgrade_tenant(settings.database_url, schema)
    body = {"title": "Review", "instructions": "Review", "executor_token_id": t["id"]}
    ok(client.post(f"/api/conversations/{a}/work-items", headers=h, json=body), 201)
    assert client.post(f"/api/conversations/{b}/work-items", headers=h, json=body).status_code == 403
    assert "error" in tool(anon, t, "get_conversation", conversation_id=b)
    assert "error" in tool(anon, expired, "get_conversation", conversation_id=a)
    assert "error" not in tool(anon, t, "append_message", conversation_id=a,
                               text="Checked", idempotency_key="retained-executor")
