"""Synthetic organization journeys: original credentials, tenant isolation and live revocation."""
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from app.db import session_scope, space_context, tenant_context
from app.models import ApiToken
from app.security import create_download_grant
from app.security.auth import token_principal_by_id
from app.services import work
from .conftest import login, make_token, new_conversation, provision_user
from .test_mcp_workspace import live, mcp_call, structured  # noqa: F401
from .test_recorder import tool

PERMS = ["read", "export", "append_messages", "upload_attachments", "execute_work"]


def ok(r, status=200):
    assert r.status_code == status, r.text
    return r.json()


def setup(web):
    private = new_conversation(web, "Private original data")
    token = make_token(web, "Existing bot", [private["id"]], permissions=PERMS)
    org = ok(web.post("/api/organizations", json={"name": "Engineering"}), 201)
    shared = ok(web.post(f"/api/organizations/{org['id']}/agents", json={"token_id": token["id"]}), 201)
    projects = []
    for name in ("Alpha", "Beta"):
        sp = ok(web.post("/api/spaces", json={"name": name}), 201)
        sid = sp["id"]
        headers = {"X-Convault-Space": str(sid)}
        cid = ok(web.post("/api/conversations", json={"title": name + " records"}, headers=headers), 201)["id"]
        ok(web.post(f"/api/organizations/{org['id']}/projects/{sid}"))
        grant = ok(web.post(f"/api/spaces/{sid}/agents", json={"organization_agent_id": shared["id"]}), 201)
        result = ok(web.post(f"/api/conversations/{cid}/work-items", headers=headers,
                    json={"title": "Summarize", "instructions": "Summarize synthetic records", "executor_token_id": grant["token_id"]}), 201)
        projects.append({"sid": sid, "cid": cid, "grant": grant, "wid": result["work_item"]["work_item_id"]})
    return org, shared, token, private, projects


def test_existing_connection_two_projects_and_scoped_revocation(live):
    web = live["web"]
    org, shared, token, private, projects = setup(web)
    a, b = projects

    async def steps(c):
        import asyncio
        schema = next(t for t in (await c.list_tools()).tools if t.name == "get_conversation")
        assert "space_id" in schema.input_schema["properties"]
        discovered = structured(await c.call_tool("list_my_workspaces", {}))
        assert {p["space_id"] for p in discovered["projects"]} == {a["sid"], b["sid"]}
        listings = await asyncio.gather(*(c.call_tool("list_conversations", {"space_id": p["sid"]}) for p in projects))
        assert [[i["id"] for i in structured(r)["items"]] for r in listings] == [[a["cid"]], [b["cid"]]]
        # Synthetic status, used only by this isolated test executor.
        structured(await c.call_tool("report_executor_status", {"status": {"convault_executor_status": 1, "max_concurrent": 1}}))
        tasks = structured(await c.call_tool("list_my_work", {}))
        assert {i["work_item_id"] for i in tasks["items"]} == {a["wid"], b["wid"]}
        scoped = structured(await c.call_tool("list_conversations", {"space_id": a["sid"]}))
        assert [i["id"] for i in scoped["items"]] == [a["cid"]]
        tokens = ok(web.get("/api/tokens", headers={"X-Convault-Space": str(a["sid"])}))["items"]
        assert next(t for t in tokens if t["id"] == a["grant"]["token_id"])["last_used_at"] is not None
        assert (await c.call_tool("get_conversation", {"space_id": a["sid"], "conversation_id": private["id"]})).is_error
        claimed = structured(await c.call_tool("claim_work_item", {"work_item_id": a["wid"], "idempotency_key": "org-claim-alpha"}))
        replay = structured(await c.call_tool("claim_work_item", {"work_item_id": a["wid"], "idempotency_key": "org-claim-alpha"}))
        assert replay["run_id"] == claimed["run_id"]
        assert (await c.call_tool("claim_work_item", {"work_item_id": b["wid"], "idempotency_key": "org-claim-beta"})).is_error
        structured(await c.call_tool("submit_work_result", {"run_id": claimed["run_id"], "summary": "Synthetic summary", "idempotency_key": "org-result-alpha"}))
        ok(web.delete(f"/api/spaces/{a['sid']}/agents/{a['grant']['id']}"))
        assert (await c.call_tool("get_conversation", {"conversation_id": a["cid"]})).is_error
        structured(await c.call_tool("get_conversation", {"conversation_id": b["cid"]}))
        structured(await c.call_tool("get_conversation", {"conversation_id": private["id"]}))
        structured(await c.call_tool("claim_work_item", {"work_item_id": b["wid"], "idempotency_key": "org-claim-beta"}))
    mcp_call(live["url"], token["token"], steps)


def test_membership_and_source_revocation(client, anon, app, settings):
    org, shared, token, private, projects = setup(client)
    outsider = provision_user(settings.database_url, "outsider", "member-pass-1234")
    other = login(TestClient(app), username="outsider", password="member-pass-1234")
    oid = org["id"]
    assert other.get(f"/api/organizations/{oid}").status_code == 404
    ok(client.post(f"/api/organizations/{oid}/members", json={"username": "outsider"}), 201)
    assert other.get(f"/api/organizations/{oid}").json()["projects"] == []
    assert other.post(f"/api/organizations/{oid}/agents", json={"token_id": token["id"], "permissions": ["read"]}).status_code == 404
    sid = projects[0]["sid"]
    assert other.post(f"/api/spaces/{sid}/agents", json={"organization_agent_id": shared["id"], "permissions": PERMS}).status_code == 403
    bearer = {"Authorization": "Bearer " + token["token"]}
    assert anon.get(f"/api/conversations/{projects[0]['cid']}", headers=bearer).status_code == 200
    assert anon.get("/api/conversations", headers={**bearer, "X-Convault-Space": "99999"}).status_code == 401
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "outsider", "role": "member"}), 201)
    ok(client.delete(f"/api/organizations/{oid}/members/{outsider['id']}"))
    assert other.get("/api/conversations", headers={"X-Convault-Space": str(sid)}).status_code == 401
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "outsider", "role": "member"}).status_code == 201
    ok(client.delete(f"/api/tokens/{token['id']}"))
    with space_context(sid), session_scope() as db:
        assert token_principal_by_id(db, projects[0]["grant"]["token_id"]) is None
    assert anon.get(f"/api/conversations/{projects[0]['cid']}", headers=bearer).status_code == 401


def test_fixed_sharing_permissions_and_no_capability_resurrection(client, anon):
    from app.security import resolve_download_grant
    from app.security.permissions import SHARED_SPACE_PERMISSIONS
    org, shared, token, _, projects = setup(client)
    a = projects[0]
    with space_context(a["sid"]), session_scope() as db:
        # Shadow principals cannot authenticate with an independently usable secret.
        shadow = db.get(ApiToken, a["grant"]["token_id"])
        assert shadow.token_hash.startswith("!")
        raw = create_download_grant(db, scope_kind="attachment", scope_id="att_synthetic",
                                    ttl_seconds=300, token_id=shadow.id)[1]
    ok(client.delete(f"/api/organizations/{org['id']}/agents/{shared['id']}"))
    with space_context(a["sid"]), session_scope() as db:
        assert resolve_download_grant(db, raw) is None
    ok(client.post(f"/api/organizations/{org['id']}/agents", json={"token_id": token["id"]}), 201)
    assert tool(anon, token, "list_my_workspaces")["projects"] == []
    grant = ok(client.post(f"/api/spaces/{a['sid']}/agents", json={"organization_agent_id": shared["id"]}), 201)
    assert grant["token_id"] != a["grant"]["token_id"]
    assert "error" not in tool(anon, token, "append_message", conversation_id=a["cid"], text="allowed", idempotency_key="org-fixed-write")
    with space_context(a["sid"]), session_scope() as db:
        assert token_principal_by_id(db, grant["token_id"]).permissions == set(SHARED_SPACE_PERMISSIONS)
    with space_context(a["sid"]), session_scope() as db:
        assert resolve_download_grant(db, raw) is None


def test_claims_serialize_across_project_schemas(client, settings):
    _, _, _, _, projects = setup(client)
    def claim(p):
        with space_context(p["sid"]):
            with session_scope() as db:
                principal = token_principal_by_id(db, p["grant"]["token_id"])
            try:
                return work.claim(settings, principal, work_item_id=p["wid"], idempotency_key="org-concurrent-claim")
            except Exception as e:
                return e
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(claim, projects))
    assert sum(isinstance(r, dict) and r.get("claimed") for r in results) == 1, results
    assert sum("busy" in str(r) for r in results) == 1, results


def test_other_members_bot_leaving_does_not_reveal_personal_data(client, anon, app, settings):
    user = provision_user(settings.database_url, "bot-owner", "member-pass-1234")
    owner = login(TestClient(app), username="bot-owner", password="member-pass-1234")
    secret = new_conversation(owner, "Other member private records")
    token = make_token(owner, "Colleague bot", [secret["id"]], permissions=PERMS)
    org = ok(client.post("/api/organizations", json={"name": "Team"}), 201)
    oid = org["id"]
    ok(client.post(f"/api/organizations/{oid}/members", json={"username": "bot-owner"}), 201)
    shared = ok(owner.post(f"/api/organizations/{oid}/agents", json={"token_id": token["id"]}), 201)
    sid = ok(client.post("/api/spaces", json={"name": "Team project"}), 201)["id"]
    ok(client.post(f"/api/organizations/{oid}/projects/{sid}"))
    cid = ok(client.post("/api/conversations", headers={"X-Convault-Space": str(sid)}, json={"title": "Project records"}), 201)["id"]
    path = f"/api/spaces/{sid}/agents"
    payload = {"organization_agent_id": shared["id"]}
    assert client.post(path, json=payload).status_code == 403  # owner cannot volunteer somebody else's bot
    assert owner.post(path, json=payload).status_code == 403  # organization membership alone is insufficient
    ok(client.post(f"/api/spaces/{sid}/members", json={"username":"bot-owner","role":"member"}), 201)
    grant = ok(owner.post(path, json=payload), 201)
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=cid)
    assert client.get(f"/api/conversations/{secret['id']}").status_code == 404
    assert owner.post(path, json=payload).status_code == 400
    ok(owner.delete(path + "/" + str(grant["id"])))
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)
    ok(owner.post(path, json=payload), 201)
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=cid)
    member_path = f"/api/spaces/{sid}/members/{user['id']}"
    ok(client.patch(member_path, json={"role":"viewer"}))
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)
    assert owner.post(path, json=payload).status_code == 403
    ok(client.patch(member_path, json={"role":"member"}))
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)
    ok(owner.post(path, json=payload), 201)
    ok(owner.delete(f"/api/organizations/{oid}/members/{user['id']}"))
    assert "error" in tool(anon, token, "get_conversation", conversation_id=cid)
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=secret["id"])


def test_project_upload_uses_original_bearer_and_capabilities_fail_on_revoke(client, anon):
    from urllib.parse import urlsplit
    from .test_recorder import upload_file
    org, shared, token, _, projects = setup(client)
    a = projects[0]
    uid, done = upload_file(anon, token, a["cid"], "synthetic.txt", b"synthetic bytes", "org-upload-complete")
    assert done["file_stored"]
    assert tool(anon, token, "append_message", conversation_id=a["cid"], text="File",
                attachment_upload_ids=[uid], idempotency_key="org-attach-upload")["saved"]
    pending = tool(anon, token, "begin_attachment_upload", conversation_id=a["cid"], filename="pending.txt",
                   size_bytes=5, idempotency_key="org-upload-pending")
    assert "error" not in pending, pending
    cap = pending["upload"]["headers"]
    path = urlsplit(pending["upload"]["chunk_url"]).path
    ok(client.delete(f"/api/organizations/{org['id']}/agents/{shared['id']}"))
    assert anon.put(path.replace("{offset}", "0"), content=b"hello", headers=cap).status_code in (401, 403, 404)


def test_source_permission_shrink_expiry_and_archived_projects(client, anon):
    from datetime import timedelta
    from app import clock
    org, shared, token, _, projects = setup(client)
    a = projects[0]
    ok(client.patch(f"/api/spaces/{a['sid']}", json={"archived": True}))
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=a["cid"])
    assert "error" in tool(anon, token, "append_message", conversation_id=a["cid"], text="denied", idempotency_key="org-archived-write")
    ok(client.patch(f"/api/spaces/{a['sid']}", json={"archived": False}))
    ok(client.put(f"/api/tokens/{token['id']}/permissions", json={"permissions": ["read"], "base_permissions": PERMS}))
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=a["cid"])
    assert "error" not in tool(anon, token, "claim_work_item", work_item_id=a["wid"], idempotency_key="org-shrunk-claim")
    with session_scope() as db:
        db.get(ApiToken, token["id"]).expires_at = clock.now() - timedelta(seconds=1)
    with space_context(a["sid"]), session_scope() as db:
        assert token_principal_by_id(db, a["grant"]["token_id"]) is None


def test_org_agent_token_guards_permissions_and_steward_active_state(client):
    from datetime import timedelta
    from app import clock
    from app.security.permissions import SHARED_SPACE_PERMISSIONS
    from app.services import steward as stw_svc

    org, shared, _, _, projects = setup(client)
    a = projects[0]
    headers = {"X-Convault-Space": str(a["sid"])}
    tid = a["grant"]["token_id"]

    # Legacy token lifecycle endpoints must reject credential-less org-agent principals.
    assert client.delete(f"/api/tokens/{tid}", headers=headers).status_code == 400
    assert client.put(f"/api/tokens/{tid}/expiry", headers=headers, json={"expires_in_days": 30}).status_code == 400
    assert client.put(f"/api/tokens/{tid}/scope-mode", headers=headers, json={"all_but_private": False}).status_code == 400
    assert client.put(f"/api/tokens/{tid}/webhook", headers=headers, json={"url": None}).status_code == 400

    # Project agent overview reports live effective permissions for active grants.
    listed = ok(client.get(f"/api/spaces/{a['sid']}/agents"))
    active_grant = next(g for g in listed["grants"] if g["id"] == a["grant"]["id"])
    assert set(active_grant["permissions"]) == set(SHARED_SPACE_PERMISSIONS)

    # Configuring Steward in a shared space is rejected, and any pre-upgrade Steward row stays inert.
    assert client.put("/api/steward", headers=headers, json={
        "executor_token_id": tid,
        "conversation_ids": [a["cid"]],
        "all_but_private": False,
        "interval_minutes": 60,
        "actions": {},
        "preferences": "",
        "paused": False,
    }).status_code == 400
    with space_context(a["sid"]), session_scope() as db:
        row = stw_svc.assignment(db, lock=True)
        row.executor_token_id = tid
        row.paused = False
        row.next_due_at = clock.now() - timedelta(minutes=5)
    st = ok(client.get("/api/steward", headers=headers))
    assert st["executor"]["active"] is True
    assert st["due"] is False and st["paused"] is True and st["attention"] is False
    assert ok(client.get("/api/steward/badge", headers=headers)) == {
        "attention": False, "open_proposals": 0, "pending": False, "running": False,
    }
    assert client.post("/api/steward/run-now", headers=headers).status_code == 400
    ok(client.delete(f"/api/organizations/{org['id']}/agents/{shared['id']}"))
    st = ok(client.get("/api/steward", headers=headers))
    assert st["executor"]["active"] is False
    assert st["executor"]["permissions"] == []


def test_two_shared_agents_respect_one_host_across_projects(client, anon):
    from datetime import timedelta
    from app import clock

    org, _, first, conv, (alpha, beta) = setup(client)
    second = make_token(client, "Second bot", [conv["id"]], permissions=["read"])
    agent = ok(client.post(f"/api/organizations/{org['id']}/agents",
                           json={"token_id": second["id"]}), 201)
    grant = ok(client.post(f"/api/spaces/{beta['sid']}/agents", json={
        "organization_agent_id": agent["id"],
    }), 201)
    item = ok(client.post(f"/api/conversations/{beta['cid']}/work-items",
                          headers={"X-Convault-Space": str(beta["sid"])},
                          json={"title": "Beta", "instructions": "Review", "executor_token_id": grant["token_id"]}), 201)
    jobs = [(first, alpha["wid"]), (second, item["work_item"]["work_item_id"])]

    def report(token, limit, max_conc=2):
        result = tool(anon, token, "report_executor_status", status={
            "convault_executor_status": 1, "host_id": "a" * 32, "max_concurrent": max_conc,
            "host_max_concurrent": limit,
        })
        assert "error" not in result, result

    def claim(job):
        token, wid = job
        return tool(anon, token, "claim_work_item", work_item_id=wid, idempotency_key="shared-host-test")

    # Record a generous personal status first, then shrink `first` to read-only and report a stricter
    # host limit into its projects: newer project reports must win over stale personal rows.
    report(first, 4, max_conc=4)
    ok(client.put(f"/api/tokens/{first['id']}/permissions", json={"permissions": ["read"], "base_permissions": PERMS}))
    clock.advance(timedelta(seconds=5)) if hasattr(clock, "advance") else None
    with session_scope() as db:
        from app.models import ExecutorStatus
        st = db.get(ExecutorStatus, first["id"])
        st.reported_at = st.reported_at - timedelta(seconds=10)
    report(first, 1)
    report(second, 2)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(claim, jobs))
    assert sum(bool(r.get("claimed")) for r in results) == 1, results
    blocked = next(i for i, r in enumerate(results) if not r.get("claimed"))
    assert "host" in results[blocked]["error"]
    report(first, 2)
    old = make_token(client, "Retired executor", [conv["id"]], permissions=PERMS)
    report(old, 1)
    assert "host" in claim(jobs[blocked])["error"]
    assert client.delete(f"/api/tokens/{old['id']}").is_success
    assert claim(jobs[blocked])["claimed"]


def test_organization_invite_qr_flow_revocation_and_removal_guard(app, client, anon, settings):
    from fastapi.testclient import TestClient
    from .conftest import login, provision_user

    org = ok(client.post("/api/organizations", json={"name": "QR 研发组织"}), 201)
    oid = org["id"]
    u_joiner = provision_user(settings.database_url, "qr_joiner", "joiner-password-123")
    u_second = provision_user(settings.database_url, "qr_second", "second-password-123")

    created = ok(
        client.post(
            f"/api/organizations/{oid}/invites",
            json={"role": "member", "max_uses": 3, "expires_in_hours": 24, "note": "扫码加入测试"},
        ),
        201,
    )
    secret = created["secret"]
    assert secret.startswith("cvo_")
    assert f"/#/org-join/{secret}" in created["url"]

    # Public preview works anonymously without exposing member list or agents
    prev = ok(anon.get(f"/api/org-invites/{secret}"))
    assert prev["organization_name"] == "QR 研发组织"
    assert prev["role"] == "member"
    assert prev["uses_left"] == 3
    assert "members" not in prev and "agents" not in prev

    # Authenticated user accepts invite -> joins organization (idempotent on second accept)
    with TestClient(app) as cj:
        login(cj, "joiner-password-123", username="qr_joiner")
        acc1 = ok(cj.post(f"/api/org-invites/{secret}/accept"))
        assert acc1["already_member"] is False
        assert acc1["organization"]["id"] == oid
        acc2 = ok(cj.post(f"/api/org-invites/{secret}/accept"))
        assert acc2["already_member"] is True
        # Regular member cannot create or view organization invites
        assert cj.post(f"/api/organizations/{oid}/invites", json={"role": "member"}).status_code == 403
        assert cj.get(f"/api/organizations/{oid}").json()["invites"] == []

    # Kicked member cannot reuse an older invite created before their removal
    ok(client.delete(f"/api/organizations/{oid}/members/{u_joiner['id']}"))
    with TestClient(app) as cj_kicked:
        login(cj_kicked, "joiner-password-123", username="qr_joiner")
        assert cj_kicked.post(f"/api/org-invites/{secret}/accept").status_code == 410

    # Revoking the invite invalidates it for everyone else
    inv_id = created["invite"]["id"]
    ok(client.delete(f"/api/organizations/{oid}/invites/{inv_id}"))
    assert anon.get(f"/api/org-invites/{secret}").status_code == 410
    with TestClient(app) as c2:
        login(c2, "second-password-123", username="qr_second")
        assert c2.post(f"/api/org-invites/{secret}/accept").status_code == 410
    assert u_second["id"] > 0


def test_org_project_link_requires_manager_and_supports_role_changes_and_unlink(client, anon, app, settings):
    org = ok(client.post("/api/organizations", json={"name": "Governance Org"}), 201)
    oid = org["id"]
    u_mem = provision_user(settings.database_url, "gov_member", "gov-member-pass-123")
    u_ext = provision_user(settings.database_url, "gov_external", "gov-ext-pass-123")
    ok(client.post(f"/api/organizations/{oid}/members", json={"username": "gov_member", "role": "member"}), 201)

    mem_web = login(TestClient(app), "gov-member-pass-123", username="gov_member")
    mem_sid = ok(mem_web.post("/api/spaces", json={"name": "Member Project"}), 201)["id"]
    # Regular org member cannot unilaterally link a project into the organization.
    assert mem_web.post(f"/api/organizations/{oid}/projects/{mem_sid}").status_code == 403

    # Organization owner promotes gov_member to admin -> linking now succeeds, and admin can create member invites.
    ok(client.patch(f"/api/organizations/{oid}/members/{u_mem['id']}", json={"role": "admin"}))
    ok(mem_web.post(f"/api/organizations/{oid}/projects/{mem_sid}"))
    admin_inv = ok(mem_web.post(f"/api/organizations/{oid}/invites", json={"role": "member"}), 201)
    assert anon.get(f"/api/org-invites/{admin_inv['secret']}").status_code == 200

    # Space ownership of an org-linked project cannot be transferred to an external non-org collaborator.
    ok(mem_web.post(f"/api/spaces/{mem_sid}/members", json={"username": "gov_external", "role": "member"}), 201)
    assert mem_web.patch(f"/api/spaces/{mem_sid}/members/{u_ext['id']}", json={"role": "owner"}).status_code == 400

    # Grant an org-shared bot into mem_sid, then verify unlinking revokes its project access while preserving conversations.
    bot_tok = make_token(mem_web, "Gov Bot", [], permissions=PERMS)
    shared = ok(mem_web.post(f"/api/organizations/{oid}/agents", json={"token_id": bot_tok["id"]}), 201)
    cid = ok(mem_web.post("/api/conversations", headers={"X-Convault-Space": str(mem_sid)}, json={"title": "Keep Me"}), 201)["id"]
    ok(mem_web.post(f"/api/spaces/{mem_sid}/agents", json={"organization_agent_id": shared["id"]}), 201)
    assert "error" not in tool(anon, bot_tok, "get_conversation", conversation_id=cid)

    ok(mem_web.delete(f"/api/organizations/{oid}/projects/{mem_sid}"))
    assert "error" in tool(anon, bot_tok, "get_conversation", conversation_id=cid)
    assert mem_web.get(f"/api/conversations/{cid}", headers={"X-Convault-Space": str(mem_sid)}).status_code == 200

    # Demoting admin -> member revokes open invites created by that admin.
    ok(client.patch(f"/api/organizations/{oid}/members/{u_mem['id']}", json={"role": "member"}))
    assert anon.get(f"/api/org-invites/{admin_inv['secret']}").status_code == 410

    # Owner transfer promotes target to owner, demotes old owner to admin, and revokes open admin-role invites.
    owner_admin_inv = ok(client.post(f"/api/organizations/{oid}/invites", json={"role": "admin"}), 201)
    xfer = ok(client.patch(f"/api/organizations/{oid}/members/{u_mem['id']}", json={"role": "owner"}))
    assert xfer["transferred"] is True
    assert anon.get(f"/api/org-invites/{owner_admin_inv['secret']}").status_code == 410
    assert client.get(f"/api/organizations/{oid}").json()["role"] == "admin"
    assert mem_web.get(f"/api/organizations/{oid}").json()["role"] == "owner"


def test_unlink_preserves_direct_participant_and_its_active_task(client, anon):
    from .test_agent_collaboration import setup as setup_direct, task

    token, _, sid, cid, headers, grant = setup_direct(client)
    org = ok(client.post("/api/organizations", json={"name": "Direct participation"}), 201)
    ok(client.post(f"/api/organizations/{org['id']}/projects/{sid}"))
    wid = task(client, cid, grant["token_id"], headers)
    claimed = tool(anon, token, "claim_work_item", work_item_id=wid,
                   idempotency_key="direct-before-unlink", fenced=True)
    assert claimed.get("claimed"), claimed

    ok(client.delete(f"/api/organizations/{org['id']}/projects/{sid}"))
    # This agent joined directly through its holder, not through the organization.
    assert "error" not in tool(anon, token, "get_conversation", conversation_id=cid)
    progress = tool(anon, token, "report_work_progress", run_id=claimed["run_id"],
                    lease_token=claimed["lease_token"])
    assert progress.get("ok"), progress


def test_organization_owner_can_transfer_back_to_earlier_user(app, settings, client):
    provision_user(settings.database_url, "successor", "temporary-test-pass")
    successor = login(TestClient(app), username="successor", password="temporary-test-pass")
    old = ok(client.get("/api/auth/me"))["user_id"]
    new = ok(successor.get("/api/auth/me"))["user_id"]
    org = ok(client.post("/api/organizations", json={"name": "Transfer"}), 201)
    members = f"/api/organizations/{org['id']}/members"
    ok(client.post(members, json={"username": "successor"}), 201)
    assert ok(client.patch(f"{members}/{new}", json={"role": "owner"}))["transferred"]
    assert ok(successor.patch(f"{members}/{old}", json={"role": "owner"}))["transferred"]
