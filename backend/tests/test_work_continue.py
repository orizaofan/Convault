"""Continuing work from the web app: the 任务 view groups tasks by what the user can do next, from the
task records alone; a delivered result is "new" until opened on any device (opening is not accepting);
continuing keeps the executor and the files; switching executors says what it interrupts; waiting
states name their real reason; background activity never makes a task look recently active."""

from __future__ import annotations

from app.db import session_scope
from app.models import WorkItem

from .conftest import make_token, new_conversation
from .test_recorder import tool
from .test_steward import configure
from .test_work import EXECUTOR, setup

KEY = iter(f"cont-key-{i:05d}" for i in range(100000))


def view(client) -> dict[str, list[dict]]:
    r = client.get("/api/work-items/continue")
    assert r.status_code == 200, r.text
    return {s["key"]: s["items"] for s in r.json()["sections"]}


def find(client, wid):
    for key, items in view(client).items():
        for i in items:
            if i["work_item_id"] == wid:
                return key, i
    raise AssertionError(f"{wid} not listed")


def task(client, cid, title, ex=None, material_ids=()):
    r = client.post(f"/api/conversations/{cid}/work-items", json={
        "title": title, "instructions": f"{title}：按资料完成。", "material_ids": list(material_ids),
        "executor_token_id": ex["id"] if ex else None})
    assert r.status_code == 201, r.text
    return r.json()["work_item"]["work_item_id"]


def claim(anon, ex, wid):
    c = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    assert c.get("claimed"), c
    return c


def submit(anon, ex, run_id, summary="第一版完成。"):
    r = tool(anon, ex, "submit_work_result", run_id=run_id, summary=summary, idempotency_key=next(KEY))
    assert r.get("saved"), r
    return r


def updated(wid):
    with session_scope() as db:
        return db.get(WorkItem, wid).updated_at


def test_archive_hides_notifications_without_consuming_results_or_questions(client, anon):
    _, ex, cid, _, _ = setup(client, anon)
    other = new_conversation(client, "保留会话")["id"]
    keep = task(client, other, "保留待办")
    done = task(client, cid, "验收交付", ex)
    submit(anon, ex, claim(anon, ex, done)["run_id"])
    ask = task(client, cid, "验收提问", ex)
    tool(anon, ex, "request_user_input", run_id=claim(anon, ex, ask)["run_id"],
         question="是否采用？", idempotency_key=next(KEY))

    def snapshot():
        result = client.get("/api/work-items/continue").json()
        return result["attention"], {w["work_item_id"]: s["key"] for s in result["sections"] for w in s["items"]}

    before = snapshot()
    assert before == (1, {keep: "in_motion", done: "new_results", ask: "needs_you"})
    assert client.patch(f"/api/conversations/{cid}", json={"archived": True}).status_code == 200
    assert snapshot() == (0, {keep: "in_motion"})
    assert not client.get("/api/work-items", params={"q": "验收"}).json()["items"]
    assert [w["work_item_id"] for w in client.get("/api/work-items?status=open&limit=1").json()["items"]] == [keep]
    history = client.get(f"/api/conversations/{cid}/work-items").json()["items"]
    assert {w["work_item_id"] for w in history} == {done, ask}
    assert client.patch(f"/api/conversations/{cid}", json={"archived": False}).status_code == 200
    assert snapshot() == before


def test_answer_result_seen_and_additions(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    wid = task(client, cid, "季度摘要", ex, [note["message_id"]])
    run = claim(anon, ex, wid)["run_id"]
    tool(anon, ex, "request_user_input", run_id=run, question="摘要用中文还是英文？", idempotency_key=next(KEY))
    key, item = find(client, wid)
    assert key == "needs_you" and item["phase"]["code"] == "needs_answer" and item["action"] == "answer"
    assert item["excerpt"] == {"kind": "question", "text": "摘要用中文还是英文？", "message_id": item["excerpt"]["message_id"]}
    # The user answers in the web app; the executor obtains the answer from the stored context.
    assert client.post(f"/api/work-items/{wid}/inputs", json={"kind": "answer", "text": "中文"}).status_code == 201
    again = claim(anon, ex, wid)
    assert any(i["kind"] == "answer" and i["text"] == "中文" for i in again["context"]["instructions"])
    # A result arrives: new until opened, on any device; opening it is not accepting it.
    assert tool(anon, ex, "report_work_progress", run_id=again["run_id"],
                inputs_through_seq=again["context"]["instructions"][-1]["seq"])["ok"]
    submit(anon, ex, again["run_id"], "中文摘要已完成。")
    key, item = find(client, wid)
    assert key == "new_results" and item["phase"]["code"] == "result_new" and item["action"] == "open_result"
    assert item["excerpt"]["kind"] == "result" and item["excerpt"]["text"] == "中文摘要已完成。" and item["excerpt"]["round"] == 1
    before = updated(wid)
    rid = item["excerpt"]["message_id"]
    assert item["latest_result_message_id"] == rid
    preview = next(c for c in client.get("/api/conversations").json()["items"] if c["id"] == cid)
    assert preview["last_message"]["work_kind"] == "result"
    assert client.get(f"/api/conversations/{cid}/work-items").json()["items"][0]["latest_result_message_id"] == rid
    assert client.post(f"/api/work-items/{wid}/seen", json={"result_message_id": "msg_other"}).json()["phase"]["new_result"]
    seen = client.post(f"/api/work-items/{wid}/seen", json={"result_message_id": rid}).json()
    assert seen["phase"] == {**seen["phase"], "code": "delivered", "new_result": False}
    assert updated(wid) == before
    ov = client.get(f"/api/work-items/{wid}").json()
    assert ov["work_item"]["status"] == "completed" and ov["work_item"]["phase"]["code"] == "delivered"
    assert find(client, wid)[0] == "recent"
    assert ov["work_item"]["latest_result_message_id"] == rid
    # A later addition keeps the delivered round actionable.
    assert client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "再加一张图表"}).status_code == 201
    key, item = find(client, wid)
    assert key == "additions" and item["phase"]["code"] == "additions_pending" and item["action"] == "continue_additions"
    assert item["excerpt"]["kind"] == "addition" and item["excerpt"]["text"] == "再加一张图表"
    assert item["status"] == "completed"  # still the executor's delivered round, not accepted, not reopened


def test_continue_keeps_executor_files_and_switching_says_what_it_interrupts(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    wid = task(client, cid, "季度图表", ex, [note["message_id"]])
    first = claim(anon, ex, wid)
    submit(anon, ex, first["run_id"])
    mats = client.get(f"/api/work-items/{wid}").json()["materials"]
    # Continue with the same executor, no files selected again.
    r = client.post(f"/api/work-items/{wid}/continue", json={"text": "把颜色改成蓝色"})
    assert r.status_code == 200, r.text
    ov = r.json()
    assert ov["work_item"]["executor"]["name"] == "Codex 笔记本" and ov["materials"] == mats
    assert len(ov["results"]) == 1 and ov["latest_result"]["round"] == 1
    second = claim(anon, ex, wid)
    assert second["context"]["latest_result"]["round"] == 1
    # Deliberately switching while it runs: the response names the attempt it ended; one owner remains.
    other = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    sw = client.post(f"/api/work-items/{wid}/continue", json={"executor_token_id": other["id"]}).json()
    assert sw["interrupted_attempt"]["attempt"] == second["attempt"] and sw["interrupted_attempt"]["executor"]["name"] == "Codex 笔记本"
    assert sw["work_item"]["executor"]["name"] == "Claude 台式机" and sw["work_item"]["status"] == "pending"
    late = tool(anon, ex, "submit_work_result", run_id=second["run_id"], summary="旧执行者的结果", idempotency_key=next(KEY))
    assert "no longer current" in late.get("error", ""), late
    assert tool(anon, ex, "list_my_work")["items"] == []
    got = claim(anon, other, wid)
    ctx = got["context"]
    assert [i["text"] for i in ctx["instructions"]][-1] == "把颜色改成蓝色"
    assert ctx["latest_result"]["text"] == "第一版完成。" and ctx["materials"][0]["id"] == note["message_id"]
    assert ctx["resume"]["latest_result"]["round"] == 1


def test_waiting_states_name_their_reason(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)

    def code(wid):
        return find(client, wid)[1]["phase"]

    assert code(task(client, cid, "无人负责"))["code"] == "unassigned"
    silent = make_token(client, "从未连接的执行端", [], permissions=EXECUTOR)
    w_silent = task(client, cid, "等执行端上线", silent)
    p = code(w_silent)
    assert p["code"] == "waiting_executor" and p["executor_presence"] == "never"
    # Being used is not polling (a chat bot holding the token looks the same); reporting status is.
    tool(anon, silent, "list_my_work")
    p = code(w_silent)
    assert p["code"] == "waiting_executor" and p["executor_presence"] == "connected"
    tool(anon, silent, "report_executor_status", status={
        "convault_executor_status": 1, "host_id": "ab" * 16, "capabilities": ["text"], "max_concurrent": 1,
        "measurements": {"unavailable": []}, "workload": {}})
    p = code(w_silent)
    assert p["code"] == "waiting_claim" and p["executor_presence"] == "polling" and p["executor_last_poll_at"]
    # Busy with another task (limit 1): capacity, with the server's reason.
    w1, w2 = task(client, cid, "一", ex), task(client, cid, "二", ex)
    claim(anon, ex, w1)
    p = code(w2)
    assert p["code"] == "waiting_capacity" and "limit is 1" in p["reason"]
    # Needs a capability the executor does not report.
    tool(anon, ex, "report_executor_status", status={
        "convault_executor_status": 1, "host_id": "ef" * 16, "host_label": "小机", "capabilities": ["text"],
        "max_concurrent": 2, "measurements": {"unavailable": []}, "workload": {}})
    r = client.post(f"/api/work-items/{w2}/continue", json={"text": "需要转成视频"})
    assert r.status_code == 200
    with session_scope() as db:
        db.get(WorkItem, w2).requirements = {"capabilities": ["video"]}
    p = code(w2)
    assert p["code"] == "waiting_capability" and p["missing"] == ["video"]
    # A revoked executor.
    client.delete(f"/api/tokens/{silent['id']}")
    assert code(w_silent)["code"] == "executor_unavailable"


def test_background_activity_does_not_reorder(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    old = task(client, cid, "旧任务", ex)
    run = claim(anon, ex, old)
    submit(anon, ex, run["run_id"])
    new = task(client, cid, "新任务")
    before = updated(old)
    # Polling, status reports, opening the result, Steward configuration and indexing requests.
    tool(anon, ex, "list_my_work")
    tool(anon, ex, "get_work_item", work_item_id=old)
    rid = client.get(f"/api/work-items/{old}").json()["latest_result"]["message_id"]
    client.post(f"/api/work-items/{old}/seen", json={"result_message_id": rid})
    configure(client, ex, [cid])
    assert updated(old) == before
    order = [i["work_item_id"] for k in ("in_motion", "recent") for i in view(client)[k]]
    assert order.index(new) < order.index(old)


def test_steward_without_a_polling_executor_says_so(client, anon):
    intake, ex, cid, note, _ = setup(client, anon)
    never = make_token(client, "管家执行端", [], permissions=EXECUTOR)
    configure(client, never, [cid])
    s = client.get("/api/steward").json()
    assert s["executor"]["presence"] == "never" and s["active_run"] is None
    if s["due"]:
        assert client.get("/api/steward").json()["due"]  # stays due; nothing pretends to run it
    tool(anon, never, "list_my_work")  # e.g. the intake bot that also holds the Steward role
    assert client.get("/api/steward").json()["executor"]["presence"] == "connected"
    tool(anon, never, "report_executor_status", status={
        "convault_executor_status": 1, "host_id": "cd" * 16, "capabilities": ["text"], "max_concurrent": 1,
        "measurements": {"unavailable": []}, "workload": {}})
    assert client.get("/api/steward").json()["executor"]["presence"] == "polling"


def test_browser_conversation_and_work_retries_are_atomic(client):
    from concurrent.futures import ThreadPoolExecutor

    def double_post(path, body):
        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(lambda _: client.post(path, json=body), range(2)))
        assert all(r.is_success for r in responses), [r.text for r in responses]
        return [r.json() for r in responses]

    c1, c2 = double_post("/api/conversations", {"title": "share", "client_request_id": "share-create-1"})
    assert c1["id"] == c2["id"]
    path = f"/api/conversations/{c1['id']}/work-items"
    payload = {"title": "task", "instructions": "prepare summary", "client_message_id": "work-create-1"}
    a, b = double_post(path, payload)
    assert a["replayed"] != b["replayed"]
    wid = a["work_item"]["work_item_id"]
    assert b["work_item"]["work_item_id"] == wid
    assert client.post(path, json={**payload, "title": "changed"}).is_client_error
    follow = f"/api/work-items/{wid}/continue"
    a, b = double_post(follow, {"text": "reopen", "client_message_id": "work-continue-1"})
    assert a["replayed"] != b["replayed"]
    a, b = double_post(follow, {"client_message_id": "work-continue-empty"})
    assert a["replayed"] != b["replayed"]
    messages = client.get(f"/api/conversations/{c1['id']}/messages").json()["items"]
    assert [m["text"] for m in messages] == ["prepare summary", "reopen"]


def test_history_page_matches_individual_reads_in_bounded_queries(client, anon):
    from sqlalchemy import event
    from app.services import work

    _, ex, cid, _, _ = setup(client, anon)
    ids = []
    for n in range(8):
        wid = task(client, cid, f"验收 {n}", ex)
        submit(anon, ex, claim(anon, ex, wid)["run_id"], f"交付  {n}")
        ids.append(wid)
    with session_scope() as db:
        items = [db.get(WorkItem, wid) for wid in ids]
        queries = []
        conn = db.connection()

        def record(*args):
            queries.append(1)

        event.listen(conn, "before_cursor_execute", record)
        try:
            batch = work._ContinueBatch(db, items)
            rows = [work.summary(db, w, batch=batch) for w in items]
        finally:
            event.remove(conn, "before_cursor_execute", record)
        assert len(queries) <= 10
        for w, row in zip(items, rows):
            assert row == work.summary(db, w)
            assert batch.excerpts[w.latest_result_message_id] == work._excerpt(db, w, row["phase"])


def test_continue_counts_before_paging_and_keeps_old_question(client, anon):
    from datetime import timedelta
    from app import clock

    _, ex, cid, _, _ = setup(client, anon)
    old = task(client, cid, "仍需回答", ex)
    tool(anon, ex, "request_user_input", run_id=claim(anon, ex, old)["run_id"],
         question="是否分地区统计？", idempotency_key=next(KEY))
    now = clock.now()

    def seed(start, stop, status):
        with session_scope() as db:
            for i in range(start, stop):
                db.add(WorkItem(id=f"wi_{status}_{i:03}", conversation_id=cid, title=str(i),
                                created_by={"kind": "user"}, status=status, updated_at=now,
                                waiting={"expires_at": (now + timedelta(hours=1)).isoformat()}
                                if status == "waiting_for_user" else None))

    def read(page=1):
        r = client.get("/api/work-items/continue", params={"needs_you": page})
        assert r.status_code == 200, r.text
        data = r.json()
        return data["attention"], {s["key"]: s for s in data["sections"]}

    for n in (149, 150, 151):
        seed(0 if n == 149 else n - 1, n, "completed")
        count, sections = read()
        assert count == 1, n
        assert sections["needs_you"]["items"][0]["excerpt"]["text"] == "是否分地区统计？"
        assert len(sections["recent"]["items"]) == 10

    seed(0, 150, "waiting_for_user")
    ids = []
    for page in range(1, 7):
        count, sections = read(page)
        group = sections["needs_you"]
        assert count == group["total"] == 151 and group["page"] == page
        assert group["page_size"] == 30
        ids.extend(w["work_item_id"] for w in group["items"])
    assert ids == [f"wi_waiting_for_user_{i:03}" for i in range(150)] + [old]
    assert read(999)[1]["needs_you"]["page"] == 6
    assert client.get("/api/work-items/continue?needs_you=0").status_code == 422


def test_continue_respects_viewer_scope_and_expiry(client, anon):
    from app.security.auth import Principal
    from app.services.work import continue_list

    _, ex, cid, _, _ = setup(client, anon)
    old = task(client, cid, "尚未过期", ex)
    tool(anon, ex, "request_user_input", run_id=claim(anon, ex, old)["run_id"],
         question="继续吗？", idempotency_key=next(KEY))
    with session_scope() as db:
        db.add(WorkItem(conversation_id=cid, title="已过期", created_by={"kind": "user"},
                        status="waiting_for_user", waiting={"expires_at": "2000-01-01T00:00:00Z"}))
    with session_scope() as db:
        viewer = continue_list(db, Principal(kind="user", user_id=1, space_role="viewer"))
        assert viewer["attention"] == 0
        rows = {w["work_item_id"]: w for s in viewer["sections"] for w in s["items"]}
        assert rows[old]["action"] == "follow"
        assert any(w["status"] == "cancelled" for w in rows.values())
        hidden = continue_list(db, Principal(kind="user", user_id=1, conversation_ids=frozenset()))
        assert hidden["attention"] == 0 and all(not s["items"] for s in hidden["sections"])
    assert client.get("/api/work-items/continue").json()["attention"] == 1


def test_progress_only_uses_the_current_assignment_receipt(client, anon):
    from datetime import timedelta
    from sqlalchemy import event
    from app import clock
    from app.models import ToolTrace
    from app.services import work

    _, ex, cid, _, _ = setup(client, anon)
    wid = task(client, cid, "派单", ex)
    other = task(client, cid, "另一张任务卡", ex)
    start = updated(wid)
    with session_scope() as db:
        def record(**kwargs):
            values = dict(created_at=clock.now(), work_item_id=wid, conversation_id=cid, token_id=ex["id"],
                          source="webhook", tool_name="webhook:work_assigned", ok=True)
            db.add(ToolTrace(**{**values, **kwargs}))

        record(created_at=start - timedelta(seconds=1))
        record(summary={"occurred_at": (start - timedelta(minutes=1)).isoformat()})  # late retry
        record(token_id="another")
        record(conversation_id="another")
        record(tool_name="webhook:attention")
        record(work_item_id=other)
        record(source="agent")
        inspection = dict(source="mcp", tool_name="assess_work_item")
        record(**inspection, ok=False)
        record(**inspection, token_id="another")
        record(**inspection, conversation_id="another")
        record(**inspection, created_at=start - timedelta(seconds=1))
    assert "assessed_at" not in find(client, wid)[1]["phase"]
    assert not find(client, wid)[1]["phase"].get("wake_receipt")
    assert find(client, other)[1]["phase"]["wake_receipt"]["ok"]
    with session_scope() as db:
        record_time = clock.now()
        db.add(ToolTrace(created_at=record_time, work_item_id=wid, conversation_id=cid, token_id=ex["id"],
                         **inspection, ok=True))
        db.add_all(ToolTrace(created_at=record_time, work_item_id=wid, conversation_id=cid, token_id=ex["id"],
                             source="webhook", tool_name="webhook:manual", ok=ok,
                             error_message=None if ok else "private failure detail") for ok in (True, False))
    first = find(client, wid)[1]["phase"]["wake_receipt"]
    assert first == {"ok": False, "at": work.iso(record_time)}
    with session_scope() as db:
        rows = [{"work_item_id": id_, "phase": {"code": "waiting_claim"}} for id_ in (wid, other)]
        queries = []
        conn = db.connection()
        def count(*args):
            queries.append(1)
        event.listen(conn, "before_cursor_execute", count)
        try:
            work._attach_wake_receipts(db, rows)
        finally:
            event.remove(conn, "before_cursor_execute", count)
        assert len(queries) == 1
        assert rows[0]["phase"]["assessed_at"] == work.iso(record_time)
        assert "assessed_at" not in rows[1]["phase"]
        assert [row["phase"]["wake_receipt"]["ok"] for row in rows] == [False, True]
    claim(anon, ex, wid)
    running = find(client, wid)[1]["phase"]
    assert running["code"] == "running" and running["claimed_at"] and not running.get("wake_receipt")
    assert "assessed_at" not in running


def test_task_filter_pages_keep_scope_order_and_actions(client, anon):
    from app import clock
    from app.security.auth import Principal
    from app.services.work import find as find_tasks

    _, ex, cid, _, _ = setup(client, anon)
    prompt = task(client, cid, "复核本季度清单", ex)
    tool(anon, ex, "request_user_input", run_id=claim(anon, ex, prompt)["run_id"],
         question="是否合并？", idempotency_key=next(KEY))
    archived = new_conversation(client, "复核存档")["id"]
    task(client, archived, "复核存档任务")
    assert client.patch(f"/api/conversations/{archived}", json={"archived": True}).status_code == 200
    now = clock.now()
    with session_scope() as db:
        for i in range(61):
            db.add(WorkItem(id=f"wi_filter_{i:03}", conversation_id=cid, title=f"复核项目 {i}",
                            status="completed", created_by={"kind": "user"}, updated_at=now))
    def read(page):
        r = client.get("/api/work-items", params={"q": " 复核 ", "page": page, "limit": 50})
        assert r.status_code == 200, r.text
        return r.json()

    first, second = read(1), read(2)
    assert first["total"] == second["total"] == 62
    assert first["page_size"] == len(first["items"]) == 50
    assert second["page"] == read(999)["page"] == 2
    assert [w["work_item_id"] for w in first["items"] + second["items"]] == [
        *(f"wi_filter_{i:03}" for i in range(61)), prompt]
    assert second["items"][-1]["action"] == "answer"
    assert second["items"][-1]["excerpt"]["text"] == "是否合并？"
    assert client.get("/api/work-items?page=0").status_code == 422
    with session_scope() as db:
        viewer = Principal(kind="user", user_id=1, space_role="viewer")
        result = find_tasks(db, viewer, query="复核本季度", page=1)
        assert result["items"][0]["action"] == "follow"
        other = Principal(kind="user", user_id=1, conversation_ids=frozenset())
        assert find_tasks(db, other, query="复核", page=1)["total"] == 0
    assert client.patch(f"/api/conversations/{cid}", json={"archived": True}).status_code == 200
    assert read(2)["total"] == 0
