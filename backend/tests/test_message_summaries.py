"""Steward message summaries: on-demand user requests, automatic long-message discovery during
passes, optimistic revision locking, edit invalidation, quiet updates, undo, and scope enforcement."""

from __future__ import annotations

from app.db import session_scope
from app.models import Conversation

from .conftest import make_token, new_conversation, send
from .test_recorder import tool
from .test_steward import claim, configure, finish
from .test_work import EXECUTOR


def _last_activity(cid: str):
    with session_scope() as db:
        c = db.get(Conversation, cid)
        return c.last_message_at, c.updated_at


def test_on_demand_summary_without_auto_action_and_undo(client, anon):
    conv = new_conversation(client, "长消息测试")
    other = new_conversation(client, "范围外会话")
    msg = send(client, conv["id"], "这是一段中等长度的讨论内容，包含结论和后续动作。")
    other_msg = send(client, other["id"], "范围外内容" * 200)

    # No steward configured yet -> clear 400
    assert client.post(f"/api/messages/{msg['id']}/summarize").status_code == 400

    ex = make_token(client, "书记员", [], permissions=EXECUTOR)
    outsider = make_token(client, "旁观者", [conv["id"]], permissions=EXECUTOR)
    # Configure Steward WITHOUT automatic `summarize` enabled
    aid = configure(client, ex, [conv["id"]], actions={"index": True, "rename": False, "describe": False,
                                                       "summarize": False, "cool": False, "propose": False})["assignment_id"]
    run_id = claim(anon, ex, aid)["run_id"]
    finish(anon, ex, run_id)

    # Without user request and without actions.summarize, Steward is refused
    denied = tool(anon, ex, "steward_summarize_message", message_id=msg["id"],
                  summary="未经允许的摘要", expected_text_revision=0)
    assert "error" in denied and "not enabled" in denied["error"]

    # Out-of-scope non-private conversation returns structured 409 so UI can prompt 1-click include
    oos = client.post(f"/api/messages/{other_msg['id']}/summarize")
    assert oos.status_code == 409 and oos.json()["detail"]["code"] == "steward_out_of_scope"

    # With include_conversation=true it adds the conversation to Steward scope and succeeds!
    inc = client.post(f"/api/messages/{other_msg['id']}/summarize?include_conversation=true")
    assert inc.status_code == 200 and inc.json()["summary_requested_at"] is not None
    # Clear that extra request so the rest of the test inspects only `msg`
    client.delete(f"/api/messages/{other_msg['id']}/summary")

    # User clicks "让管家总结"
    before_activity = _last_activity(conv["id"])
    r = client.post(f"/api/messages/{msg['id']}/summarize")
    assert r.status_code == 200, r.text
    assert r.json()["summary_requested_at"] is not None
    assert r.json()["summary"] is None

    # Steward immediately sees the requested message in list_my_work
    mine = tool(anon, ex, "list_my_work")
    assert len(mine["steward"]) == 1
    reqs = mine["steward"][0]["summary_requests"]
    assert len(reqs) == 1 and reqs[0]["message_id"] == msg["id"] and reqs[0]["text_revision"] == 0

    # Non-steward token cannot summarize
    assert "error" in tool(anon, outsider, "steward_summarize_message", message_id=msg["id"],
                           summary="冒充摘要", expected_text_revision=0)

    # Credentials/download links in summary are rejected
    bad = tool(anon, ex, "steward_summarize_message", message_id=msg["id"],
               summary="参见 https://x.test/dl/abcdef123456", expected_text_revision=0)
    assert "error" in bad and "credentials" in bad["error"]

    # Wrong expected_text_revision rejected
    stale = tool(anon, ex, "steward_summarize_message", message_id=msg["id"],
                 summary="摘要", expected_text_revision=99)
    assert "error" in stale and "edited" in stale["error"]

    # Steward summarizes directly (without even needing run_id)
    res = tool(anon, ex, "steward_summarize_message", message_id=msg["id"],
               summary="核心结论：明确了后续动作与分工。", expected_text_revision=0)
    assert res["summarized"] is True
    op_id = res["operation"]["operation_id"]
    assert res["operation"]["undoable"] is True

    # Quiet maintenance: conversation activity time untouched; original text untouched
    assert _last_activity(conv["id"]) == before_activity
    fetched = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"][0]
    assert fetched["text"] == msg["text"]
    assert fetched["summary"]["text"] == "核心结论：明确了后续动作与分工。"
    assert fetched["summary"]["by_name"] == "书记员"
    assert fetched["summary_requested_at"] is None

    # Undo reverses the summary cleanly
    u = client.post(f"/api/steward/operations/{op_id}/undo")
    assert u.status_code == 200, u.text
    after_undo = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"][0]
    assert after_undo["summary"] is None


def test_auto_long_message_candidates_edit_invalidation_and_clear(client, anon):
    conv = new_conversation(client, "自动摘要")
    short_msg = send(client, conv["id"], "简短消息")
    long_msg = send(client, conv["id"], "这是一条很长的系统诊断日志。\n" * 80)  # > 800 chars

    ex = make_token(client, "自动管家", [], permissions=EXECUTOR)
    aid = configure(client, ex, [conv["id"]], actions={"index": False, "rename": False, "describe": False,
                                                       "summarize": True, "cool": False, "propose": False})["assignment_id"]
    b = claim(anon, ex, aid)
    cands = b["summarize_candidates"]
    assert any(c["message_id"] == long_msg["id"] and not c["requested"] for c in cands)
    assert all(c["message_id"] != short_msg["id"] for c in cands)

    res = tool(anon, ex, "steward_summarize_message", run_id=b["run_id"], message_id=long_msg["id"],
               summary="诊断日志汇总：无严重异常，共 80 行重复心跳。", expected_text_revision=0)
    assert res["summarized"] is True
    finish(anon, ex, b["run_id"], summary="已为 1 条长消息生成摘要。")

    # Editing the original message invalidates the old summary automatically
    ed = client.patch(f"/api/messages/{long_msg['id']}", json={"text": "已人工精简为新的结论。", "base_revision": 0})
    assert ed.status_code == 200, ed.text
    assert ed.json()["text_revision"] == 1
    assert ed.json()["summary"] is None

    # User can also request + cancel/clear manually
    req = client.post(f"/api/messages/{long_msg['id']}/summarize")
    assert req.status_code == 200 and req.json()["summary_requested_at"] is not None
    clr = client.delete(f"/api/messages/{long_msg['id']}/summary")
    assert clr.status_code == 200 and clr.json()["summary_requested_at"] is None and clr.json()["summary"] is None

    # Steward all_but_private automatically covers newly created non-private conversations
    tok_broad = make_token(client, "广域管家", [], permissions=EXECUTOR, scope="all_but_private")
    configure(client, tok_broad, [], all_but_private=True, actions={"index": False, "rename": False, "describe": False,
                                                                    "summarize": True, "cool": False, "propose": False})
    fresh_conv = new_conversation(client, "新建非私密会话")
    fresh_msg = send(client, fresh_conv["id"], "自动纳入范围的新消息")
    r_fresh = client.post(f"/api/messages/{fresh_msg['id']}/summarize")
    assert r_fresh.status_code == 200, r_fresh.text
    assert r_fresh.json()["summary_requested_at"] is not None
