"""Work items: intake -> assigned executor -> claim -> progress/inputs -> result -> continue; and the refusals."""

from __future__ import annotations

import hashlib

from app import clock as clock_mod
from app.db import session_scope
from app.models import Conversation

from .conftest import make_token, new_conversation, send
from .test_recorder import RECORDER, tool, upload_file

INTAKE = [*RECORDER, "manage_work"]
EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"]


def setup(client, anon, *, executor_name="Codex 笔记本"):
    intake = make_token(client, "Grok Bot", [], permissions=INTAKE)
    ex = make_token(client, executor_name, [], permissions=EXECUTOR)
    c = tool(anon, intake, "create_conversation", title="季度报告", idempotency_key="conv-key-01")
    data = b"%PDF-1.4 synthetic quarterly figures\n"
    uid, _ = upload_file(anon, intake, c["conversation_id"], "figures.pdf", data, "up-key-0001")
    note = tool(anon, intake, "append_message", conversation_id=c["conversation_id"], text="三季度数据，来自财务",
                attachment_upload_ids=[uid], idempotency_key="msg-key-0001", author_label="Grok",
                original_source={"author": "财务部 王女士", "origin": "微信转发", "original_time": "2026-11-06T09:30:00+08:00"})
    assert note["saved"], note
    return intake, ex, c["conversation_id"], note, data


def updated_at(cid):
    with session_scope() as db:
        return db.get(Conversation, cid).updated_at


def test_permissions_are_explicit(client, anon):
    c = new_conversation(client, "权限")
    r = client.post("/api/tokens", json={"name": "x", "conversation_ids": [], "permissions": ["execute_work"]})
    assert r.status_code == 422 or r.status_code == 400, r.text  # execute_work needs read
    for tok in (make_token(client, "legacy"), make_token(client, "ro", [c["id"]]),
                make_token(client, "rec", [c["id"]], permissions=RECORDER)):
        for name, args in (("create_work_item", {"conversation_id": c["id"], "title": "t", "instructions": "i",
                                                 "idempotency_key": "wk-key-001"}),
                           ("list_my_work", {}),
                           ("claim_work_item", {"work_item_id": "wi_x", "idempotency_key": "wk-key-002"})):
            res = tool(anon, tok, name, **args)
            assert "permission" in res.get("error", ""), (tok["name"], name, res)
    # An executor token may start without conversations; it is never "all conversations".
    ex = make_token(client, "Claude", [], permissions=EXECUTOR)
    assert ex["conversations"] == [] and not ex["all_conversations"]
    assert tool(anon, ex, "list_my_work") == {
        "items": [], "count": 0, "steward": [], "requests": [],
        "requirement_briefs": {"confirm_requests": [], "draft_requests": []},
    }


def test_work_history_is_scoped_to_received_inputs_and_current_lease(client, anon):
    from .conftest import upload
    c = new_conversation(client, "同一会话")
    other = new_conversation(client, "另一个会话")
    token = make_token(client, "reader", [c["id"], other["id"]], permissions=EXECUTOR)
    cid = c["id"]
    send(client, other["id"], "跨会话不可见")
    file = upload(client, cid, "final_1.txt", b"total=780", "text/plain")
    old = send(client, cid, "原始报价", [file["id"]])
    long = "更新" * 4200 + "结尾"
    newer = client.post(f"/api/conversations/{cid}/messages",
                        json={"text": long, "reply_to_message_id": old["id"]}).json()

    def task(text):
        return client.post(f"/api/conversations/{cid}/work-items", json={
            "title": text, "instructions": text, "executor_token_id": token["id"]}).json()["work_item"]["work_item_id"]

    sibling = task("另一单不可见")
    sibling_run = tool(anon, token, "claim_work_item", work_item_id=sibling, idempotency_key="history-sibling")
    assert tool(anon, token, "submit_work_result", run_id=sibling_run["run_id"], summary="其他交付不可见",
                idempotency_key="history-sibling-result")["saved"]
    wid = task("核对上面的报价")
    late = send(client, cid, "未来资料")
    cl = tool(anon, token, "claim_work_item", work_item_id=wid, idempotency_key="history-claim", fenced=True)
    lease = {k: cl[k] for k in ("run_id", "lease_token")}

    def history(**opts):
        return tool(anon, token, "read_work_history", **lease, **opts)

    rows = history(before_seq=99999)
    assert [m["seq"] for m in rows["items"]] == [newer["seq"], old["seq"]], rows
    assert "不可见" not in str(rows) and "未来资料" not in str(rows) and "cvl_" not in str(rows)
    assert rows["items"][0]["quoted_seqs"] == [old["seq"]]
    assert not history(message_seq=newer["seq"] + 1)["items"]  # sibling instruction
    assert not history(message_seq=late["seq"])["items"]
    page = history(limit=1)
    assert page["has_more"] and page["items"][0]["truncated"]
    hit, = history(before_seq=page["next_before_seq"])["items"]
    assert hit == history(query="FINAL_1")["items"][0] == history(query="报价")["items"][0]
    assert hit["attachments"][0]["attachment_id"] == file["id"]
    first, = history(message_seq=newer["seq"])["items"]
    last, = history(message_seq=newer["seq"], text_offset=first["next_text_offset"])["items"]
    assert first["text"] + last["text"] == long
    assert "error" in tool(anon, token, "read_work_history", run_id=cl["run_id"], lease_token="bad")
    assert "error" in history(limit=1000)
    assert client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "用最新资料"}).status_code == 201
    assert not history(query="未来资料")["items"]
    assert tool(anon, token, "report_work_progress", **lease)["new_inputs"]
    assert history(query="未来资料")["items"][0]["seq"] == late["seq"]
    assert client.delete(f"/api/messages/{old['id']}").status_code == 200
    assert not history(query="final_1")["items"]
    assert not history(message_seq=newer["seq"])["items"][0]["quoted_seqs"]
    assert tool(anon, token, "release_work_item", **lease, idempotency_key="history-release")["released"]
    assert "error" in history()


def test_full_journey(client, anon):
    intake, ex, cid, note, data = setup(client, anon)
    att_id = note["attachments"][0]["attachment_id"]

    # Source attribution: authenticated token, unverified label, reported original source.
    m = client.get(f"/api/conversations/{cid}/messages").json()["items"][0]
    s = m["source"]
    assert s["kind"] == "agent" and s["token_id"] == intake["id"] and s["sender"]["label_is_verified"] is False
    assert s["sender"]["original"] == {"author": "财务部 王女士", "origin": "微信转发", "reported_by_client": True}
    assert s["original_event_at"].startswith("2026-11-06T01:30:00")  # reported time, normalised to UTC

    # Intake creates the work item from existing records and names the executor.
    assert "Codex 笔记本" in [e["name"] for e in tool(anon, intake, "list_executors", conversation_id=cid)["executors"]]
    w = tool(anon, intake, "create_work_item", conversation_id=cid, title="整理三季度报告",
             instructions="根据附件写一页摘要（中文），列出三项关键数字。", material_ids=[note["message_id"]],
             executor="codex", idempotency_key="wi-key-0001")
    assert w["saved"] and w["work_item"]["status"] == "pending", w
    wid = w["work_item"]["work_item_id"]
    assert w["work_item"]["executor"]["token_id"] == ex["id"]
    assert tool(anon, intake, "create_work_item", conversation_id=cid, title="整理三季度报告",
                instructions="根据附件写一页摘要（中文），列出三项关键数字。", material_ids=[note["message_id"]],
                executor="codex", idempotency_key="wi-key-0001")["work_item"]["work_item_id"] == wid  # replay
    # Assignment granted exactly this conversation to the executor.
    tok = next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == ex["id"])
    assert [c["id"] for c in tok["conversations"]] == [cid] and tok["permissions"] == EXECUTOR

    # Executor polls, claims; a second claim does not start a parallel attempt.
    before = updated_at(cid)
    assert [i["work_item_id"] for i in tool(anon, ex, "list_my_work")["items"]] == [wid]
    cl = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-01", session_hint="codex-thread-1")
    run = cl["run_id"]
    assert cl["claimed"] and cl["attempt"] == 1
    mats = cl["context"]["materials"]
    files = [m for m in mats if m["type"] == "attachment"]
    assert len(files) == 1 and files[0]["sha256"] == hashlib.sha256(data).hexdigest()
    assert mats[0]["type"] == "message" and mats[0]["attachment_ids"] == [files[0]["attachment_id"]]
    assert tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-01")["run_id"] == run
    again = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-02")
    assert "already in progress" in again["error"] and run in again["error"]
    got = tool(anon, ex, "get_attachment", attachment_id=att_id)
    assert got["sha256"] == hashlib.sha256(data).hexdigest()
    assert updated_at(cid) == before  # polling and claiming never reorder the conversation list

    # The user adds a requirement during the attempt: visible as not yet incorporated.
    r = client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "另外请用表格列出数字。"})
    assert r.status_code == 201 and r.json()["incorporated_by_current_attempt"] is False, r.text
    seq = r.json()["seq"]
    ov = client.get(f"/api/work-items/{wid}").json()
    assert ov["not_yet_incorporated_seqs"] == [seq]
    before = updated_at(cid)  # the follow-up is a message: it does move the conversation
    pr = tool(anon, ex, "report_work_progress", run_id=run, note="读取附件中")
    assert [n["seq"] for n in pr["new_inputs"]] == [seq]

    def live_excerpt():
        row = client.get(f"/api/conversations/{cid}/work-items").json()["items"][0]
        assert client.get(f"/api/work-items/{wid}").json()["work_item"]["excerpt"] == row["excerpt"]
        return row["excerpt"]

    assert live_excerpt() == {"kind": "progress", "text": "读取附件中"}
    assert "读取附件中" not in str(tool(anon, ex, "list_my_work"))
    tool(anon, ex, "report_work_progress", run_id=run, note="正在核对\n各地合计 Bearer sensitive-example")
    tool(anon, ex, "report_work_progress", run_id=run)
    assert live_excerpt() == {"kind": "progress", "text": "正在核对 各地合计 [redacted]"}
    pr = tool(anon, ex, "report_work_progress", run_id=run, note="已加入表格", inputs_through_seq=seq)
    assert pr["new_inputs"] == []
    assert live_excerpt()["text"] == "已加入表格"
    assert updated_at(cid) == before  # heartbeats never reorder the conversation list

    # Result with a real generated artifact; a duplicate submission does not create a second result.
    out = "| 指标 | 值 |\n|---|---|\n| 收入 | 120 |\n".encode()
    up, _ = upload_file(anon, ex, cid, "摘要.md", out, "art-key-001")
    args = dict(run_id=run, summary="摘要已完成，见附件。", upload_ids=[up], next_step="请确认数字后归档")
    res = tool(anon, ex, "submit_work_result", idempotency_key="res-key-001", **args)
    assert res["saved"] and res["outcome"] == "completed" and res["not_incorporated"] == [], res
    assert res["files"][0]["role"] == "generated"
    assert tool(anon, ex, "submit_work_result", idempotency_key="res-key-001", **args)["result_message_id"] == res["result_message_id"]
    dup = tool(anon, ex, "submit_work_result", idempotency_key="res-key-002", **args)
    assert "no longer current" in dup["error"] and "already submitted" in dup["error"]

    # A fresh client (the intake on another device) finds it and gets everything without re-uploading.
    found = tool(anon, intake, "find_work_items", query="三季度")
    assert [i["work_item_id"] for i in found["items"]] == [wid]
    ov = tool(anon, intake, "get_work_item", work_item_id=wid)
    assert [i["kind"] for i in ov["instructions"]] == ["instruction", "follow_up"]
    assert all(i["incorporated"] for i in ov["instructions"])
    assert ov["latest_result"]["files"][0]["sha256"] == hashlib.sha256(out).hexdigest()
    assert ov["work_item"]["next_step"] == "请确认数字后归档" and "rebuilt from Convault" in ov["continuity"]
    assert ov["runs"][0]["session_hint"] == "codex-thread-1"

    # Follow-up execution keeps the previous output.
    cont = tool(anon, intake, "continue_work_item", work_item_id=wid, text="再补一段英文摘要。", idempotency_key="cont-key-01")
    assert cont["work_item"]["status"] == "pending"
    cl2 = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-03")
    assert cl2["attempt"] == 2 and len(cl2["context"]["results"]) == 1
    assert cl2["context"]["instructions"][-1]["incorporated"] is True  # taken into account at claim


def test_unauthorized_actors(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    other_ex = make_token(client, "AGY", [], permissions=EXECUTOR)
    w = tool(anon, intake, "create_work_item", conversation_id=cid, title="任务", instructions="做点事",
             material_ids=[note["message_id"]], executor=ex["id"], idempotency_key="wi-key-0002")
    wid = w["work_item"]["work_item_id"]
    outsider = make_token(client, "outsider", [new_conversation(client, "别处")["id"]], permissions=["read", "export"])
    # Not in scope: the item and its materials do not exist for them.
    for t in (other_ex, outsider):
        assert "not found" in tool(anon, t, "get_work_item", work_item_id=wid)["error"]
        assert "not found" in tool(anon, t, "get_attachment", attachment_id=note["attachments"][0]["attachment_id"])["error"]
    assert "not found" in tool(anon, other_ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-x1")["error"]
    # In scope but not the assigned executor: still cannot claim.
    client.put(f"/api/tokens/{other_ex['id']}/conversations", json={"conversation_ids": [cid]})
    assert "not assigned" in tool(anon, other_ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-x2")["error"]
    # The intake cannot execute; the executor cannot manage.
    assert "permission" in tool(anon, intake, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-x3")["error"]
    assert "permission" in tool(anon, ex, "cancel_work_item", work_item_id=wid)["error"]
    assert "permission" in tool(anon, ex, "add_work_input", work_item_id=wid, kind="decision", text="x",
                                idempotency_key="in-key-x01")["error"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-x4")["run_id"]
    assert "not found" in tool(anon, other_ex, "submit_work_result", run_id=run, summary="x", idempotency_key="res-key-x1")["error"]
    assert anon.get(f"/api/work-items/{wid}").status_code == 401


def test_interrupted_attempt_and_stale_writes(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="中断", instructions="做",
               executor=ex["id"], idempotency_key="wi-key-0003")["work_item"]["work_item_id"]
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    run1 = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-i1", lease_seconds=120)["run_id"]
    tool(anon, ex, "report_work_progress", run_id=run1, note="已向外部系统发送 1 封邮件", lease_seconds=120)
    fake.advance(seconds=601)
    ov = client.get(f"/api/work-items/{wid}").json()
    assert ov["current_run"]["lease_expired"] and "interrupted" in ov["next_actions"][0]
    assert "error" in tool(anon, ex, "get_work_item", work_item_id=wid, view="page", expected_run_id=run1)
    expired = tool(anon, ex, "get_work_item", work_item_id=wid, view="page")["focus"]
    assert expired["attention"] == "lease_expired" and expired["progress"] is None
    cl = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-i2")
    assert cl["attempt"] == 2 and cl["previous_attempt"]["status"] == "interrupted"
    assert "unknown" in cl["previous_attempt"]["warning"] and "邮件" in cl["previous_attempt"]["progress"]
    for name, args in (("report_work_progress", {"run_id": run1}),
                       ("submit_work_result", {"run_id": run1, "summary": "旧结果", "idempotency_key": "res-key-i1"})):
        assert "no longer current" in tool(anon, ex, name, **args)["error"]
    # Cancelling ends the current attempt too.
    client.post(f"/api/work-items/{wid}/cancel", json={})
    assert "cancelled" in tool(anon, ex, "report_work_progress", run_id=cl["run_id"])["error"]
    assert tool(anon, ex, "list_my_work")["count"] == 0


def test_question_answer_revocation_and_deleted_material(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="提问", instructions="做",
               material_ids=[note["message_id"], note["attachments"][0]["attachment_id"]], executor=ex["id"],
               idempotency_key="wi-key-0004")["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-q1")["run_id"]
    q = tool(anon, ex, "request_user_input", run_id=run, question="用哪种货币？", idempotency_key="ask-key-001")
    assert q["status"] == "waiting_for_user"
    assert "waiting" in tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-q2")["error"]
    assert tool(anon, intake, "get_work_item", work_item_id=wid)["open_question"]["text"] == "用哪种货币？"
    tool(anon, intake, "add_work_input", work_item_id=wid, kind="answer", text="人民币", idempotency_key="ans-key-001")
    assert tool(anon, ex, "list_my_work")["count"] == 1
    # The user deletes the referenced note (and with it its file): the reference stays, the content is gone.
    assert client.delete(f"/api/messages/{note['message_id']}").status_code == 200
    mats = tool(anon, ex, "get_work_item", work_item_id=wid)["materials"]
    assert [m["available"] for m in mats] == [False, False]
    assert "not found" in tool(anon, ex, "get_attachment", attachment_id=note["attachments"][0]["attachment_id"])["error"]
    # Withdrawing the executor's access (Settings) hides the work; revoking the token stops it entirely.
    run2 = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-q3")["run_id"]
    r = client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": []})
    assert r.status_code == 200, r.text
    assert tool(anon, ex, "list_my_work")["count"] == 0
    assert "not found" in tool(anon, ex, "report_work_progress", run_id=run2)["error"]
    client.delete(f"/api/tokens/{ex['id']}")
    assert "401" in tool(anon, ex, "list_my_work")["error"]


def test_web_user_creates_from_messages_and_polling_is_quiet(client, anon):
    c = new_conversation(client, "网页任务")
    m = send(client, c["id"], "原始需求笔记")
    ex = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    assert [e["token_id"] for e in client.get(f"/api/conversations/{c['id']}/executors").json()["executors"]] == [ex["id"]]
    r = client.post(f"/api/conversations/{c['id']}/work-items",
                    json={"title": "按笔记做", "instructions": "请按这条笔记执行", "material_ids": [m["id"]],
                          "executor_token_id": ex["id"]})
    assert r.status_code == 201, r.text
    wid = r.json()["work_item"]["work_item_id"]
    assert r.json()["materials"][0]["id"] == m["id"]
    bad = client.post(f"/api/conversations/{c['id']}/work-items",
                      json={"title": "x", "instructions": "y", "material_ids": ["msg_doesnotexist"]})
    assert bad.status_code in (400, 422)
    before = updated_at(c["id"])
    for _ in range(3):
        assert tool(anon, ex, "list_my_work")["count"] == 1
    assert updated_at(c["id"]) == before
    msgs = client.get(f"/api/conversations/{c['id']}/messages").json()["items"]
    assert msgs[-1]["work"] == {"work_item_id": wid, "kind": "instruction", "material_ids": [m["id"]], "run_id": None,
                                "details": None, "round": None}
    assert [i["work_item_id"] for i in client.get("/api/work-items?status=open").json()["items"]] == [wid]


def test_concurrent_claims_start_one_attempt(client, anon):
    from concurrent.futures import ThreadPoolExecutor

    intake, ex, cid, _, _ = setup(client, anon)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="并发", instructions="做",
               executor=ex["id"], idempotency_key="wi-key-0005")["work_item"]["work_item_id"]
    with ThreadPoolExecutor(6) as pool:
        res = list(pool.map(lambda i: tool(anon, ex, "claim_work_item", work_item_id=wid,
                                           idempotency_key=f"race-key-{i:03d}"), range(6)))
    ok = [r for r in res if r.get("claimed")]
    assert len(ok) == 1 and all("already in progress" in r["error"] for r in res if not r.get("claimed")), res
    assert len(client.get(f"/api/work-items/{wid}").json()["runs"]) == 1


def test_assignment_never_exceeds_the_assigning_token(client, anon):
    c = new_conversation(client, "委派边界")
    other = new_conversation(client, "无权访问")
    limited = make_token(client, "只能管理任务", [c["id"]], permissions=["read", "manage_work"])
    writer_ex = make_token(client, "可写执行端", [], permissions=EXECUTOR)
    reader_ex = make_token(client, "只读执行端", [], permissions=["read", "execute_work"])
    listed = {e["token_id"]: e for e in tool(anon, limited, "list_executors", conversation_id=c["id"])["executors"]}
    assert listed[writer_ex["id"]]["assignable_by_you"] is False and listed[reader_ex["id"]]["assignable_by_you"] is True
    assert "WHOLE conversation" in tool(anon, limited, "list_executors", conversation_id=c["id"])["note"]
    # An executor with upload/append rights the intake lacks: refused, and it gains nothing.
    res = tool(anon, limited, "create_work_item", conversation_id=c["id"], title="t", instructions="i",
               executor=writer_ex["id"], idempotency_key="deleg-key-01")
    assert "cannot give it access" in res["error"], res
    # A conversation outside the intake's scope: as if it did not exist; nobody is granted it.
    res = tool(anon, limited, "create_work_item", conversation_id=other["id"], title="t", instructions="i",
               executor=reader_ex["id"], idempotency_key="deleg-key-02")
    assert "not found" in res["error"]
    w = tool(anon, limited, "create_work_item", conversation_id=c["id"], title="t", instructions="i",
             executor=reader_ex["id"], idempotency_key="deleg-key-03")
    assert w["saved"]
    toks = {t["id"]: t for t in client.get("/api/tokens").json()["items"]}
    assert [x["id"] for x in toks[reader_ex["id"]]["conversations"]] == [c["id"]]
    assert toks[reader_ex["id"]]["permissions"] == ["read", "execute_work"]
    assert toks[writer_ex["id"]]["conversations"] == []
    # Several work items can share one conversation; the grant is the conversation, once.
    w2 = tool(anon, limited, "create_work_item", conversation_id=c["id"], title="t2", instructions="i2",
              executor=reader_ex["id"], idempotency_key="deleg-key-04")
    assert w2["saved"] and tool(anon, reader_ex, "list_my_work")["count"] == 2


def test_requirement_arriving_just_before_the_result(client, anon):
    intake, ex, cid, _, _ = setup(client, anon)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="竞态", instructions="做 A",
               executor=ex["id"], idempotency_key="race-wi-001")["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="race-cl-001")["run_id"]
    seq = client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "还要做 B"}).json()["seq"]
    # The executor cannot claim to have handled an input it was never shown.
    bad = tool(anon, ex, "submit_work_result", run_id=run, summary="A 完成", inputs_through_seq=seq,
               idempotency_key="race-res-000")
    assert "last input shown" in bad["error"]
    res = tool(anon, ex, "submit_work_result", run_id=run, summary="A 完成", idempotency_key="race-res-001")
    assert res["outcome"] == "completed" and res["not_incorporated"] == [{"seq": seq, "kind": "follow_up"}]
    ov = tool(anon, intake, "get_work_item", work_item_id=wid)
    assert ov["work_item"]["status"] == "completed" and ov["work_item"]["outstanding_inputs"] == 1
    assert ov["not_yet_incorporated_seqs"] == [seq] and any("OUTSTANDING" in a for a in ov["next_actions"])
    assert ov["latest_result"]["text"] == "A 完成"
    assert tool(anon, intake, "find_work_items", query="竞态")["items"][0]["outstanding_inputs"] == 1
    # Continuing without new text hands the outstanding requirement to a new attempt; the old result stays.
    tool(anon, intake, "continue_work_item", work_item_id=wid, idempotency_key="race-cont-01")
    cl = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="race-cl-002")
    assert cl["context"]["instructions"][-1]["seq"] == seq and cl["context"]["instructions"][-1]["incorporated"]
    tool(anon, ex, "submit_work_result", run_id=cl["run_id"], summary="B 完成", idempotency_key="race-res-002")
    ov = tool(anon, intake, "get_work_item", work_item_id=wid)
    assert [r["text"] for r in ov["results"]] == ["A 完成", "B 完成"] and ov["work_item"]["outstanding_inputs"] == 0


def test_materials_list_each_attachment_once(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    att = note["attachments"][0]["attachment_id"]
    # A second, different file with the same name: must stay a separate entry.
    uid, _ = upload_file(anon, intake, cid, "figures.pdf", b"%PDF-1.4 other bytes\n", "same-name-up1")
    other = tool(anon, intake, "append_message", conversation_id=cid, text="同名的另一份", attachment_upload_ids=[uid],
                 idempotency_key="same-name-msg1")["attachments"][0]["attachment_id"]
    w = tool(anon, intake, "create_work_item", conversation_id=cid, title="去重", instructions="看资料",
             material_ids=[note["message_id"], att], executor=ex["id"], idempotency_key="dedupe-wi-01")
    wid = w["work_item"]["work_item_id"]
    seq = tool(anon, intake, "add_work_input", work_item_id=wid, kind="follow_up", text="也看这两个",
               material_ids=[att, other], idempotency_key="dedupe-in-01")["seq"]
    mats = tool(anon, intake, "get_work_item", work_item_id=wid)["materials"]
    files = [m for m in mats if m["type"] == "attachment"]
    assert [f["attachment_id"] for f in files] == [att, other]  # once each, never merged by name
    first = files[0]
    instruction_seq = w["instructions"][0]["seq"]
    assert first["in_message"]["message_id"] == note["message_id"] and first["referenced_in"] == [instruction_seq, seq]
    msg = next(m for m in mats if m["type"] == "message")
    assert msg["attachment_ids"] == [att] and "attachments" not in msg


def test_revoked_executor_is_not_shown_running(client, anon):
    """QA 2026-11-14: a running attempt whose token is revoked reads as stopped, not running, at once (the
    lease has not run out), and the item can be handed to another executor."""
    intake, ex, cid, _, _ = setup(client, anon)
    other = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="吊销", instructions="做",
               executor=ex["id"], idempotency_key="wi-key-rv01")["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-rv1", lease_seconds=600)["run_id"]
    tool(anon, ex, "report_work_progress", run_id=run, note="进行到第二步", next_step="写摘要", lease_seconds=600)
    assert client.get(f"/api/work-items/{wid}").json()["work_item"]["phase"]["code"] == "running"
    assert client.delete(f"/api/tokens/{ex['id']}").status_code == 200
    assert "401" in tool(anon, ex, "report_work_progress", run_id=run)["error"]
    ov = client.get(f"/api/work-items/{wid}").json()
    ph = ov["work_item"]["phase"]
    assert ph["code"] == "executor_revoked" and ph["executor_access_ended_at"], ph
    assert ov["current_run"]["lease_expired"] is False  # the lease alone would still say running
    assert "revoked" in ov["next_actions"][0], ov["next_actions"]
    items = [i for s in client.get("/api/work-items/continue").json()["sections"] for i in s["items"]]
    row = next(i for i in items if i["work_item_id"] == wid)
    assert row["phase"]["code"] == "executor_revoked" and row["action"] == "change_executor"
    # Reassigning ends the revoked attempt; the new executor claims and finishes.
    r = client.post(f"/api/work-items/{wid}/continue", json={"executor_token_id": other["id"]})
    assert r.status_code == 200, r.text
    run2 = tool(anon, other, "claim_work_item", work_item_id=wid, idempotency_key="claim-key-rv2")
    assert run2.get("run_id"), run2
    # The result replaces the next step reported before it (it was about the work now delivered).
    assert client.get(f"/api/work-items/{wid}").json()["work_item"]["next_step"] == "写摘要"
    tool(anon, other, "submit_work_result", run_id=run2["run_id"], summary="完成", idempotency_key="res-key-rv1")
    assert client.get(f"/api/work-items/{wid}").json()["work_item"]["next_step"] is None


def test_work_idempotency_replay_enforces_live_scope_revocation(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    other = new_conversation(client, "隔离会话")
    wi = tool(anon, intake, "create_work_item", conversation_id=cid, title="保密任务", instructions="请处理",
              material_ids=[note["message_id"]], executor="Codex", idempotency_key="wi-replay-01")
    assert wi.get("saved"), wi
    wid = wi["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-replay-01")
    assert run.get("run_id"), run
    # Withdraw conversation from executor's scope while attempt is active.
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [other["id"]]}).status_code == 200
    replayed_claim = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-replay-01")
    assert "error" in replayed_claim and "保密任务" not in str(replayed_claim)

    # Restore scope, submit result, then revoke scope again and verify submit replay is blocked.
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [cid, other["id"]]}).status_code == 200
    sub = tool(anon, ex, "submit_work_result", run_id=run["run_id"], summary="初版结果", idempotency_key="sub-replay-01")
    assert sub.get("saved"), sub
    assert client.put(f"/api/tokens/{ex['id']}/conversations", json={"conversation_ids": [other["id"]]}).status_code == 200
    replayed_sub = tool(anon, ex, "submit_work_result", run_id=run["run_id"], summary="初版结果", idempotency_key="sub-replay-01")
    assert "error" in replayed_sub and "保密任务" not in str(replayed_sub)


def test_continue_in_progress_by_same_executor_name_refused_and_reassign_warns(client, anon):
    intake, ex, cid, _, _ = setup(client, anon)
    other = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    wid = tool(anon, intake, "create_work_item", conversation_id=cid, title="同执行者保护", instructions="做",
               executor="codex", idempotency_key="wi-same-ex-01")["work_item"]["work_item_id"]
    cl1 = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="cl-same-ex-01")
    run1 = cl1["run_id"]
    tool(anon, ex, "report_work_progress", run_id=run1, note="已完成外部 API 调用 step 1")

    # Naming the same active executor (exact or substring) must NOT supersede its live attempt.
    for same_name, ikey in (("codex", "cont-same-01"), ("Codex 笔记本", "cont-same-02")):
        refused = tool(anon, intake, "continue_work_item", work_item_id=wid, text="补充一点",
                       executor=same_name, idempotency_key=ikey)
        assert "in progress" in refused.get("error", ""), refused
    assert tool(anon, ex, "report_work_progress", run_id=run1, note="仍在正常执行")["ok"] is True

    # Reassigning to a genuinely different executor supersedes run1 AND warns the new executor at claim (+ replay).
    reassigned = tool(anon, intake, "continue_work_item", work_item_id=wid, executor="Claude",
                      idempotency_key="cont-diff-01")
    assert reassigned["saved"] and reassigned["interrupted_attempt"]["attempt"] == 1
    cl2 = tool(anon, other, "claim_work_item", work_item_id=wid, idempotency_key="cl-diff-01")
    assert cl2["claimed"] and cl2["attempt"] == 2
    assert cl2["previous_attempt"]["status"] == "superseded"
    assert "仍在正常执行" in (cl2["previous_attempt"]["progress"] or "")
    assert client.get(f"/api/conversations/{cid}/work-items").json()["items"][0]["excerpt"] is None
    assert "unknown" in cl2["previous_attempt"]["warning"]
    cl2_replay = tool(anon, other, "claim_work_item", work_item_id=wid, idempotency_key="cl-diff-01")
    assert cl2_replay["replayed"] is True and cl2_replay["previous_attempt"]["status"] == "superseded"


def test_lease_token_fencing_expired_revival_capacity_and_release(client, anon):
    from .test_capacity import status as make_exec_status

    intake, ex, cid, _, _ = setup(client, anon)
    assert tool(anon, ex, "report_executor_status",
                status=make_exec_status(["text"], max_concurrent=1, host_slots=1))["saved"]

    w1 = tool(anon, intake, "create_work_item", conversation_id=cid, title="任务一", instructions="做 1",
              executor=ex["id"], idempotency_key="fence-wi-01")["work_item"]["work_item_id"]
    w2 = tool(anon, intake, "create_work_item", conversation_id=cid, title="任务二", instructions="做 2",
              executor=ex["id"], idempotency_key="fence-wi-02")["work_item"]["work_item_id"]

    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cl1 = tool(anon, ex, "claim_work_item", work_item_id=w1, idempotency_key="fence-cl-01",
               lease_seconds=120, fenced=True)
    assert cl1["claimed"] and cl1["lease_token"].startswith("cvl_")
    run1, lt1 = cl1["run_id"], cl1["lease_token"]

    # Another device sharing the same token (no lease_token or wrong lease_token) cannot write to run1.
    assert "lease_token" in tool(anon, ex, "report_work_progress", run_id=run1, note="hijack")["error"]
    assert "lease_token" in tool(anon, ex, "submit_work_result", run_id=run1, summary="hijack",
                                 idempotency_key="fence-bad-sub", lease_token="cvl_wrongtokenvalue123456")["error"]
    assert tool(anon, ex, "report_work_progress", run_id=run1, note="合法进度", lease_token=lt1)["ok"] is True

    # Let run1's lease lapse, claim w2 (filling max_concurrent=1), then verify run1 cannot revive past capacity.
    fake.advance(seconds=601)
    assert "error" in tool(anon, ex, "read_work_history", run_id=run1, lease_token=lt1)
    cl2 = tool(anon, ex, "claim_work_item", work_item_id=w2, idempotency_key="fence-cl-02",
               lease_seconds=300, fenced=True)
    assert cl2["claimed"]
    revive = tool(anon, ex, "report_work_progress", run_id=run1, note="超时复活", lease_token=lt1)
    assert "lease expired" in revive.get("error", "") and "limit is 1" in revive.get("error", ""), revive

    # Voluntarily release w2: w2 returns to pending immediately and next claim sees previous_attempt status='released'.
    rel = tool(anon, ex, "release_work_item", run_id=cl2["run_id"], idempotency_key="fence-rel-02",
               reason="switching laptop", note="已完成解析", next_step="继续汇总", lease_token=cl2["lease_token"])
    assert rel["released"] is True and rel["work_item"]["status"] == "pending"
    cl2_next = tool(anon, ex, "claim_work_item", work_item_id=w2, idempotency_key="fence-cl-02b", fenced=True)
    assert cl2_next["claimed"] and cl2_next["previous_attempt"]["status"] == "released"
    assert "已完成解析" in cl2_next["previous_attempt"]["progress"]
