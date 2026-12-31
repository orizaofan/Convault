"""Switching agents without a manual handoff: a fresh executor reconstructs the task from Convault's
records (resume) and continues from the latest result; an optional handoff note cites its sources and
is marked out of date when the records move on; deleted sources erase what cited them."""

from __future__ import annotations

import hashlib
import json
from datetime import datetime, timedelta, timezone

from app.db import session_scope
from app.models import Message, WorkItem
from app.services.work import handoff_view

from .conftest import make_token
from .test_recorder import tool, upload_file
from .test_work import EXECUTOR, setup


def test_fresh_agent_continues_from_the_latest_result(client, anon):
    intake, ex_a, cid, note, data = setup(client, anon, executor_name="Codex 笔记本")
    ex_b = make_token(client, "Claude 台式机", [], permissions=EXECUTOR)
    w = tool(anon, intake, "create_work_item", conversation_id=cid, title="封面动画", objective="做一段 5 秒的封面动画",
             instructions="用附件的配色做封面动画。", material_ids=[note["message_id"]], executor="Codex 笔记本",
             idempotency_key="rs-key-0001")
    wid = w["work_item"]["work_item_id"]
    run = tool(anon, ex_a, "claim_work_item", work_item_id=wid, idempotency_key="rs-key-0002")["run_id"]
    v1 = b"GIF89a synthetic v1"
    up, _ = upload_file(anon, ex_a, cid, "cover.gif", v1, "rs-key-0003")
    res = tool(anon, ex_a, "submit_work_result", run_id=run, summary="第一版完成。", upload_ids=[up],
               idempotency_key="rs-key-0004", next_step="等用户确认节奏")
    v1_id = res["files"][0]["attachment_id"]

    # Optional note: facts and decisions must cite sources; decisions cite the user's own inputs.
    cont = tool(anon, intake, "continue_work_item", work_item_id=wid, text="节奏放慢一点。", idempotency_key="rs-key-0005")
    follow = cont["instructions"][1]["message_id"]
    run2 = tool(anon, ex_a, "claim_work_item", work_item_id=wid, idempotency_key="rs-key-0006")["run_id"]
    assert "needs sources" in tool(anon, ex_a, "write_handoff_note", run_id=run2, facts=[{"text": "无来源"}])["error"]
    assert "must cite the user's" in tool(anon, ex_a, "write_handoff_note", run_id=run2,
                                           decisions=[{"text": "用 GIF", "sources": [v1_id]}])["error"]
    assert "credentials or download links" in tool(anon, ex_a, "write_handoff_note", run_id=run2,
                                                    suggestions=[{"text": "see /dl/abcdefghijklmnop"}])["error"]
    assert tool(anon, ex_a, "report_work_progress", run_id=run2, inputs_through_seq=cont["instructions"][1]["seq"])["ok"]
    hn = tool(anon, ex_a, "write_handoff_note", run_id=run2,
              facts=[{"text": "第一版 cover.gif 已交付", "sources": [v1_id]},
                     {"text": "配色来自用户提供的附件", "sources": [note["message_id"]]}],
              decisions=[{"text": "用户要求放慢节奏", "sources": [follow]}],
              suggestions=[{"text": "可以试 12fps"}], next_step="把帧间隔从 80ms 调到 120ms")
    assert hn["saved"] and hn["handoff_note"]["current"], hn

    # An edit one second before the note can look later in an eastward
    # offset. An edit after the note can look earlier in a westward offset.
    with session_scope() as db:
        item = db.get(WorkItem, wid)
        source = db.get(Message, note["message_id"])
        written = datetime.fromisoformat(item.handoff["written_at"])
        source.edited_at = (written - timedelta(seconds=1)).astimezone(timezone(timedelta(hours=8)))
        assert handoff_view(db, item)["current"]
        source.edited_at = (written + timedelta(seconds=1)).astimezone(timezone(timedelta(hours=-8)))
        assert not handoff_view(db, item)["current"]
        db.rollback()

    # The previous agent vanishes (its token is revoked); the user switches agents with one call.
    assert client.delete(f"/api/tokens/{ex_a['id']}").status_code in (200, 204)
    sw = tool(anon, intake, "continue_work_item", work_item_id=wid, executor="Claude 台式机", idempotency_key="rs-key-0007")
    assert sw["work_item"]["executor"]["name"] == "Claude 台式机", sw
    # A decision arrives after the note was written: the note says it is out of date.
    tool(anon, intake, "add_work_input", work_item_id=wid, kind="decision", text="保留原来的配色，不要改。",
         idempotency_key="rs-key-0008")

    cl = tool(anon, ex_b, "claim_work_item", work_item_id=wid, idempotency_key="rs-key-0009")
    r = cl["context"]["resume"]
    assert r["objective"] == "做一段 5 秒的封面动画"
    assert [q["text"] for q in r["requirements"]] == ["用附件的配色做封面动画。", "节奏放慢一点。"]
    assert [d["text"] for d in r["decisions"]] == ["保留原来的配色，不要改。"]
    assert r["latest_result"]["round"] == 1 and r["latest_result"]["files"][0]["attachment_id"] == v1_id
    assert r["latest_result"]["files"][0]["sha256"] == hashlib.sha256(v1).hexdigest()
    assert r["next_step"] == "把帧间隔从 80ms 调到 120ms"
    note_v = r["handoff_note"]
    assert note_v["current"] is False and "added after it was written" in note_v["out_of_date_because"][0]
    assert note_v["suggestions"] == [{"text": "可以试 12fps"}] and note_v["written_by"]["token_name"] == "Codex 笔记本"
    compact = tool(anon, ex_b, "claim_work_item", work_item_id=wid, idempotency_key="rs-key-0009",
                   context_mode="focused")
    assert compact["replayed"] and compact["lease_token"] == cl["lease_token"]
    ctx = compact["context"]
    assert len(json.dumps(ctx)) < len(json.dumps(cl["context"]))
    assert ctx["focus"]["latest_input"]["preview"] == "保留原来的配色，不要改。"
    assert ctx["resume"]["handoff_note"] == note_v
    assert not {"runs", "history", "results"} & ctx.keys()
    for field in ("instructions", "materials", "current_run", "latest_result"):
        assert ctx[field] == cl["context"][field]
    assert tool(anon, ex_b, "get_work_item", work_item_id=wid)["results"] == cl["context"]["results"]
    # Materials are references: the fresh agent downloads the originals by id, nothing is re-uploaded.
    got = tool(anon, ex_b, "get_attachment", attachment_id=v1_id)
    assert got["sha256"] == hashlib.sha256(v1).hexdigest()

    # It continues from the latest result: version 2 revises version 1.
    v2 = b"GIF89a synthetic v2 slower"
    up2, _ = upload_file(anon, ex_b, cid, "cover.gif", v2, "rs-key-0010")
    res2 = tool(anon, ex_b, "submit_work_result", run_id=cl["run_id"], summary="第二版：节奏放慢，配色不变。",
                upload_ids=[up2], idempotency_key="rs-key-0011", inputs_through_seq=ctx["instructions"][-1]["seq"],
                revisions=[{"upload_id": up2, "revises_attachment_id": v1_id, "change_note": "放慢节奏"}])
    assert res2["saved"], res2
    r2 = tool(anon, intake, "get_work_item", work_item_id=wid)["resume"]
    assert r2["latest_result"]["round"] == 2 and r2["latest_result"]["files"][0]["revision"]
    assert r2["outstanding"]["not_yet_incorporated_seqs"] == []
    assert "a newer result exists" in r2["handoff_note"]["out_of_date_because"]

    # Deleting a cited source erases the entry that cited it.
    assert client.delete(f"/api/messages/{note['message_id']}").status_code == 200
    h = tool(anon, intake, "get_work_item", work_item_id=wid)["resume"]["handoff_note"]
    assert "配色来自用户提供的附件" not in str(h) and any(f.get("erased") for f in h["facts"])
