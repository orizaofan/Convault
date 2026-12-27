"""A synthesis must not wait silently for a branch that nobody is carrying forward."""
from datetime import timedelta

import pytest

from app import clock
from app.db import tenant_session
from app.messaging import apple_push, feishu_notify
from app.models import WorkItem
from app.services import stuck, work

from .test_collaboration_flow import deliver, setup
from .test_work import tool

KEY = iter(f"stuck-key-{i:05d}" for i in range(100000))


@pytest.fixture
def notes(monkeypatch):
    sent = []
    monkeypatch.setattr(apple_push, "queue", lambda db, s, w, kind, event: sent.append(("push", kind)))
    monkeypatch.setattr(feishu_notify, "work_notice", lambda db, w, kind, event: sent.append(("feishu", kind)))
    return sent


@pytest.fixture
def ahead(monkeypatch):
    real = clock.now
    return lambda **delta: monkeypatch.setattr(clock, "now", lambda: real() + timedelta(**delta))


def start(client, anon):
    cid, tokens, _, body = setup(client)
    ov = client.post(f"/api/conversations/{cid}/collaborations", json=body).json()
    branches = [b["work_item_id"] for b in ov["collaboration"]["branches"]]
    return tokens, ov["work_item"]["work_item_id"], branches


def claim(anon, token, wid):
    run = tool(anon, token, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    assert run.get("claimed"), run
    return run["run_id"]


def fail(anon, token, wid):
    saved = tool(anon, token, "submit_work_result", run_id=claim(anon, token, wid), summary="No source data",
                 outcome="failed", idempotency_key=next(KEY))
    assert saved["saved"], saved


def listed(client):
    data = client.get("/api/work-items/continue").json()
    return data["attention"], {w["work_item_id"]: (s["key"], w.get("stuck")) for s in data["sections"] for w in s["items"]}


def sweep():
    with tenant_session(1) as db:
        return stuck.notify_interrupted(db)


def test_failed_branch_needs_attention_until_retried(client, anon):
    tokens, final, (a, b) = start(client, anon)
    assert listed(client)[0] == 0
    fail(anon, tokens[1], b)
    attention, rows = listed(client)
    assert attention == 1 and rows[final][0] == "in_motion"
    assert rows[b] == ("stuck", {"reason": "failed", "synthesis_id": final, "synthesis_title": "Final report", "can_skip": True})
    assert client.get(f"/api/work-items/{b}").json()["stuck"]["reason"] == "failed"
    assert client.get(f"/api/work-items/{final}").json()["collaboration"]["stuck"] == {b: "failed"}
    # Reading the failure is not handling it.
    result = client.get(f"/api/work-items/{b}").json()["work_item"]["latest_result_message_id"]
    client.post(f"/api/work-items/{b}/seen", json={"result_message_id": result})
    assert listed(client)[1][b][0] == "stuck"
    assert client.post(f"/api/work-items/{b}/continue", json={"client_message_id": "retry"}).status_code == 200
    attention, rows = listed(client)
    assert attention == 0 and rows[b] == ("in_motion", None)
    assert "stuck" not in client.get(f"/api/work-items/{b}").json()


def test_skipping_the_stuck_branch_releases_the_synthesis(client, anon):
    tokens, final, (a, b) = start(client, anon)
    deliver(anon, tokens[0], a, "first-one")
    fail(anon, tokens[1], b)
    r = client.post(f"/api/work-items/{final}/collaboration/omit", json={"branch_ids": [b], "reason": "Skipped"})
    assert r.status_code == 200, r.text
    assert r.json()["stuck"] == {}
    assert listed(client)[0] == 0
    claim(anon, tokens[2], final)


def test_the_last_source_cannot_be_skipped(client, anon):
    tokens, final, (a, b) = start(client, anon)
    client.post(f"/api/work-items/{final}/collaboration/omit", json={"branch_ids": [a], "reason": "Skipped"})
    fail(anon, tokens[1], b)
    assert listed(client)[1][b][1]["can_skip"] is False


def test_expired_question_is_announced_and_keeps_the_question(client, anon, notes, ahead):
    tokens, final, (a, b) = start(client, anon)
    tool(anon, tokens[1], "request_user_input", run_id=claim(anon, tokens[1], b), question="A or B?", idempotency_key=next(KEY))
    notes.clear()
    ahead(hours=73)
    with tenant_session(1) as db:
        assert work.settle_due_questions(db) == 1
    assert notes == [("push", "question_expired"), ("feishu", "question_expired")]
    with tenant_session(1) as db:
        assert stuck.current(db.get(WorkItem, b), "question_expired")
        # The same expiry on an ordinary task is not a stuck collaboration.
        assert stuck.find(db, [a, b])[b]["reason"] == "question_expired"
    row = next(w for s in client.get("/api/work-items/continue").json()["sections"] if s["key"] == "stuck" for w in s["items"])
    assert row["excerpt"]["text"] == "A or B?"
    r = client.post(f"/api/work-items/{b}/continue", json={"text": "Use A", "client_message_id": "late-answer"})
    assert r.status_code == 200 and listed(client)[0] == 0


def test_interrupted_attempt_waits_out_a_restart_and_is_announced_once(client, anon, notes, ahead):
    tokens, final, (a, b) = start(client, anon)
    claim(anon, tokens[1], b)
    ahead(minutes=12)  # the ten-minute lease lapsed, but the runner may still come back
    assert sweep() == 0 and listed(client)[1][b][0] == "in_motion"
    ahead(minutes=21)
    assert listed(client)[1][b] == ("stuck", {"reason": "interrupted", "synthesis_id": final,
                                              "synthesis_title": "Final report", "can_skip": True})
    assert sweep() == 1 and sweep() == 0
    assert notes == [("push", "stalled"), ("feishu", "stalled")]
    with tenant_session(1) as db:
        item = db.get(WorkItem, b)
        assert stuck.current(item, "stalled", item.current_run_id) and not stuck.current(item, "stalled", "run_old")
    claim(anon, tokens[1], b)
    assert sweep() == 0 and listed(client)[0] == 0
    with tenant_session(1) as db:
        assert not stuck.current(db.get(WorkItem, b), "stalled")


def test_interrupted_coordinator_is_stuck_without_a_skip(client, anon, notes, ahead):
    tokens, final, branches = start(client, anon)
    for i, b in enumerate(branches):
        deliver(anon, tokens[i], b, f"delivery-{i}")
    claim(anon, tokens[2], final)
    ahead(minutes=21)
    assert listed(client)[1][final] == ("stuck", {"reason": "interrupted", "synthesis_id": None,
                                                  "synthesis_title": None, "can_skip": False})


def test_declined_cancelled_and_revoked_branches(client, anon):
    tokens, final, (a, b) = start(client, anon)
    r = tool(anon, tokens[0], "decline_work_item", work_item_id=a, reason="No browser here", idempotency_key=next(KEY))
    assert r["saved"], r
    client.post(f"/api/work-items/{b}/cancel", json={})
    attention, rows = listed(client)
    assert attention == 2 and rows[a][1]["reason"] == "declined" and rows[b][1]["reason"] == "cancelled"
    client.post(f"/api/work-items/{a}/inputs", json={"kind": "follow_up", "text": "No browser needed"})
    assert listed(client)[1][a][0] == "in_motion"  # the new input gives the executor another chance
    assert client.delete(f"/api/tokens/{tokens[0]['id']}").status_code < 300
    assert listed(client)[1][a][1]["reason"] == "unavailable"
    # Nothing waits any more once the synthesis itself is cancelled.
    client.post(f"/api/work-items/{final}/cancel", json={})
    assert listed(client)[0] == 0


def test_ordinary_tasks_keep_their_sections(client, anon, notes, ahead):
    cid, tokens, _, _ = setup(client)
    wid = client.post(f"/api/conversations/{cid}/work-items", json={
        "title": "Single", "instructions": "Do it", "executor_token_id": tokens[0]["id"]}).json()["work_item"]["work_item_id"]
    claim(anon, tokens[0], wid)
    ahead(hours=1)
    assert sweep() == 0 and not notes and listed(client) == (0, {wid: ("in_motion", None)})


def test_viewers_see_no_stuck_section(client, anon):
    from app.security.auth import Principal

    tokens, final, (a, b) = start(client, anon)
    fail(anon, tokens[1], b)
    with tenant_session(1) as db:
        view = work.continue_list(db, Principal(kind="user", user_id=1, username="v", role="user", space_role="viewer"))
    assert view["attention"] == 0 and not next(s for s in view["sections"] if s["key"] == "stuck")["items"]


def test_expired_question_notice_after_omission(client, anon, notes, ahead):
    tokens, final, (a, b) = start(client, anon)
    tool(anon, tokens[1], "request_user_input", run_id=claim(anon, tokens[1], b),
         question="A or B?", idempotency_key=next(KEY))
    ahead(hours=73)
    with tenant_session(1) as db:
        assert work.settle_due_questions(db) == 1
    r = client.post(f"/api/work-items/{final}/collaboration/omit", json={"branch_ids": [b], "reason": "Skipped"})
    assert r.status_code == 200 and r.json()["stuck"] == {}
    with tenant_session(1) as db:
        assert b not in stuck.find(db, [b])
        assert not stuck.current(db.get(WorkItem, b), "question_expired")
