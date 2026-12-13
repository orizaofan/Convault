"""The 私密 boundary on every protected path (2026-11-10 release review).

A broad token ("all but private") and a legacy token lose a conversation the moment it is marked private:
reader paths, search, attachment and export links issued before, exports made before. An explicitly
retained grant keeps working. Nothing automated (task assignment, the Steward) grants a private
conversation to a token that was not granted it by hand; a withdrawn executor cannot claim its task.
"""

from __future__ import annotations

from .conftest import make_token, new_conversation
from .test_recorder import RECORDER, tool
from .test_scopes import bearer, reader_paths, rel, seed_two
from .test_search import s
from .test_steward import configure
from .test_work import EXECUTOR, INTAKE


def private(client, cid, on=True, withdraw=()):
    r = client.put(f"/api/conversations/{cid}/private", json={"private": on, "withdraw_token_ids": list(withdraw)})
    assert r.status_code == 200, r.text


def broad(client, name, permissions=None):
    body = {"name": name, "conversation_ids": [], "scope": "all_but_private"}
    if permissions:
        body["permissions"] = permissions
    r = client.post("/api/tokens", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def test_reader_paths_links_exports_and_search_close_together(client, anon, worker):
    d = seed_two(client, worker)
    secret = d["other"]
    wide, legacy = broad(client, "全部"), make_token(client, "旧版")
    kept = make_token(client, "保留授权", [secret["conv"]["id"]])
    issued = {}
    for name, t in (("wide", wide), ("legacy", legacy), ("kept", kept)):
        h = bearer(t)
        for method, path in reader_paths(secret):
            assert anon.request(method, path, headers=h).status_code in (200, 201, 202), (name, method, path)
        issued[name] = (anon.post(f"/api/attachments/{secret['att']['id']}/download-url", headers=h).json()["url"],
                        anon.get(f"/api/exports/{secret['export_id']}", headers=h).json()["download"]["url"])
        assert all(anon.get(rel(u)).status_code == 200 for u in issued[name])
        assert s(anon, "保密的项目", headers=h)["items"], name
    private(client, secret["conv"]["id"])
    for name, t in (("wide", wide), ("legacy", legacy)):
        h = bearer(t)
        for method, path in reader_paths(secret):  # the export made before is closed too
            assert anon.request(method, path, headers=h).status_code == 404, (name, method, path)
        for u in issued[name]:  # links issued before
            assert anon.get(rel(u)).status_code == 401, (name, u)
        assert not [i for i in s(anon, "保密的项目", headers=h)["items"] if i["conversation_id"] == secret["conv"]["id"]]
        assert not tool(anon, t, "search_content", query="保密的项目")["items"]
        assert "not found" in tool(anon, t, "get_messages", conversation_id=secret["conv"]["id"])["error"]
        # The other conversation is untouched.
        assert anon.get(f"/api/conversations/{d['mine']['conv']['id']}", headers=h).status_code == 200
    h = bearer(kept)  # an explicit grant kept on purpose keeps working
    for method, path in reader_paths(secret):
        assert anon.request(method, path, headers=h).status_code in (200, 201, 202), (method, path)
    assert all(anon.get(rel(u)).status_code == 200 for u in issued["kept"])
    # Withdrawing applies on the next request, links included.
    assert client.delete(f"/api/tokens/{kept['id']}/conversations/{secret['conv']['id']}").status_code == 200
    assert anon.get(f"/api/conversations/{secret['conv']['id']}", headers=h).status_code == 404
    assert all(anon.get(rel(u)).status_code == 401 for u in issued["kept"])


def test_task_assignment_never_grants_a_private_conversation(client, anon):
    intake = make_token(client, "接收端", [], permissions=INTAKE)
    c = tool(anon, intake, "create_conversation", title="私密任务", idempotency_key="pb-conv-01")["conversation_id"]
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    wide_ex = broad(client, "全部执行端", permissions=EXECUTOR)
    private(client, c)  # intake keeps its own explicit grant (it created the conversation)
    # An agent cannot hand the private conversation to an executor through a task.
    for executor in (ex, wide_ex):
        r = tool(anon, intake, "create_work_item", conversation_id=c, title="整理", instructions="合成任务",
                 executor=executor["id"], idempotency_key=f"pb-wi-{executor['id'][-6:]}")
        assert "private" in r["error"], r
    # Nor can the web user by assigning: grant first, by hand.
    r = client.post(f"/api/conversations/{c}/work-items", json={"title": "整理", "instructions": "合成任务",
                                                               "executor_token_id": ex["id"]})
    assert r.status_code == 403 and "private" in r.text, r.text
    for t in (ex, wide_ex):
        assert anon.get(f"/api/conversations/{c}", headers=bearer(t)).status_code == 404
    # Granted by hand, assignment works; withdrawn, the executor cannot claim.
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [c]}).status_code == 200
    r = client.post(f"/api/conversations/{c}/work-items", json={"title": "整理", "instructions": "合成任务",
                                                               "executor_token_id": ex["id"]})
    assert r.status_code in (200, 201), r.text
    wid = r.json()["work_item"]["work_item_id"]
    private(client, c, withdraw=[ex["id"]])
    r = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="pb-claim-01")
    assert "not found" in r.get("error", ""), r
    assert not [w for w in tool(anon, ex, "list_work_items").get("items", []) if w.get("work_item_id") == wid]


def test_steward_is_not_granted_a_private_conversation(client):
    a, b = new_conversation(client, "普通"), new_conversation(client, "私密的")
    ex = make_token(client, "管家执行端", [], permissions=EXECUTOR)
    private(client, b["id"])
    r = client.put("/api/steward", json={"executor_token_id": ex["id"], "conversation_ids": [a["id"], b["id"]],
                                         "interval_minutes": 60, "actions": {}, "preferences": "", "paused": False})
    assert r.status_code == 400 and "私密" in r.text, r.text
    tok = next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == ex["id"])
    assert tok["conversations"] == []  # nothing granted by the refused attempt
    configure(client, ex, [a["id"]])  # without the private one it works
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [b["id"]]}).status_code == 200
    configure(client, ex, [a["id"], b["id"]])  # granted by hand first, it may be included
