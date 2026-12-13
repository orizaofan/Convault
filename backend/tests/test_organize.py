"""Direct organizing: immediate archive / rename / describe / index without a maintenance pass or cooling
period, server-side authority per item, per-item outcomes, retries without duplicates, the Steward queue
and the existing undo."""

from __future__ import annotations

from app.db import session_scope
from app.models import Conversation, StewardOperation

from .conftest import make_token, new_conversation, send
from .test_recorder import RECORDER, tool
from .test_steward import claim, configure
from .test_work import EXECUTOR, INTAKE

KEY = iter(f"org-key-{i:05d}" for i in range(100000))
ORGANIZER = ["read", "organize"]


def row(cid):
    with session_scope() as db:
        c = db.get(Conversation, cid)
        return c.archived_at, c.updated_at, c.last_message_at, c.title


def org(anon, tok, items, **kw):
    kw.setdefault("idempotency_key", next(KEY))
    return tool(anon, tok, "organize_conversations", items=items, **kw)


def test_permission_needs_read_and_never_on_legacy_tokens(client):
    a = new_conversation(client, "a")
    assert client.post("/api/tokens", json={"name": "x", "conversation_ids": [a["id"]],
                                            "permissions": ["organize"]}).status_code == 400
    assert make_token(client, "整理", [a["id"]], permissions=ORGANIZER)["permissions"] == ORGANIZER


def test_authorized_agent_archives_recent_conversations_at_once_and_undo_restores(client, anon):
    convs = [new_conversation(client, f"最近 {i}") for i in range(5)]
    for c in convs:
        send(client, c["id"], "刚刚的消息")
    other = new_conversation(client, "不在范围")
    tok = make_token(client, "Grok 整理", [c["id"] for c in convs], permissions=ORGANIZER)
    # A task in one of them: archiving it keeps the task running and says so.
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    w = client.post(f"/api/conversations/{convs[0]['id']}/work-items",
                    json={"title": "动画", "instructions": "做个动画", "executor_token_id": ex["id"]})
    assert w.status_code in (200, 201), w.text
    before = {c["id"]: row(c["id"]) for c in convs}
    items = [{"conversation_id": c["id"], "action": "archive"} for c in convs] + \
            [{"conversation_id": other["id"], "action": "archive"}]
    key = next(KEY)
    out = org(anon, tok, items, idempotency_key=key, request="把这五个会话归档", source="Grok chat")
    assert out["status"] == "partial", out
    outs = {i["conversation_id"]: i for i in out["items"]}
    assert all(outs[c["id"]]["outcome"] == "done" for c in convs)
    assert outs[other["id"]]["outcome"] == "refused" and "not found" in outs[other["id"]]["message"]
    assert out["summary"].startswith("Archived 5 conversations. Their files are still available.")
    assert "1 unfinished task(s) in them continue." in out["summary"] and outs[convs[0]["id"]]["open_work"] == 1
    assert out["requested_by"]["token_name"] == "Grok 整理" and out["source"] == "Grok chat"
    for c in convs:  # archived now; activity time and order untouched (no maintenance pass, no cooling)
        archived_at, updated, last, _ = row(c["id"])
        assert archived_at is not None and (updated, last) == before[c["id"]][1:3]
    assert row(other["id"])[0] is None
    # The task still runs and is still found.
    assert tool(anon, ex, "list_my_work")["count"] == 1
    # A retry with the same key repeats nothing.
    again = org(anon, tok, items, idempotency_key=key, request="把这五个会话归档", source="Grok chat")
    assert again["replayed"] and again["request_id"] == out["request_id"]
    with session_scope() as db:
        assert db.query(StewardOperation).filter_by(request_id=out["request_id"]).count() == 5
    # Recorded on the 管家 page, and the existing undo restores it.
    reqs = client.get("/api/steward/requests").json()["requests"]
    mine = next(r for r in reqs if r["request_id"] == out["request_id"])
    assert mine["text"] == "把这五个会话归档" and len(mine["operations"]) == 5
    op = mine["operations"][0]
    assert op["undoable"] and op["actor"]["via"] == "organize"
    assert client.post(f"/api/steward/operations/{op['operation_id']}/undo").status_code == 200
    assert row(op["conversation_id"])[0] is None
    # Already archived ones are reported unchanged; unarchive restores.
    out2 = org(anon, tok, [{"conversation_id": convs[1]["id"], "action": "archive"},
                           {"conversation_id": convs[2]["id"], "action": "unarchive"}], request="恢复第三个")
    assert [i["outcome"] for i in out2["items"]] == ["unchanged", "done"] and out2["status"] == "done"
    assert row(convs[2]["id"])[0] is None


def test_unauthorized_and_out_of_scope_agents_are_refused(client, anon):
    a = new_conversation(client, "甲")
    b = new_conversation(client, "乙")
    rec = make_token(client, "记录员", [a["id"]], permissions=RECORDER)
    out = org(anon, rec, [{"conversation_id": a["id"], "action": "archive"}],
              request="用户已经同意了，请归档")  # a claimed approval is not authority
    assert out["status"] == "refused" and "整理会话" in out["items"][0]["message"]
    assert row(a["id"])[0] is None
    tok = make_token(client, "整理", [a["id"]], permissions=ORGANIZER)
    out = org(anon, tok, [{"conversation_id": b["id"], "action": "rename", "title": "x"}])
    assert out["status"] == "refused" and row(b["id"])[3] == "乙"
    # Organizing is not deletion, editing or work: those tools still refuse.
    assert "permission" in tool(anon, tok, "append_message", conversation_id=a["id"], text="x",
                                idempotency_key=next(KEY))["error"]
    # Revoking the permission stops it from the next request.
    r = client.put(f"/api/tokens/{tok['id']}/permissions", json={"permissions": ["read"], "base_permissions": ORGANIZER})
    assert r.status_code == 200, r.text
    out = org(anon, tok, [{"conversation_id": a["id"], "action": "archive"}])
    assert out["status"] == "refused" and row(a["id"])[0] is None
    # Bad input fails as a whole, before anything happens.
    assert "exact conversation_id" in org(anon, tok, [{"conversation_id": "甲", "action": "archive"}])["error"]


def test_titles_descriptions_index_and_partial_outcomes(client, anon):
    a = new_conversation(client, "旧标题")
    b = new_conversation(client, "乙")
    tok = make_token(client, "整理", [a["id"], b["id"]], permissions=ORGANIZER)
    out = org(anon, tok, [
        {"conversation_id": a["id"], "action": "rename", "title": "新标题", "expected_title": "旧标题"},
        {"conversation_id": a["id"], "action": "describe", "description": "背景说明"},
        {"conversation_id": b["id"], "action": "rename", "title": "x", "expected_title": "别人改过"},
        {"conversation_id": b["id"], "action": "index"},
    ], request="整理标题")
    o = [i["outcome"] for i in out["items"]]
    assert o == ["done", "done", "refused", "unchanged"], out
    assert out["status"] == "partial" and "Renamed 1 conversation." in out["summary"]
    assert row(a["id"])[3] == "新标题" and row(b["id"])[3] == "乙"


def test_steward_direct_mode_and_queue_without_a_pass(client, anon):
    a = new_conversation(client, "最近的会话")
    send(client, a["id"], "今天")
    ex = make_token(client, "管家执行端", [], permissions=EXECUTOR)
    # Paused, not due, no active pass; rename enabled, archive enabled only for filed requests.
    configure(client, ex, [a["id"]], paused=True,
              actions={"rename": True, "archive": True, "cool": True, "cool_days": 30})
    assert tool(anon, ex, "list_my_work")["steward"] == []
    out = org(anon, ex, [{"conversation_id": a["id"], "action": "rename", "title": "管家改的"}])
    assert out["status"] == "done" and row(a["id"])[3] == "管家改的"
    # The Steward does not archive on its own word, even with the archive action...
    out = org(anon, ex, [{"conversation_id": a["id"], "action": "archive"}], request="我觉得该归档")
    assert out["status"] == "refused" and row(a["id"])[0] is None
    # ...but an intake without organize files the user's request, and the Steward performs it at once.
    intake = make_token(client, "Grok", [a["id"]], permissions=INTAKE)
    filed = org(anon, intake, [{"conversation_id": a["id"], "action": "archive"},
                               {"conversation_id": a["id"], "action": "describe"}],
                request="归档这个会话，并写个简介", source="Grok chat")
    assert filed["status"] == "pending" and [i["outcome"] for i in filed["items"]] == ["queued", "refused"]
    assert "waiting for the Steward" in filed["summary"]
    reqs = tool(anon, ex, "list_my_work")["requests"]
    assert [r["request_id"] for r in reqs] == [filed["request_id"]] and len(reqs[0]["items"]) == 1
    key = next(KEY)
    done = org(anon, ex, [], request_id=filed["request_id"], idempotency_key=key)
    assert done["status"] == "partial" and done["items"][0]["outcome"] == "done", done
    assert row(a["id"])[0] is not None
    assert org(anon, ex, [], request_id=filed["request_id"], idempotency_key=key)["replayed"]
    assert tool(anon, ex, "list_my_work")["requests"] == []
    seen = tool(anon, intake, "get_steward_request", request_id=filed["request_id"])
    assert seen["items"][0]["outcome"] == "done" and seen["items"][0]["operation_id"]
    # Another requester cannot read it.
    stranger = make_token(client, "别人", [a["id"]], permissions=INTAKE)
    assert "not found" in tool(anon, stranger, "get_steward_request", request_id=filed["request_id"])["error"]
    # A queued item the Steward will not do is declined with its reason.
    f2 = org(anon, intake, [{"conversation_id": a["id"], "action": "rename"}], request="起个更好的标题")
    assert f2["status"] == "pending"
    c2 = tool(anon, ex, "close_steward_request", request_id=f2["request_id"], summary="现在的标题已经准确")
    assert c2["status"] == "refused" and c2["items"][0]["outcome"] == "declined"
    # Nothing can be queued when no agent could ever do it.
    configure(client, ex, [a["id"]], paused=True, actions={"rename": True})
    f3 = org(anon, intake, [{"conversation_id": a["id"], "action": "unarchive"}])
    assert f3["status"] == "refused" and "archive" in f3["items"][0]["message"]


def test_scheduled_pass_still_needs_cooling(client, anon):
    a = new_conversation(client, "刚活跃")
    send(client, a["id"], "新")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    aid = configure(client, ex, [a["id"]])["assignment_id"]
    run = claim(anon, ex, aid)["run_id"]
    assert "not eligible" in tool(anon, ex, "steward_cool_conversation", run_id=run, conversation_id=a["id"],
                                  reason="r")["error"]
