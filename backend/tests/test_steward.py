"""The Steward: due passes claimed once, scope and actions enforced per call, quiet reversible changes,
proposals that respect rejections, and working memory that survives an executor change."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from app import clock as clock_mod
from app.db import session_scope
from app.models import Conversation

from .conftest import make_token, new_conversation, send
from .test_recorder import tool
from .test_work import EXECUTOR

KEY = iter(f"stw-key-{i:05d}" for i in range(100000))


def conv_row(cid):
    with session_scope() as db:
        c = db.get(Conversation, cid)
        return c.updated_at, c.archived_at, c.title, c.description


def configure(client, ex, convs, **kw):
    body = {"executor_token_id": ex["id"] if ex else None, "conversation_ids": convs, "interval_minutes": 60,
            "actions": {"index": True, "rename": True, "describe": False, "cool": True, "cool_days": 30, "propose": True},
            "preferences": "标题用中文，简短。", "paused": False}
    body.update(kw)
    r = client.put("/api/steward", json=body)
    assert r.status_code == 200, r.text
    return r.json()


def claim(anon, tok, aid):
    return tool(anon, tok, "claim_steward_run", assignment_id=aid, idempotency_key=next(KEY))


def finish(anon, tok, run, summary="没有需要处理的变化。", **cp):
    return tool(anon, tok, "finish_steward_run", run_id=run, summary=summary, idempotency_key=next(KEY),
                checkpoint={"completed": cp.get("completed", []), "unfinished": cp.get("unfinished", []),
                            "next_focus": cp.get("next_focus", [])})


def test_configuration_due_claim_and_offline(client, anon):
    st = client.get("/api/steward").json()
    assert st["paused"] and st["executor"] is None and not st["due"]
    a = new_conversation(client, "资料 A")
    ex = make_token(client, "Codex 管家", [], permissions=EXECUTOR)
    ro = make_token(client, "只读", [a["id"]], permissions=["read", "export"])
    assert client.put("/api/steward", json={"executor_token_id": ro["id"], "conversation_ids": [a["id"]],
                                            "paused": False}).status_code == 400  # needs execute_work
    assert client.put("/api/steward", json={"executor_token_id": ex["id"], "conversation_ids": [],
                                            "paused": False}).status_code == 400  # needs scope
    st = configure(client, ex, [a["id"]])
    assert st["due"] and st["granted_conversation_ids"] == [a["id"]]
    aid = st["assignment_id"]
    # Due, not claimed: shown honestly as overdue (nothing runs unless an executor polls).
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(minutes=20)
    assert client.get("/api/steward").json()["overdue_minutes"] >= 19
    assert tool(anon, ex, "list_my_work")["steward"][0]["due"] is True
    with ThreadPoolExecutor(4) as pool:
        res = list(pool.map(lambda _: claim(anon, ex, aid), range(4)))
    ok = [r for r in res if r.get("claimed")]
    assert len(ok) == 1 and all("already running" in r["error"] for r in res if not r.get("claimed")), res
    b = ok[0]
    assert b["role"]["scope"] == [{"conversation_id": a["id"], "title": "资料 A"}]
    assert b["role"]["user_preferences"] == "标题用中文，简短。" and "describe" in b["role"]["not_allowed"]
    finish(anon, ex, b["run_id"])
    assert "not due yet" in claim(anon, ex, aid)["error"]
    assert tool(anon, ex, "list_my_work")["steward"] == []
    fake.advance(minutes=61)
    assert claim(anon, ex, aid)["claimed"]


def test_scope_actions_quiet_changes_and_undo(client, anon):
    a = new_conversation(client, "aa 杂项")
    other = new_conversation(client, "不在范围")
    send(client, a["id"], "第一条")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    aid = configure(client, ex, [a["id"]])["assignment_id"]
    run = claim(anon, ex, aid)["run_id"]
    before = conv_row(a["id"])
    # Out of scope and disabled actions are refused server-side.
    assert "not found" in tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=other["id"],
                               title="x", expected_title="不在范围", reason="r")["error"]
    assert "not enabled" in tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"],
                                 description="d", expected_description="", reason="r")["error"]
    assert "not what you expected" in tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"],
                                           title="项目 A 资料", expected_title="旧标题", reason="r")["error"]
    res = tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"], title="项目 A 资料",
               expected_title="aa 杂项", reason="标题更清楚")
    op = res["changed"][0]
    after = conv_row(a["id"])
    assert after[2] == "项目 A 资料" and after[0] == before[0]  # activity time (sidebar order) unchanged
    # The user can undo it from the history; a later change blocks a stale undo.
    assert client.post(f"/api/steward/operations/{op['operation_id']}/undo").status_code == 200
    assert conv_row(a["id"])[2] == "aa 杂项"
    # Revoking the executor's access mid-run applies on the next call.
    client.delete(f"/api/tokens/{ex['id']}/conversations/{a['id']}")
    assert "not found" in tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"],
                               title="再改", expected_title="aa 杂项", reason="r")["error"]
    # Replacing the executor ends the old one's pass; it can no longer act.
    ex2 = make_token(client, "Claude 管家", [], permissions=EXECUTOR)
    configure(client, ex2, [a["id"]])
    assert "not the Steward's executor" in tool(anon, ex, "finish_steward_run", run_id=run, summary="x",
                                                 checkpoint={}, idempotency_key=next(KEY))["error"]


def test_cooling_excludes_open_work_and_is_reversible(client, anon):
    quiet = new_conversation(client, "很久没动")
    busy = new_conversation(client, "有未完成任务")
    send(client, quiet["id"], "旧")
    send(client, busy["id"], "旧")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    client.post(f"/api/conversations/{busy['id']}/work-items", json={"title": "进行中", "instructions": "做"})
    with session_scope() as db:  # both last active 40 days ago
        for cid in (quiet["id"], busy["id"]):
            c = db.get(Conversation, cid)
            c.last_message_at = c.created_at = clock_mod.now() - timedelta(days=40)
    aid = configure(client, ex, [quiet["id"], busy["id"]])["assignment_id"]
    b = claim(anon, ex, aid)
    assert [c["conversation_id"] for c in b["cooling_candidates"]] == [quiet["id"]]
    assert "not eligible" in tool(anon, ex, "steward_cool_conversation", run_id=b["run_id"], conversation_id=busy["id"],
                                  reason="r")["error"]
    op = tool(anon, ex, "steward_cool_conversation", run_id=b["run_id"], conversation_id=quiet["id"],
              reason="40 天没有新消息")["operation"]
    assert conv_row(quiet["id"])[1] is not None
    found = client.get("/api/search?q=很久没动&include_archived=true").json()  # archived stays searchable
    assert any(r.get("conversation_id") == quiet["id"] for r in found["items"])  # still searchable
    client.post(f"/api/steward/operations/{op['operation_id']}/undo")
    assert conv_row(quiet["id"])[1] is None


def test_proposals_preserve_sources_and_respect_rejection(client, anon):
    a = new_conversation(client, "报价 v1")
    b = new_conversation(client, "报价（续）")
    m = send(client, a["id"], "报价单")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    aid = configure(client, ex, [a["id"], b["id"]])["assignment_id"]
    run = claim(anon, ex, aid)["run_id"]
    pr = tool(anon, ex, "steward_propose", run_id=run, kind="merge", conversation_ids=[a["id"], b["id"]],
              summary="这两个会话看起来是同一个报价任务。", refs=[m["id"]])
    assert pr["status"] == "open"
    client.post(f"/api/steward/proposals/{pr['proposal_id']}/decision", json={"accept": False})
    again = tool(anon, ex, "steward_propose", run_id=run, kind="merge", conversation_ids=[b["id"], a["id"]],
                 summary="再提一次", refs=[m["id"]])
    assert "already rejected" in again["error"]
    changed = tool(anon, ex, "steward_propose", run_id=run, kind="merge", conversation_ids=[a["id"], b["id"]],
                   summary="新的事实", refs=[])
    assert changed["status"] == "open"
    # Nothing was merged or deleted.
    assert client.get(f"/api/conversations/{a['id']}/messages").json()["items"][0]["id"] == m["id"]


def test_memory_continuity_conflicts_scope_and_deletion(client, anon):
    a = new_conversation(client, "项目甲")
    b = new_conversation(client, "项目乙")
    ma = send(client, a["id"], "命名约定：日期在前")
    mb = send(client, b["id"], "乙的敏感背景")
    exA = make_token(client, "Executor A", [], permissions=EXECUTOR)
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    aid = configure(client, exA, [a["id"], b["id"]])["assignment_id"]
    bA = claim(anon, exA, aid)
    runA = bA["run_id"]
    n1 = tool(anon, exA, "steward_write_memory", run_id=runA, kind="convention", basis="observation",
              text="会话标题采用『日期 主题』格式。", source_refs=[ma["id"]])
    n2 = tool(anon, exA, "steward_write_memory", run_id=runA, kind="decision", basis="inference",
              text="项目乙的资料暂不改名，等用户确认。", source_refs=[mb["id"]])
    assert "download links" in tool(anon, exA, "steward_write_memory", run_id=runA, kind="note", basis="observation",
                                    text="see https://x/dl/abcdefghijkl")["error"]
    tool(anon, exA, "steward_request_indexing", run_id=runA, conversation_id=a["id"])
    finish(anon, exA, runA, "整理了命名约定。", completed=["检查了项目甲"], unfinished=["项目乙待确认"],
           next_focus=["项目乙的新文件"])
    # The user corrects a note; a stale update by the Steward is refused, not silently overwritten.
    r = client.put(f"/api/steward/memory/{n1['note_id']}", json={"text": "标题格式：主题在前，日期在后（用户更正）。",
                   "kind": "convention", "basis": "user", "expected_revision": 1})
    assert r.status_code == 200 and r.json()["revision"] == 2
    # Executor B replaces A, with access to project 甲 only; fresh session, no local history.
    exB = make_token(client, "Executor B", [], permissions=EXECUTOR)
    configure(client, exB, [a["id"], b["id"]])
    client.delete(f"/api/tokens/{exB['id']}/conversations/{b['id']}")
    fake.advance(minutes=1)
    send(client, a["id"], "新的一条")
    fake.advance(minutes=61)
    bB = claim(anon, exB, aid)
    assert bB["checkpoint"]["previous_run"]["checkpoint"]["unfinished"] == ["项目乙待确认"]
    texts = {n["note_id"]: n for n in bB["memory"]}
    assert texts[n1["note_id"]]["basis"] == "user" and "主题在前" in texts[n1["note_id"]]["text"]
    assert n2["note_id"] not in texts and bB["memory_hidden"] == 1  # B cannot read 乙 through memory
    assert [c["new_messages"] for c in bB["changes_since_checkpoint"]["conversations"]] == [1]
    stale = tool(anon, exB, "steward_write_memory", run_id=bB["run_id"], note_id=n1["note_id"], expected_revision=1,
                 kind="convention", basis="observation", text="日期在前。", source_refs=[ma["id"]])
    assert "changed since you read it" in stale["error"]
    # Deleting a cited source erases the note's content and its history.
    client.delete(f"/api/messages/{ma['id']}")
    notes = {n["note_id"]: n for n in client.get("/api/steward/memory").json()["notes"]}
    assert "已被删除" in notes[n1["note_id"]]["text"] and notes[n1["note_id"]]["source_refs"][0]["unavailable"]
    assert client.get(f"/api/steward/memory/{n1['note_id']}/revisions").json()["revisions"] == []


def test_interrupted_pass_hands_over_its_operations(client, anon):
    a = new_conversation(client, "中断测试 aa")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    aid = configure(client, ex, [a["id"]])["assignment_id"]
    run = claim(anon, ex, aid)["run_id"]
    tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"], title="中断测试",
         expected_title="中断测试 aa", reason="去掉多余字符")
    fake.advance(minutes=16)  # the lease (15 min) ran out: the executor stopped mid-pass
    b = claim(anon, ex, aid)
    ir = b["checkpoint"]["interrupted_run"]
    assert ir["run_id"] == run and ir["status"] == "interrupted"
    assert [o["kind"] for o in ir["operations"]] == ["rename"] and "Do not repeat" in ir["warning"]
    assert "no longer current" in tool(anon, ex, "steward_update_conversation", run_id=run, conversation_id=a["id"],
                                       title="x", expected_title="中断测试", reason="r")["error"]


def test_new_message_after_briefing_prevents_archiving(client, anon):
    cid = new_conversation(client, "Quiet until today")["id"]
    ex = make_token(client, "Reviewer", [], permissions=EXECUTOR)
    with session_scope() as db:
        c = db.get(Conversation, cid)
        c.last_message_at = c.created_at = clock_mod.now() - timedelta(days=90)
    aid = configure(client, ex, [cid], interval_minutes=10080, actions={"cool": True, "cool_days": 45})["assignment_id"]
    briefing = claim(anon, ex, aid)
    assert [c["conversation_id"] for c in briefing["cooling_candidates"]] == [cid]
    send(client, cid, "New activity")
    result = tool(anon, ex, "steward_cool_conversation", run_id=briefing["run_id"], conversation_id=cid, reason="old")
    assert "not eligible" in result["error"]
    assert conv_row(cid)[1] is None
