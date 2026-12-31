"""A → B → A continuation (2026-11-14, acceptance scenario 3), with scripted executors (not models): A
delivers; the user adds a requirement and reassigns to B; B claims and gets the requirement and A's result;
an input arrives while B works and blocks completion until handled; the task goes back to
A, who sees it. Materials are neither lost nor duplicated; no next step outlives the work it described."""

from __future__ import annotations

from .conftest import make_token
from .test_recorder import tool
from .test_work import EXECUTOR, setup
from .test_work_continue import task

KEY = iter(f"chain-key-{i:05d}" for i in range(100000))


def test_a_to_b_to_a(client, anon):
    _, a, cid, note, _ = setup(client, anon)
    b = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    wid = task(client, cid, "季度摘要", a, material_ids=[note["message_id"], note["attachments"][0]["attachment_id"]])

    def ov():
        return client.get(f"/api/work-items/{wid}").json()

    # A delivers, leaving a next step.
    ra = tool(anon, a, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))["run_id"]
    tool(anon, a, "submit_work_result", run_id=ra, summary="第一稿", next_step="补充图表", idempotency_key=next(KEY))
    assert ov()["work_item"]["next_step"] == "补充图表"

    # The user adds a requirement and hands it to B. Until B claims, nothing says it is running.
    assert client.post(f"/api/work-items/{wid}/continue", json={"text": "加一张趋势图", "executor_token_id": b["id"]}).status_code == 200
    o = ov()
    assert o["work_item"]["status"] == "pending" and o["work_item"]["executor"]["token_id"] == b["id"]
    assert o["work_item"]["phase"]["code"] in ("waiting_claim", "waiting_executor") and o["current_run"] is None
    assert o["work_item"]["next_step"] == "补充图表"  # A's, about the delivered round: shown until a new round

    # B claims: it gets the objective, A's result, the new requirement and the original materials, once each.
    cb = tool(anon, b, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    ctx = tool(anon, b, "get_work_item", work_item_id=wid)
    assert any(i["text"] == "加一张趋势图" for i in cb["context"]["instructions"])
    assert ctx["latest_result"]["text"] == "第一稿", ctx["latest_result"]
    ids = [m.get("id") or m.get("message_id") or m.get("attachment_id") for m in ctx["materials"]]
    assert len(ids) == len(set(ids)) and note["message_id"] in ids, ctx["materials"]
    assert ov()["work_item"]["phase"]["code"] == "running"

    # An input arrives while B works; B submits against the earlier watermark.
    seen = max(i["seq"] for i in cb["context"]["instructions"])  # what B was shown at its claim
    client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "标题用中文"})
    res = tool(anon, b, "submit_work_result", run_id=cb["run_id"], summary="第二稿：加了趋势图", idempotency_key=next(KEY),
               inputs_through_seq=seen)
    assert "PENDING_INPUTS" in res["error"]
    assert ov()["work_item"]["status"] == "in_progress"
    pending = tool(anon, b, "report_work_progress", run_id=cb["run_id"])["new_inputs"]
    assert [x["text"] for x in pending] == ["加一张趋势图", "标题用中文"]
    saved = tool(anon, b, "submit_work_result", run_id=cb["run_id"], summary="第二稿：加了中文趋势图",
                 inputs_through_seq=pending[-1]["seq"], idempotency_key=next(KEY))
    assert saved["saved"] and not saved["not_incorporated"]
    assert ov()["work_item"]["next_step"] is None

    # A receives the complete, acknowledged record.
    assert client.post(f"/api/work-items/{wid}/continue", json={"executor_token_id": a["id"]}).status_code == 200
    ca = tool(anon, a, "claim_work_item", work_item_id=wid, idempotency_key=next(KEY))
    assert any(i["seq"] == pending[-1]["seq"] and i["text"] == "标题用中文" for i in ca["context"]["instructions"])
    assert [r["text"] for r in ca["context"]["results"]] == ["第一稿", "第二稿：加了中文趋势图"], ca["context"]["results"]
    ids = [m.get("id") or m.get("message_id") or m.get("attachment_id") for m in ca["context"]["materials"]]
    assert len(ids) == len(set(ids)) and note["message_id"] in ids, ca["context"]["materials"]
    assert ov()["work_item"]["next_step"] is None
