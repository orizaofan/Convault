"""Ordinary conversation context, agent reads and private member notices."""
from .conftest import make_token, new_conversation, provision_user, send
from .test_recorder import tool
from .test_spaces import _login_user, _space_headers
from .test_work import EXECUTOR


def test_chat_sources_survive_retry_and_follow_edits(client, anon):
    cid = new_conversation(client, "Reconciliation")["id"]
    path = f"/api/conversations/{cid}/messages"
    first, second, third = [send(client, cid, text)["id"] for text in ("sheet", "audit", "total")]
    other = send(client, new_conversation(client, "private")["id"], "outside")["id"]
    post = dict(text="Why?", reply_to_message_id=third, reference_message_ids=[second, first, third],
                client_message_id="question")
    for fields in (dict(reference_message_ids=[other]), dict(reply_to_message_id=None), dict(mention_user_ids=[1])):
        assert client.post(path, json=post | fields).status_code == 400
    assert client.post(path, json=post | dict(reference_message_ids=[second] * 20)).status_code == 422
    result = client.post(path, json=post)
    assert result.status_code == 201
    assert result.json()["reply_to"]["message_id"] == third
    token = make_token(client, "Audit", [cid], permissions=EXECUTOR)
    for row in (result.json(), client.get(path).json()["items"][-1],
                tool(anon, token, "get_messages", conversation_id=cid)["items"][-1]):
        assert [q["message_id"] for q in row["quoted"]] == [third, second, first]
        assert row["work"] is None
    assert client.patch(f"/api/messages/{second}", json={"base_revision": 0, "text": "updated"}).is_success
    assert client.delete(f"/api/messages/{first}").is_success
    retry = client.post(path, json=post)
    assert retry.status_code == 200 and retry.json()["id"] == result.json()["id"]
    for row in (retry.json(), tool(anon, token, "get_messages", conversation_id=cid)["items"][-1]):
        assert row["quoted"][1]["edited_at"] and row["quoted"][1]["excerpt"] == "updated"
        assert row["quoted"][2] == {"message_id": first, "deleted": True}
    assert client.post(path, json=post | dict(client_message_id="new")).status_code == 400


def test_shared_mentions_are_explicit_per_message_and_per_recipient(app, client, settings):
    uid, vid, outsider = [provision_user(settings.database_url, name, "member-pass-1234")["id"]
                          for name in ("lin", "finance", "outsider")]
    sid = client.post("/api/spaces", json={"name": "Team"}).json()["id"]
    members = f"/api/spaces/{sid}/members"
    for name, role in (("lin", "member"), ("finance", "viewer")):
        assert client.post(members, json=dict(username=name, role=role)).is_success
    roster = client.get(f"/api/spaces/{sid}?members_only=true").json()
    assert set(roster) == {"members"} and len(roster["members"]) == 3
    owner = _space_headers(client, sid)
    cid = client.post("/api/conversations", json={"title": "Review"}, headers=owner).json()["id"]
    path = f"/api/conversations/{cid}/messages"

    def post(**kw):
        return client.post(path, headers=owner, json={"text": "@lin", **kw})

    def notice(actor):
        return actor.get("/api/conversations?include_mentions=true", headers=_space_headers(actor, sid)).json()["mention"]

    def seen(actor, mid):
        assert actor.post(f"/api/messages/{mid}/mention-seen", headers=_space_headers(actor, sid)).is_success

    with _login_user(app, "lin") as lin, _login_user(app, "finance") as viewer:
        assert post().is_success and notice(lin) is None
        for ids in ([1], [uid, outsider]):
            assert post(mention_user_ids=ids).status_code == 400
        request = dict(mention_user_ids=[uid, vid, uid], client_message_id="one")
        msg = post(**request).json()
        assert msg["work"] is None and msg["mention_token_ids"] == []
        assert [m["username"] for m in msg["mentioned_members"]] == ["lin", "finance"]
        assert post(**request).status_code == 200
        assert notice(client) is None and notice(viewer)["id"] == msg["id"]
        second = post(mention_user_ids=[uid]).json()
        assert notice(lin)["count"] == 2
        seen(client, msg["id"])
        assert notice(lin)["id"] == msg["id"]
        seen(lin, msg["id"])
        seen(lin, msg["id"])
        assert notice(lin)["id"] == second["id"]
        assert notice(viewer)["count"] == 1
        items = viewer.get(path, headers=_space_headers(viewer, sid)).json()["items"]
        assert [m["id"] for m in items if m.get("mention_pending")] == [msg["id"]]
        seen(viewer, msg["id"])
        assert notice(viewer) is None
        assert post(**request).status_code == 200 and notice(viewer) is None
        assert client.delete(f"/api/messages/{second['id']}", headers=owner).is_success
        assert notice(lin) is None
        assert client.delete(f"{members}/{uid}").is_success
        assert post(mention_user_ids=[uid]).status_code == 400


def test_two_agents_and_a_member_with_the_same_name(client, anon, app, settings):
    from .test_agent_collaboration import PERMS, setup, task

    first, _, sid, cid, headers, grant = setup(client)
    uid = provision_user(settings.database_url, "lin", "member-pass-1234")["id"]
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "lin"}).is_success
    second = make_token(client, "lin", [new_conversation(client, "Personal 2")["id"]], permissions=PERMS)
    aid = client.post("/api/agents", json={"token_id": second["id"]}).json()["id"]
    shadow = client.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}).json()["token_id"]
    path = f"/api/conversations/{cid}"
    access = client.get(path + "/agent-access", headers=headers).json()["tokens"]
    assert next(t for t in access if t["id"] == shadow)["owner_user_id"] == 1

    def inbox(token):
        return tool(anon, token, "list_agent_inbox", space_id=sid)["items"]

    def post(text, **kwargs):
        r = client.post(path + "/messages", headers=headers, json={"text": text, **kwargs})
        assert r.status_code == 201, r.text
        return r.json()

    original = post("original sheet")
    review = tool(anon, second, "append_message", conversation_id=cid, text="review", idempotency_key="review-second")
    assert "message_id" in review, review
    client.put(f"/api/agents/{aid}/follows", json={"space_id": sid, "conversation_id": cid, "enabled": False})
    total = post("total")
    sources = [original["id"], total["id"], review["message_id"]]
    post("please check", mention_user_ids=[uid], reply_to_message_id=sources[0], reference_message_ids=sources[1:])
    assert inbox(first) == inbox(second) == []
    for agent in (first, second):
        row = tool(anon, agent, "get_messages", conversation_id=cid)["items"][-1]
        assert [q["message_id"] for q in row["quoted"]] == sources
        assert "mention_pending" not in row
    post("FYI", mention_token_ids=[shadow])
    assert inbox(first) == [] and [m["kind"] for m in inbox(second)] == ["mention"]
    assert client.get(path + "/work-items", headers=headers).json()["items"] == []
    task(client, cid, grant["token_id"], headers)
    assert len(client.get(path + "/work-items", headers=headers).json()["items"]) == 1
    with _login_user(app, "lin") as lin:
        notice = lin.get("/api/conversations?include_mentions=true", headers=_space_headers(lin, sid)).json()["mention"]
        assert notice["count"] == 1 and notice["seq"] == 4
