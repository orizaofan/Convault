from datetime import datetime, timedelta

from fastapi.testclient import TestClient

from app import clock

from .conftest import login, make_token, new_conversation, provision_user
from .test_organizations import ok
from .test_recorder import tool


def _account(app, settings, name):
    provision_user(settings.database_url, name, "guest-pass-123")
    return login(TestClient(app), username=name, password="guest-pass-123")


def test_external_rooms_only_by_invitation(app, client, settings, anon, monkeypatch):
    alice = _account(app, settings, "external_alice")
    bob = _account(app, settings, "external_bob")
    group = ok(client.post("/api/spaces", json={"name": "Helpers", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    private = new_conversation(client, "Provider materials")
    bot = make_token(client, "Helper", [private["id"]],
                     permissions=["read", "append_messages", "upload_attachments", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
    ok(client.post(base + "/participants", json={"agent_id": aid, "policy": {"workspace_role": "group-only"}}), 201)
    invite = ok(client.post(base + "/invites", json={"role": "external", "max_uses": 2, "offer_my_agents": True}), 201)
    key = invite["secret"]
    assert f"/#/space-join/{key}" in invite["url"]
    url = f"/api/space-invites/{key}"
    preview = ok(alice.get(url))
    assert preview["role"] == "external" and preview["member_count"] == 0
    a = ok(alice.post(url + "/accept"))["space"]
    assert a["kind"] == "external_room" and a["member_count"] == 1 and a["status"] == "active"
    assert ok(alice.post(url + "/accept"))["already_member"]
    b = ok(bob.post(url + "/accept"))["space"]
    assert len({a["id"], b["id"], group}) == 3
    assert bob.post(url + "/accept").status_code == 410
    assert client.patch(base, json={"kind": "project"}).status_code == 400
    assert len(ok(client.get(base))["members"]) == 1
    assert len(ok(client.get("/api/spaces"))["items"]) == 1
    assert alice.get(base).status_code == 404
    room = f"/api/spaces/{a['id']}"
    assert alice.patch(room, json={"clear_quota": True}).status_code == 403
    assert alice.patch(room, json={"storage_quota_bytes": 0}).status_code == 403
    assert client.patch(room, json={"storage_quota_bytes": 1024}).status_code in (403, 404)
    ha = {"X-Convault-Space": str(a["id"])}
    cid = ok(alice.post("/api/conversations", headers=ha, json={"title": "Guest notes"}), 201)["id"]
    upload = ok(alice.post(f"/api/conversations/{cid}/uploads?filename=details.txt",
                           headers={**ha, "Content-Type": "text/plain"}, content=b"private"), 201)
    msg = alice.post(f"/api/conversations/{cid}/messages", headers=ha,
                     json={"text": "privateroomneedle", "attachment_ids": [upload["id"]]})
    assert msg.status_code in (200, 201), msg.text
    file_path = f"/api/attachments/{upload['id']}/content"
    search = "/api/search?q=privateroomneedle"
    assert alice.get(file_path, headers=ha).content == b"private"
    assert ok(alice.get(search, headers=ha))["items"]
    assert not ok(bob.get(search, headers={"X-Convault-Space": str(b["id"])}))["items"]
    for outsider in (client, bob):
        assert outsider.get(room).status_code == 404
        assert outsider.get(room + "/external-agents").status_code == 404
        for path in (file_path, search, "/api/conversations", f"/api/conversations/{cid}/messages",
                     f"/api/conversations/{cid}/work-items", f"/api/conversations/{cid}/files"):
            assert outsider.get(path, headers=ha).status_code in (401, 403, 404)
    assert not ok(alice.get(room + "/participants"))["items"]
    assert "error" in tool(anon, bot, "get_conversation", conversation_id=cid)
    assert ok(alice.get(room + "/external-agents"))["items"][0]["agent_id"] == aid
    assert bob.post(room + "/external-agents/" + aid).status_code == 404
    grant = ok(alice.post(room + "/external-agents/" + aid), 201)
    assert "group-only" not in str(ok(alice.get(room + "/participants")))
    ok(client.patch(base + "/participants/" + aid, json={"policy": {"workspace_role": "group-only-v2"}}))
    assert alice.post(room + "/external-agents/" + aid).status_code == 400
    job = ok(alice.post(f"/api/conversations/{cid}/work-items", headers=ha, json={
        "title": "Review", "instructions": "Review this file", "executor_token_id": grant["token_id"]}), 201)
    claim = tool(anon, bot, "claim_work_item", work_item_id=job["work_item"]["work_item_id"],
                 idempotency_key="external-agent-claim")
    assert claim.get("claimed") is True, claim
    assert claim["context"]["focus"]["workspace_role"] is None
    assert "error" not in tool(anon, bot, "get_conversation", conversation_id=cid)
    assert not ok(bob.get(f"/api/spaces/{b['id']}/participants"))["items"]
    assert client.get(room).status_code == 404
    assert alice.post(room + "/members", json={"username": "external_bob"}).status_code == 403
    assert alice.post(room + "/invites", json={"role": "external"}).status_code in (400, 403)
    invite2 = ok(alice.post(room + "/invites", json={"role": "viewer"}), 201)
    ok(bob.post(f"/api/space-invites/{invite2['secret']}/accept"))
    labels = {s["id"]: s.get("room_owner") for s in ok(bob.get("/api/spaces"))["items"]}
    assert labels == {a["id"]: "external_alice", b["id"]: None}
    assert bob.get("/api/conversations", headers=ha).status_code == 200
    assert bob.get(file_path, headers=ha).content == b"private"
    assert bob.post("/api/conversations", headers=ha, json={"title": "no"}).status_code == 403
    bob_id = ok(bob.get("/api/auth/me"))["user_id"]
    ok(alice.delete(room + "/members/" + str(bob_id)))
    assert "external_alice" not in bob.get("/api/spaces").text
    assert bob.get("/api/conversations", headers=ha).status_code in (401, 403, 404)
    assert bob.get(file_path, headers=ha).status_code in (401, 403, 404)
    # Neither an extension nor its ledger gives the issuer human access.
    keys = f"/api/agents/{aid}/extension-keys"
    duration = {"duration_unit": "day", "duration_value": 3}
    scoped = ok(client.post(keys, json={**duration, "space_id": group}), 201)
    redeem = room + "/extension-keys/redeem"
    assert alice.post(redeem, json={"key": scoped["secret"]}).status_code == 400
    renewal = ok(client.post(keys, json=duration), 201)
    ok(alice.post(redeem, json={"key": renewal["secret"]}))
    receipts = [r for k in ok(client.get(keys))["items"] for r in k["redemptions"]]
    assert len(receipts) == 1 and receipts[0]["redeemed_by"] is None
    assert receipts[0]["space_name"] == f"#{a['id']}"
    later = clock.now() + timedelta(days=8)
    monkeypatch.setattr(clock, "now", lambda: later)
    assert "error" not in tool(anon, bot, "get_conversation", conversation_id=cid)
    ok(client.delete(base + "/participants/" + aid))
    assert "error" in tool(anon, bot, "get_conversation", conversation_id=cid)
    assert not ok(alice.get(room + "/participants"))["items"]


def test_supplement_empty_external_invitation(app, client, settings):
    guest = _account(app, settings, "external_supplement")
    group = ok(client.post("/api/spaces", json={"name": "Team", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    with_agents = {"role": "external", "offer_my_agents": True, "require_agents": True}
    assert client.post(base + "/invites", json=with_agents).status_code == 400
    assert not ok(client.get(base))["invites"]
    private = new_conversation(client, "Private")
    bot = make_token(client, "Helper", [private["id"]], permissions=["read", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
    ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
    empty = ok(client.post(base + "/invites", json={"role": "external"}), 201)
    assert empty["invite"]["offered_agent_count"] == 0
    sid = ok(guest.post(f"/api/space-invites/{empty['secret']}/accept"))["space"]["id"]
    room = f"/api/spaces/{sid}"
    assert not ok(guest.get(room + "/external-agents"))["items"]
    assert guest.post(room + "/external-agents/" + aid).status_code == 404
    invite = ok(client.post(base + "/invites", json=with_agents), 201)
    assert invite["invite"]["offered_agent_count"] == 1
    assert "offered_tokens" not in invite["invite"]
    joined = ok(guest.post(f"/api/space-invites/{invite['secret']}/accept"))
    assert joined["already_member"] and joined["space"]["id"] == sid
    assert not ok(guest.get(room + "/participants"))["items"]
    assert ok(guest.get(room + "/external-agents"))["items"][0]["agent_id"] == aid
    keys = f"/api/agents/{aid}/extension-keys"
    renewal = ok(client.post(keys, json={"duration_unit": "day", "duration_value": 3}), 201)
    redeem = room + "/extension-keys/redeem"
    payload = {"key": renewal["secret"], "agent_id": aid}
    assert guest.post(redeem, json=payload).status_code == 400
    ok(guest.post(room + "/external-agents/" + aid), 201)
    ok(guest.post(redeem, json=payload))
    assert client.get(room).status_code == 404


def test_supplement_connected_workspace(app, client, settings):
    guest = _account(app, settings, "external_connected")
    group = ok(client.post("/api/spaces", json={"name": "Team", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    private = new_conversation(client, "Private")

    def offer(name, count):
        token = make_token(client, name, [private["id"]], permissions=["read", "execute_work"])
        aid = ok(client.post("/api/agents", json={"token_id": token["id"]}), 201)["id"]
        ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
        invite = ok(client.post(base + "/invites", json={
            "role": "external", "offer_my_agents": True, "require_agents": True,
        }), 201)
        assert invite["invite"]["offered_agent_count"] == count
        return aid, f"/api/space-invites/{invite['secret']}/accept"

    dot, first = offer("dot", 1)
    sid = ok(guest.post(first))["space"]["id"]
    room = f"/api/spaces/{sid}"
    ok(guest.post(room + "/external-agents/" + dot), 201)

    def connected():
        return {p["agent_id"]: p["expires_at"] for p in ok(guest.get(room + "/participants"))["items"]}

    before = connected()
    assert set(before) == {dot}
    relayDemo, second = offer("relayDemo", 2)
    assert not ok(guest.get(room + "/external-agents"))["items"]
    joined = ok(guest.post(second))
    assert joined["already_member"] and joined["space"]["id"] == sid
    assert connected() == before
    assert [o["agent_id"] for o in ok(guest.get(room + "/external-agents"))["items"]] == [relayDemo]
    renewal = ok(client.post(f"/api/agents/{relayDemo}/extension-keys", json={
        "duration_unit": "day", "duration_value": 3, "space_id": None,
    }), 201)
    payload = {"key": renewal["secret"], "agent_id": relayDemo}
    assert guest.post(room + "/extension-keys/redeem", json=payload).status_code == 400
    ok(guest.post(room + "/external-agents/" + relayDemo), 201)
    initial = connected()
    assert set(initial) == {dot, relayDemo} and initial[dot] == before[dot]
    ok(guest.post(room + "/extension-keys/redeem", json=payload))
    after = connected()
    assert after[dot] == before[dot] and after[relayDemo] > initial[relayDemo]


def test_external_invite_boundaries(app, client, settings):
    guest = _account(app, settings, "another_external")
    regular = ok(client.post("/api/spaces", json={"name": "Internal"}), 201)["id"]
    base = f"/api/spaces/{regular}"
    assert client.post(base + "/invites", json={"role": "external"}).status_code == 400
    ok(client.patch(base, json={"kind": "external_group"}))
    assert client.post(base + "/invites", json={"role": "member", "offer_my_agents": True}).status_code == 400

    def issue():
        link = ok(client.post(base + "/invites", json={"role": "external"}), 201)
        return f"/api/space-invites/{link['secret']}/accept"

    old = issue()
    ok(client.patch(base, json={"kind": "project"}))
    ok(client.patch(base, json={"kind": "external_group"}))
    assert guest.post(old).status_code == 410
    invite = issue()
    room = ok(guest.post(invite))["space"]
    path = f"/api/spaces/{room['id']}"
    assert guest.post(invite).status_code == 410
    assert not ok(guest.get(path + "/external-agents"))["items"]
    assert guest.post(path + "/invites", json={"role": "admin"}).status_code == 403
    assert guest.patch(path, json={"kind": "project"}).status_code == 400
    assert client.post(path + "/invites", json={"role": "member"}).status_code == 404
    assert ok(guest.post(issue()))["space"]["id"] == room["id"]


def test_provider_host_limit_applies_across_private_rooms(client, anon, app, settings):
    from concurrent.futures import ThreadPoolExecutor

    group = ok(client.post("/api/spaces", json={"name": "Lab", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    private = new_conversation(client, "Provider")
    agents = []
    for name in ("One", "Two"):
        bot = make_token(client, name, [private["id"]], permissions=["read", "execute_work"])
        aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
        ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
        agents.append((bot, aid))
    invite = ok(client.post(base + "/invites", json={"role": "external", "offer_my_agents": True, "max_uses": 2}), 201)
    jobs = []
    for i, (bot, aid) in enumerate(agents):
        guest = _account(app, settings, f"host_guest_{i}")
        sid = ok(guest.post(f"/api/space-invites/{invite['secret']}/accept"))["space"]["id"]
        grant = ok(guest.post(f"/api/spaces/{sid}/external-agents/{aid}"), 201)
        headers = {"X-Convault-Space": str(sid)}
        cid = ok(guest.post("/api/conversations", json={"title": "Notes"}, headers=headers), 201)["id"]
        job = ok(guest.post(f"/api/conversations/{cid}/work-items", headers=headers, json={
            "title": "Review", "instructions": "Review this", "executor_token_id": grant["token_id"]}), 201)
        jobs.append((bot, job["work_item"]["work_item_id"]))
        assert "error" not in tool(anon, bot, "report_executor_status", status={
            "convault_executor_status": 1, "host_id": "a" * 32, "max_concurrent": 2, "host_max_concurrent": 1})
    assert "error" in tool(anon, agents[0][0], "get_conversation", conversation_id=cid)

    def claim(job):
        return tool(anon, job[0], "claim_work_item", work_item_id=job[1], idempotency_key="room-" + job[1])

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(claim, jobs))
    assert sum(bool(r.get("claimed")) for r in results) == 1, results
    assert any("host" in r.get("error", "") for r in results), results


def test_external_reconsent_after_paused_removal(client, app, settings, anon):
    guest = _account(app, settings, "guest_reconnect")
    group = ok(client.post("/api/spaces", json={"name": "Lab", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    private = new_conversation(client, "Provider")
    bot = make_token(client, "Helper", [private["id"]], permissions=["read", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
    ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
    source = base + "/participants/" + aid

    def invitation():
        invite = ok(client.post(base + "/invites", json={
            "role": "external", "offer_my_agents": True, "max_uses": 3}), 201)
        return f"/api/space-invites/{invite['secret']}/accept"

    ok(client.patch(f"/api/agents/{aid}", json={"accepting_work": False}))
    paused_invite = invitation()
    ok(client.patch(f"/api/agents/{aid}", json={"accepting_work": True}))
    sid = ok(guest.post(paused_invite))["space"]["id"]
    assert not ok(guest.get(f"/api/spaces/{sid}/external-agents"))["items"]
    assert guest.post(f"/api/spaces/{sid}/external-agents/{aid}").status_code == 404
    original = invitation()
    assert ok(guest.post(original))["space"]["id"] == sid
    headers = {"X-Convault-Space": str(sid)}
    room = f"/api/spaces/{sid}"
    participants = room + "/participants"
    offers = room + "/external-agents"
    activate = offers + "/" + aid
    first = ok(guest.post(activate), 201)
    cid = ok(guest.post("/api/conversations", headers=headers, json={"title": "Notes"}), 201)["id"]
    job = ok(guest.post(f"/api/conversations/{cid}/work-items", headers=headers, json={
        "title": "Review", "instructions": "Review", "executor_token_id": first["token_id"]}), 201)["work_item"]
    run = tool(anon, bot, "claim_work_item", work_item_id=job["work_item_id"], idempotency_key="original-claim", fenced=True)
    assert run.get("claimed"), run
    keys = f"/api/agents/{aid}/extension-keys"
    old_key = ok(client.post(keys, json={"duration_unit": "day", "duration_value": 4}), 201)
    receipt = ok(guest.post(room + "/extension-keys/redeem", json={"key": old_key["secret"]}))
    ok(client.patch(source, json={"accepting_work": False}))
    paused = ok(guest.get(participants))
    assert paused["items"] == [] and paused["unavailable"] == [{"agent_id": aid, "name": "Helper"}]
    assert "error" in tool(anon, bot, "get_conversation", conversation_id=cid)
    ok(guest.delete(participants + "/" + aid))
    ok(client.patch(source, json={"accepting_work": True}))
    assert not ok(guest.get(participants))["items"]
    assert not ok(guest.get(participants))["unavailable"]
    assert ok(guest.post(original))["already_member"]
    assert not ok(guest.get(offers))["items"]
    assert guest.post(activate).status_code == 400
    fresh = invitation()
    assert ok(guest.post(fresh))["space"]["id"] == sid
    assert ok(guest.post(fresh))["already_member"]
    offer, = ok(guest.get(offers))["items"]
    assert offer["reconnect"] and not offer["expired"]
    assert offer["expires_at"] == receipt["expires_at"]
    assert "error" in tool(anon, bot, "get_conversation", conversation_id=cid)
    second = ok(guest.post(activate), 201)
    assert second["token_id"] != first["token_id"]
    assert guest.post(activate).status_code == 400
    assert "error" not in tool(anon, bot, "get_conversation", conversation_id=cid)
    assert anon.post(f"/api/work-runs/{run['run_id']}/heartbeat", json={}, headers={
        **headers, "Authorization": "Bearer " + run["lease_token"]}).status_code in (400, 401, 403, 404)
    assert "error" in tool(anon, bot, "submit_work_result", run_id=run["run_id"],
                           summary="Late", idempotency_key="old-result")
    assert ok(guest.get(participants))["items"][0]["expires_at"] == receipt["expires_at"]
    ok(client.post(f"{keys}/{old_key['key']['id']}/revoke", json={"reclaim_duration": True}))
    assert ok(guest.get(participants))["items"][0]["expires_at"] == receipt["previous_expires_at"]
    ok(guest.delete(participants + "/" + aid))
    ok(guest.post(fresh))
    assert not ok(guest.get(offers))["items"]


def test_reconnect_preserves_deadline_after_expiry_and_provider_reshare(app, client, settings, monkeypatch):
    timer = clock.FakeClock()
    monkeypatch.setattr(clock, "now", timer.now)
    guest = _account(app, settings, "returning_member")
    group = ok(client.post("/api/spaces", json={"name": "Team", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    doc = new_conversation(client, "Provider")
    bot = make_token(client, "Helper", [doc["id"]], permissions=["read", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]

    def share():
        ok(client.post(base + "/participants", json={
            "agent_id": aid, "duration_unit": "day", "duration_value": 60,
        }), 201)

    def invite():
        timer.advance(seconds=1)
        code = ok(client.post(base + "/invites", json={
            "role": "external", "offer_my_agents": True, "require_agents": True, "max_uses": 1,
        }), 201)
        return f"/api/space-invites/{code['secret']}/accept"

    share()
    sid = ok(guest.post(invite()))["space"]["id"]
    room = f"/api/spaces/{sid}"
    participants = room + "/participants"
    offers = room + "/external-agents"
    connect = offers + "/" + aid
    keys = f"/api/agents/{aid}/extension-keys"

    def current():
        item, = ok(guest.get(participants))["items"]
        return item

    def renew(days):
        key = ok(client.post(keys, json={"duration_unit": "day", "duration_value": days}), 201)
        return ok(guest.post(room + "/extension-keys/redeem", json={"agent_id": aid, "key": key["secret"]}))

    assert not ok(guest.get(offers))["items"][0]["reconnect"]
    first = ok(guest.post(connect), 201)
    deadline = current()["expires_at"]
    timer.advance(days=8)
    assert current()["expired"]
    unchanged = invite()
    ok(guest.post(unchanged))
    assert current()["expires_at"] == deadline and not ok(guest.get(offers))["items"]
    timer.advance(seconds=1)
    ok(guest.delete(participants + "/" + aid))
    assert guest.post(unchanged).status_code == 410
    assert not ok(guest.get(offers))["items"]
    ok(guest.post(invite()))
    pending, = ok(guest.get(offers))["items"]
    assert pending["reconnect"] and pending["expired"] and pending["expires_at"] == deadline
    second = ok(guest.post(connect), 201)
    assert second["token_id"] != first["token_id"]
    assert current()["expired"] and current()["expires_at"] == deadline and not current()["accepting_work"]
    receipt = renew(30)
    assert receipt["was_expired"] and current()["accepting_work"]

    # Provider replaces the source. A single fresh code must suffice, but the
    # old room binding must remain inactive until the member explicitly agrees.
    timer.advance(days=1)
    ok(client.delete(base + "/participants/" + aid))
    share()
    assert not ok(guest.get(offers))["items"]
    assert guest.post(connect).status_code == 404
    replacement = invite()
    assert ok(guest.post(replacement))["space"]["id"] == sid
    assert guest.post(replacement).status_code == 410
    assert not ok(guest.get(participants))["items"]
    pending, = ok(guest.get(offers))["items"]
    # Postgres may return the same instant using the database session's UTC offset.
    renewed_until = datetime.fromisoformat(receipt["expires_at"])
    assert pending["reconnect"] and not pending["expired"]
    assert datetime.fromisoformat(pending["expires_at"]) == renewed_until
    third = ok(guest.post(connect), 201)
    assert third["token_id"] != second["token_id"]
    assert datetime.fromisoformat(current()["expires_at"]) == renewed_until
    assert guest.post(connect).status_code == 400
    assert datetime.fromisoformat(renew(2)["previous_expires_at"]) == renewed_until

    # A code issued before local removal must not use a seat or restore access.
    ok(client.delete(base + "/participants/" + aid))
    share()
    stale = invite()
    timer.advance(seconds=1)
    ok(guest.delete(participants + "/" + aid))
    assert guest.post(stale).status_code == 400
    assert not ok(guest.get(offers))["items"]
    assert guest.get(stale.removesuffix("/accept")).status_code == 200
    ok(guest.post(invite()))
    assert ok(guest.get(offers))["items"][0]["reconnect"]


def test_three_members_provision_private_rooms_concurrently(client, app, settings):
    from concurrent.futures import ThreadPoolExecutor
    from threading import Barrier

    guests = [_account(app, settings, f"joiner_{n}") for n in range(3)]
    group = ok(client.post("/api/spaces", json={"name": "Lab", "kind": "external_group"}), 201)["id"]
    invite = ok(client.post(f"/api/spaces/{group}/invites", json={"role": "external", "max_uses": 3}), 201)
    url = f"/api/space-invites/{invite['secret']}/accept"
    barrier = Barrier(3)

    def enter(guest):
        barrier.wait(timeout=15)
        room = ok(guest.post(url))["space"]
        assert room["status"] == "active"
        headers = {"X-Convault-Space": str(room["id"])}
        cid = ok(guest.post("/api/conversations", json={"title": "Notes"}, headers=headers), 201)["id"]
        return room["id"], cid

    with ThreadPoolExecutor(max_workers=3) as pool:
        rooms = list(pool.map(enter, guests))
    assert len({sid for sid, _ in rooms}) == 3
    for guest, (sid, cid) in zip(guests, rooms):
        assert [s["id"] for s in ok(guest.get("/api/spaces"))["items"]] == [sid]
        items = ok(guest.get("/api/conversations", headers={"X-Convault-Space": str(sid)}))["items"]
        assert [item["id"] for item in items] == [cid]


def test_offer_recheck_and_revoke_pending_only(app, client, settings, monkeypatch):
    timer = clock.FakeClock()
    monkeypatch.setattr(clock, "now", timer.now)
    guest = _account(app, settings, "pending_recipient")
    group = ok(client.post("/api/spaces", json={"name": "External", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    doc = new_conversation(client, "Provider")

    def share(name):
        token = make_token(client, name, [doc["id"]], permissions=["read", "execute_work"])
        aid = ok(client.post("/api/agents", json={"token_id": token["id"]}), 201)["id"]
        ok(client.post(base + "/participants", json={"agent_id": aid, "duration_unit": "day", "duration_value": 1}), 201)
        return aid

    def invite():
        r = ok(client.post(base + "/invites", json={
            "role": "external", "offer_my_agents": True, "require_agents": True, "max_uses": 1,
            "expires_in_hours": 168,
        }), 201)
        return f"/api/space-invites/{r['secret']}", base + "/invites/" + r["invite"]["id"]

    first = share("Time limited")
    code, revoke = invite()
    assert guest.get(code).status_code == 200
    timer.advance(days=1)
    assert guest.get(code).status_code == 400
    assert guest.post(code + "/accept").status_code == 400
    assert not ok(guest.get("/api/spaces"))["items"]
    assert ok(client.get(base))["invites"][0]["use_count"] == 0
    ok(client.delete(base + "/participants/" + first))
    assert guest.post(code + "/accept").status_code == 400
    ok(client.delete(revoke))

    dot, relayDemo = share("dot"), share("relayDemo")
    code, revoke = invite()
    sid = ok(guest.post(code + "/accept"))["space"]["id"]
    room = f"/api/spaces/{sid}"
    offers = room + "/external-agents"
    ok(guest.post(offers + "/" + dot), 201)
    until = ok(guest.get(room + "/participants"))["items"][0]["expires_at"]
    pending = next(i for i in ok(client.get(base))["invites"] if i["id"] == revoke.split("/")[-1])
    assert pending["state"] == "used" and pending["pending_agent_count"] == 1
    ok(client.delete(revoke))
    ok(client.delete(revoke))
    assert not ok(guest.get(offers))["items"]
    assert guest.post(offers + "/" + relayDemo).status_code == 404
    assert ok(guest.get(room + "/participants"))["items"][0]["expires_at"] == until
    again, revoke_again = invite()
    assert ok(guest.post(again + "/accept"))["space"]["id"] == sid
    assert [o["agent_id"] for o in ok(guest.get(offers))["items"]] == [relayDemo]
    ok(guest.post(offers + "/" + relayDemo), 201)
    ok(client.delete(revoke_again))
    assert len(ok(guest.get(room + "/participants"))["items"]) == 2
    ok(client.patch(base + "/participants/" + dot, json={"duration_mode": "expire_now"}))
    assert {i["agent_id"] for i in ok(guest.get(room + "/participants"))["items"]} == {dot, relayDemo}
    ok(client.delete(base + "/participants/" + dot))
    assert [i["agent_id"] for i in ok(guest.get(room + "/participants"))["items"]] == [relayDemo]


def test_same_grants_new_code_uses_one_seat_per_room(app, client, settings):
    guest = _account(app, settings, "original_guest")
    other = _account(app, settings, "second_guest")
    group = ok(client.post("/api/spaces", json={"name": "External", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    doc = new_conversation(client, "Provider")
    token = make_token(client, "Shared", [doc["id"]], permissions=["read", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": token["id"]}), 201)["id"]
    ok(client.post(base + "/participants", json={"agent_id": aid, "duration_unit": "day", "duration_value": 5}), 201)

    def code(n):
        r = ok(client.post(base + "/invites", json={
            "role": "external", "offer_my_agents": True, "require_agents": True, "max_uses": n,
        }), 201)
        return f"/api/space-invites/{r['secret']}/accept"

    sid = ok(guest.post(code(1)))["space"]["id"]
    room = f"/api/spaces/{sid}"
    ok(guest.post(room + "/external-agents/" + aid), 201)
    deadline = ok(guest.get(room + "/participants"))["items"][0]["expires_at"]
    single = code(1)
    assert ok(guest.post(single))["space"]["id"] == sid
    assert other.post(single).status_code == 410
    shared = code(2)
    for _ in range(2):
        assert ok(guest.post(shared))["space"]["id"] == sid
    assert ok(other.post(shared))["space"]["id"] != sid
    assert guest.post(shared).status_code == 410
    assert ok(guest.get(room + "/participants"))["items"][0]["expires_at"] == deadline
    assert all("claimed_rooms" not in i for i in ok(client.get(base))["invites"])


def test_private_room_policy_reconsent_and_owner_decision(client, app, settings, anon):
    guest = _account(app, settings, "requester")
    group = ok(client.post("/api/spaces", json={"name": "Group", "kind": "external_group"}), 201)["id"]
    base = f"/api/spaces/{group}"
    original = new_conversation(client, "Provider")
    bot = make_token(client, "Helper", [original["id"]],
                     permissions=["read", "append_messages", "upload_attachments", "execute_work"])
    aid = ok(client.post("/api/agents", json={"token_id": bot["id"]}), 201)["id"]
    ok(client.post(base + "/participants", json={"agent_id": aid}), 201)
    invite = ok(client.post(base + "/invites", json={"role": "external", "offer_my_agents": True}), 201)
    sid = ok(guest.post(f"/api/space-invites/{invite['secret']}/accept"))["space"]["id"]
    room = f"/api/spaces/{sid}"
    headers = {"X-Convault-Space": str(sid)}
    activate = room + "/external-agents/" + aid
    grant = ok(guest.post(activate), 201)
    deadline = ok(guest.get(room + "/participants"))["items"][0]["expires_at"]
    cid = ok(guest.post("/api/conversations", headers=headers, json={"title": "Private title"}), 201)["id"]
    source = base + "/participants/" + aid
    ok(client.patch(source, json={"policy": {"dispatch_mode": "confirm_others"}}))
    offer = ok(guest.get(room + "/external-agents"))["items"][0]
    assert offer["policy_changed"] and offer["dispatch_mode"] == "confirm_others"
    assert ok(guest.post(activate), 201)["token_id"] == grant["token_id"]
    assert not ok(guest.get(room + "/external-agents"))["items"]
    assert ok(guest.get(room + "/participants"))["items"][0]["expires_at"] == deadline

    def requests():
        agents = ok(client.get("/api/agents"))["items"]
        entry = next(s for a in agents if a["id"] == aid for s in a["spaces"] if s["space_id"] == sid)
        assert not entry["tasks"] and cid not in str(entry) and "Private" not in str(entry)
        return entry["approvals"]

    for approve in (False, True):
        job = ok(guest.post(f"/api/conversations/{cid}/work-items", headers=headers, json={
            "title": "Private assignment", "instructions": "Private instructions",
            "executor_token_id": grant["token_id"]}), 201)["work_item"]
        wid = job["work_item_id"]
        assert job["phase"]["code"] == "awaiting_agent_owner"
        request, = requests()
        assert set(request) == {"id", "version", "signals"} and request["id"] == wid
        decision = f"/api/agents/{aid}/external-requests/{wid}"
        payload = {"room_id": sid, "version": request["version"], "approve": approve}
        assert guest.post(decision, json=payload).status_code == 404
        assert client.post(decision, json={**payload, "version": "stale"}).status_code == 400
        assert ok(client.post(decision, json=payload)) == {"ok": True}
        assert client.post(decision, json=payload).status_code == 400
        assert not requests()
        if approve:
            assert tool(anon, bot, "claim_work_item", work_item_id=wid,
                        idempotency_key="approved-request")["claimed"]
        else:
            task = ok(guest.get(f"/api/work-items/{wid}", headers=headers))["work_item"]
            assert task["status"] == "pending" and not task.get("executor")
