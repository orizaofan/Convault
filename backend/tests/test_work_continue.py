"""Continuing work from the web app: the 任务 view groups tasks by what the user can do next, from the
task records alone; a delivered result is "new" until opened on any device (opening is not accepting);
continuing keeps the executor and the files; switching executors says what it interrupts; waiting
states name their real reason; background activity never makes a task look recently active."""

from __future__ import annotations

from app.db import session_scope
from app.models import WorkItem

from .conftest import make_token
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
