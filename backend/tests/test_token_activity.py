"""Observed activity in Settings: executor check-ins, live attempts and a pending Steward pass are reported
from structured records only; ordinary token use is not a check-in."""

from __future__ import annotations

from app import clock as clock_mod

from .conftest import make_token, new_conversation
from .test_capacity import status
from .test_recorder import tool
from .test_steward import claim, configure
from .test_work import EXECUTOR


def listed(client, tok_id):
    return next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == tok_id)


def test_check_in_is_separate_from_ordinary_use(client, anon):
    a = new_conversation(client, "资料")
    ex = make_token(client, "执行端", [a["id"]], permissions=EXECUTOR)
    t = listed(client, ex["id"])
    assert t["last_check_in_at"] is None and t["running"] == {"work": 0, "steward": False}
    assert t["last_mcp_success_at"] is None
    tool(anon, ex, "list_conversations")  # an ordinary request
    t = listed(client, ex["id"])
    assert t["last_mcp_success_at"] is not None
    assert t["last_used_at"] is not None and t["last_check_in_at"] is None
    tool(anon, ex, "report_executor_status", status=status(["text"]))
    assert listed(client, ex["id"])["last_check_in_at"] is not None


def test_running_counts_live_leases_and_badge_pending(client, anon):
    a = new_conversation(client, "整理范围")
    ex = make_token(client, "管家执行端", [], permissions=EXECUTOR)
    assert client.get("/api/steward/badge").json()["pending"] is False  # not configured
    aid = configure(client, ex, [a["id"]])["assignment_id"]
    b = client.get("/api/steward/badge").json()
    assert b["pending"] is True and b["running"] is False
    assert claim(anon, ex, aid)["claimed"]
    b = client.get("/api/steward/badge").json()
    assert b["pending"] is False and b["running"] is True
    assert listed(client, ex["id"])["running"]["steward"] is True
    # A pass whose lease ran out is not running: the work is pending again.
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(minutes=600)
    b = client.get("/api/steward/badge").json()
    assert b["pending"] is True and b["running"] is False
    assert listed(client, ex["id"])["running"]["steward"] is False


def test_paused_steward_is_never_pending(client, anon):
    a = new_conversation(client, "暂停")
    ex = make_token(client, "暂停执行端", [], permissions=EXECUTOR)
    configure(client, ex, [a["id"]], paused=True)
    assert client.get("/api/steward/badge").json() == {"attention": False, "open_proposals": 0, "pending": False, "running": False}


def test_claims_are_recorded_apart_from_check_ins(client, anon):
    a = new_conversation(client, "任务会话")
    ex = make_token(client, "只领取的执行端", [a["id"]], permissions=EXECUTOR)
    assert listed(client, ex["id"])["last_claim_at"] is None
    wid = client.post(f"/api/conversations/{a['id']}/work-items", json={
        "title": "合成任务", "instructions": "写一行。", "executor_token_id": ex["id"]}).json()["work_item"]["work_item_id"]
    run = tool(anon, ex, "claim_work_item", work_item_id=wid, idempotency_key="claim-activity-1")["run_id"]
    tool(anon, ex, "submit_work_result", run_id=run, summary="完成。", idempotency_key="res-activity-1")
    t = listed(client, ex["id"])
    # Completed work without ever reporting executor status: a claim, no check-in, nothing running.
    assert t["last_claim_at"] is not None and t["last_check_in_at"] is None
    assert t["running"] == {"work": 0, "steward": False}
    # The conversation's agent panel lists the claim for this conversation only, and keeps it after
    # the token is revoked.
    b = new_conversation(client, "别的会话")
    here = client.get(f"/api/conversations/{a['id']}/agent-access").json()["claims"]
    assert [(c["token_id"], c["count"], c["active"]) for c in here] == [(ex["id"], 1, True)]
    assert here[0]["last_claimed_at"] == t["last_claim_at"]
    assert client.get(f"/api/conversations/{b['id']}/agent-access").json()["claims"] == []
    client.delete(f"/api/tokens/{ex['id']}")
    here = client.get(f"/api/conversations/{a['id']}/agent-access").json()["claims"]
    assert [(c["name"], c["count"], c["active"]) for c in here] == [("只领取的执行端", 1, False)]
