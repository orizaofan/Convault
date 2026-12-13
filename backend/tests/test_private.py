"""私密会话 and the "all but private" token scope (2026-11-10).

- A token created with scope "all_but_private" reaches every conversation that is not private,
  including ones created later, for reading and (with the permission) writing.
- Private conversations are reached only by explicit grants; legacy tokens lose them too.
- Marking private can withdraw chosen explicit grants; existing tokens keep "selected" until switched.
"""

from __future__ import annotations

from app.db import session_scope
from app.models import ApiToken

from .conftest import make_token, new_conversation
from .test_handoff import overview, scope, snapshot
from .test_recorder import RECORDER, tool
from .test_scopes import bearer


def broad(client, name="全部", permissions=None, conversation_ids=None):
    body = {"name": name, "conversation_ids": conversation_ids or [], "scope": "all_but_private"}
    if permissions:
        body["permissions"] = permissions
    r = client.post("/api/tokens", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def private(client, cid, on=True, withdraw=()):
    r = client.put(f"/api/conversations/{cid}/private", json={"private": on, "withdraw_token_ids": list(withdraw)})
    assert r.status_code == 200, r.text
    return r.json()


def test_all_but_private_reaches_new_and_old_but_not_private(client, anon):
    old = new_conversation(client, "以前的")
    t = broad(client)
    assert t["all_but_private"] and t["conversations"] == []
    later = new_conversation(client, "以后的")
    for c in (old, later):
        assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(t)).status_code == 200
    listed = {c["id"] for c in anon.get("/api/conversations", headers=bearer(t)).json()["items"]}
    assert {old["id"], later["id"]} <= listed
    assert private(client, later["id"])["private"] is True
    assert anon.get(f"/api/conversations/{later['id']}", headers=bearer(t)).status_code == 404
    assert later["id"] not in {c["id"] for c in anon.get("/api/conversations", headers=bearer(t)).json()["items"]}
    assert "not shared" in tool(anon, t, "get_conversation", conversation_id=later["id"])["error"]
    # The panel: reachable through the scope, not removable; private: grantable one by one.
    ov = overview(client, old["id"])[t["id"]]
    assert ov["has_access"] and ov["via"] == "all_but_private" and not ov["removable"]
    ov = overview(client, later["id"])[t["id"]]
    assert not ov["has_access"] and ov["grantable"]
    assert client.put(f"/api/tokens/{t['id']}/conversations/{later['id']}").status_code == 200
    assert anon.get(f"/api/conversations/{later['id']}", headers=bearer(t)).status_code == 200
    assert overview(client, later["id"])[t["id"]]["via"] == "explicit"
    private(client, later["id"], on=False)


def test_writer_with_all_but_private_writes_only_where_it_reaches(client, anon):
    open_c, priv = new_conversation(client, "公开的"), new_conversation(client, "私密的")
    private(client, priv["id"])
    w = broad(client, "书记员", permissions=RECORDER)
    ok = tool(anon, w, "append_message", conversation_id=open_c["id"], text="写入", idempotency_key="k-priv-1")
    assert ok.get("message_id"), ok
    err = tool(anon, w, "append_message", conversation_id=priv["id"], text="不该写入", idempotency_key="k-priv-2")
    assert "not found" in err["error"]


def test_legacy_tokens_lose_private_conversations(client, anon):
    c = new_conversation(client, "旧版令牌看得到吗")
    legacy = make_token(client, "旧版")
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(legacy)).status_code == 200
    private(client, c["id"])
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(legacy)).status_code == 404
    assert overview(client, c["id"])[legacy["id"]]["has_access"] is False


def test_existing_selected_tokens_unchanged_until_switched(client, anon):
    keep, other = new_conversation(client, "授权的"), new_conversation(client, "没授权的")
    t = make_token(client, "旧的限定令牌", [keep["id"]], permissions=RECORDER)
    assert t["all_but_private"] is False  # the API default stays "selected"
    assert anon.get(f"/api/conversations/{other['id']}", headers=bearer(t)).status_code == 404
    before = snapshot(t)
    r = client.put(f"/api/tokens/{t['id']}/scope-mode", json={"all_but_private": True})
    assert r.status_code == 200 and r.json()["all_but_private"] and snapshot(t) == before
    assert anon.get(f"/api/conversations/{other['id']}", headers=bearer(t)).status_code == 200
    assert scope(client, t) == {keep["id"]}  # explicit grants kept as they were
    client.put(f"/api/tokens/{t['id']}/scope-mode", json={"all_but_private": False})
    assert anon.get(f"/api/conversations/{other['id']}", headers=bearer(t)).status_code == 404
    legacy = make_token(client, "旧版")
    assert client.put(f"/api/tokens/{legacy['id']}/scope-mode", json={"all_but_private": True}).status_code == 400
    # A read-only token with no grants cannot fall back to "selected" with nothing selected.
    r2 = make_token(client, "只读2", [keep["id"]])
    client.put(f"/api/tokens/{r2['id']}/scope-mode", json={"all_but_private": True})
    client.put(f"/api/tokens/{r2['id']}/conversations", json={"conversation_ids": []})
    assert client.put(f"/api/tokens/{r2['id']}/scope-mode", json={"all_but_private": False}).status_code == 400


def test_marking_private_withdraws_chosen_grants_only(client, anon):
    c = new_conversation(client, "将设为私密")
    a = make_token(client, "甲", [c["id"]])
    b = make_token(client, "乙", [c["id"]])
    r = private(client, c["id"], withdraw=[a["id"]])
    assert r["withdrawn"] == [a["id"]]
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(a)).status_code == 404
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(b)).status_code == 200
    with session_scope() as db:
        assert db.get(ApiToken, a["id"]).revoked_at is None  # the token itself stays valid


def test_private_and_scope_mode_need_the_web_admin(client, anon):
    c = new_conversation(client, "x")
    t = broad(client)
    for method, path, body in [("PUT", f"/api/conversations/{c['id']}/private", {"private": True}),
                               ("PUT", f"/api/tokens/{t['id']}/scope-mode", {"all_but_private": False})]:
        assert anon.request(method, path, json=body).status_code in (401, 403)
        assert anon.request(method, path, json=body, headers=bearer(t)).status_code in (401, 403)
    assert client.get(f"/api/conversations/{c['id']}").json()["private"] is False
