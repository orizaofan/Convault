"""Tests for 2026-11-21 features: PDF previews, audio MIME detection, auto-indexing,
new-conversation token grants, and scheduled/recurring work items."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from datetime import datetime, timedelta, timezone
from threading import Event

import pytest

from app import clock as clock_mod
from app.db import session_scope
from app.models import AttachmentContent
from app.services import schedules, work

from . import samples
from .conftest import make_token, new_conversation, send, upload


def test_pdf_info_and_page_preview_and_cleanup(client, anon, worker):
    conv = new_conversation(client, "PDF 预览测试")
    other = new_conversation(client, "隔离会话")
    pdf = upload(client, conv["id"], "contract.pdf", samples.pdf())
    txt = upload(client, conv["id"], "note.txt", b"hello world", "text/plain")
    send(client, conv["id"], "附上 PDF", [pdf["id"], txt["id"]])

    # Metadata reports preview="pdf" while keeping previewable_image=False (still a file card).
    got = client.get(f"/api/attachments/{pdf['id']}").json()
    assert got["preview"] == "pdf" and got["previewable_image"] is False

    info = client.get(f"/api/attachments/{pdf['id']}/pdf")
    assert info.status_code == 200 and info.json()["page_count"] >= 1

    p1 = client.get(f"/api/attachments/{pdf['id']}/pdf/pages/1?dpi=150")
    assert p1.status_code == 200
    assert p1.headers["content-type"] == "image/webp"
    assert p1.content[:4] == b"RIFF" and b"WEBP" in p1.content[:16]

    # Invalid / out-of-range / non-PDF checks
    assert client.get(f"/api/attachments/{pdf['id']}/pdf/pages/abc").status_code == 400
    assert client.get(f"/api/attachments/{pdf['id']}/pdf/pages/999").status_code == 404
    assert client.get(f"/api/attachments/{txt['id']}/pdf").status_code == 415

    # Scoped token for `other` cannot see `conv`'s PDF
    scoped = client.post("/api/tokens", json={"name": "other-only", "conversation_ids": [other["id"]], "expires_in_days": 7}).json()
    h_other = {"Authorization": f"Bearer {scoped['token']}"}
    assert anon.get(f"/api/attachments/{pdf['id']}/pdf", headers=h_other).status_code == 404
    assert anon.get(f"/api/attachments/{pdf['id']}/pdf/pages/1", headers=h_other).status_code == 404

    # Deleting the attachment revokes preview immediately and purges derived files
    assert client.delete(f"/api/attachments/{pdf['id']}").status_code == 200
    assert client.get(f"/api/attachments/{pdf['id']}/pdf").status_code == 404
    assert client.get(f"/api/attachments/{pdf['id']}/pdf/pages/1").status_code == 404
    worker.drain()


def test_audio_webm_disambiguation_and_inline_view(client):
    conv = new_conversation(client, "语音速记")
    # Minimal EBML/WebM magic header: 1A 45 DF A3 ...
    webm_bytes = b"\x1a\x45\xdf\xa3" + b"\x00" * 64
    att = upload(client, conv["id"], "语音速记-01.webm", webm_bytes, "audio/webm;codecs=opus")
    send(client, conv["id"], "", [att["id"]])
    meta = client.get(f"/api/attachments/{att['id']}").json()
    assert meta["detected_mime"] == "audio/webm"
    assert meta["preview"] == "audio"
    view = client.get(f"/api/attachments/{att['id']}/view")
    assert view.status_code == 200
    assert view.headers["content-type"] == "audio/webm"
    assert view.headers["content-disposition"].startswith("inline;")

    # Universal 16kHz mono PCM WAV must normalize audio/x-wav -> audio/wav for iOS Safari / cross-browser playback
    wav_bytes = (
        b"RIFF" + (36 + 32).to_bytes(4, "little") + b"WAVE"
        + b"fmt " + (16).to_bytes(4, "little")
        + (1).to_bytes(2, "little") + (1).to_bytes(2, "little")
        + (16000).to_bytes(4, "little") + (32000).to_bytes(4, "little")
        + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
        + b"data" + (32).to_bytes(4, "little") + b"\x00" * 32
    )
    wav_att = upload(client, conv["id"], "语音速记-02.wav", wav_bytes, "audio/wav")
    send(client, conv["id"], "", [wav_att["id"]])
    wav_meta = client.get(f"/api/attachments/{wav_att['id']}").json()
    assert wav_meta["detected_mime"] == "audio/wav"
    assert wav_meta["preview"] == "audio"
    wav_view = client.get(f"/api/attachments/{wav_att['id']}/view")
    assert wav_view.status_code == 200
    assert wav_view.headers["content-type"] == "audio/wav"
    assert wav_view.headers["content-disposition"].startswith("inline;")


def test_new_conversation_grants_and_auto_index(client, anon, worker):
    seed_conv = new_conversation(client, "seed")
    reader_tok = client.post(
        "/api/tokens",
        json={"name": "scoped-reader", "conversation_ids": [seed_conv["id"]], "expires_in_days": 7, "permissions": ["read", "export"]},
    ).json()
    exec_tok = client.post(
        "/api/tokens",
        json={"name": "scoped-exec", "conversation_ids": [], "expires_in_days": 7, "permissions": ["read", "execute_work"]},
    ).json()

    created = client.post(
        "/api/conversations",
        json={"title": "新项目自动索引", "private": True, "auto_index": True, "grant_token_ids": [reader_tok["id"], exec_tok["id"]]},
    )
    assert created.status_code == 201, created.text
    cid = created.json()["id"]
    assert created.json()["private"] is True and created.json()["auto_index"] is True

    # Both explicitly granted tokens can read the private conversation immediately
    for raw in (reader_tok["token"], exec_tok["token"]):
        r = anon.get(f"/api/conversations/{cid}", headers={"Authorization": f"Bearer {raw}"})
        assert r.status_code == 200

    # Uploading and sending a text file automatically queues and indexes it!
    a = upload(client, cid, "spec.md", "自动索引的关键术语 ZETA-909".encode("utf-8"), "text/markdown")
    send(client, cid, "附上说明文档", [a["id"]])
    with session_scope() as db:
        row = db.get(AttachmentContent, a["id"])
        assert row is not None and row.status == "queued"
    worker.drain()
    sr = client.get("/api/search", params={"q": "ZETA-909", "types": "content", "conversation_id": cid}).json()
    assert len(sr["items"]) == 1 and sr["items"][0]["attachment_id"] == a["id"]

    # Turning auto_index on later via PATCH queues existing unindexed files too
    c2 = new_conversation(client, "后开启自动索引")
    a2 = upload(client, c2["id"], "later.txt", b"LATER-INDEX-777", "text/plain")
    send(client, c2["id"], "先发文件", [a2["id"]])
    patched = client.patch(f"/api/conversations/{c2['id']}", json={"auto_index": True})
    assert patched.status_code == 200 and patched.json()["auto_index"] is True
    worker.drain()
    sr2 = client.get("/api/search", params={"q": "LATER-INDEX-777", "types": "content", "conversation_id": c2["id"]}).json()
    assert len(sr2["items"]) == 1


def test_scheduled_work_items_lifecycle_and_overlap_guard(client, worker):
    fake = clock_mod.FakeClock(datetime(2026, 11, 21, 0, 30, tzinfo=timezone.utc))  # 08:30 Asia/Shanghai
    clock_mod.set_clock(fake)

    conv = new_conversation(client, "每日巡检会话")
    ex = client.post(
        "/api/tokens",
        json={"name": "巡检执行端", "conversation_ids": [], "expires_in_days": 30, "permissions": ["read", "execute_work"]},
    ).json()

    # Create a daily 09:00 Asia/Shanghai schedule -> due in 30 minutes (01:00 UTC)
    r = client.post(
        f"/api/conversations/{conv['id']}/schedules",
        json={
            "title": "X国际热点趋势",
            "instructions": "抓取过去 12 小时热点并汇总到会话。",
            "executor_token_id": ex["id"],
            "kind": "daily",
            "time_of_day": "09:00",
            "timezone": "Asia/Shanghai",
        },
    )
    assert r.status_code == 201, r.text
    sched = r.json()
    sid = sched["id"]
    assert sched["enabled"] is True
    assert sched["next_run_at"] == "2026-11-21T01:00:00Z"

    # Before 01:00 UTC, periodic pass triggers nothing
    stats = worker.periodic(force=True)["schedules"]
    assert stats["triggered"] == 0

    # At 01:01 UTC, periodic pass creates one WorkItem and advances next_run_at by 1 day
    fake.advance(minutes=31)
    stats = worker.periodic(force=True)["schedules"]
    assert stats["triggered"] == 1
    listed = client.get(f"/api/conversations/{conv['id']}/schedules").json()["items"]
    assert len(listed) == 1
    first_wid = listed[0]["last_work_item_id"]
    assert first_wid and listed[0]["run_count"] == 1
    assert listed[0]["next_run_at"] == "2026-11-22T01:00:00Z"

    # Next day, while `first_wid` is STILL pending (open), periodic pass skips instead of piling up!
    fake.advance(days=1)
    stats2 = worker.periodic(force=True)["schedules"]
    assert stats2["triggered"] == 0 and stats2["skipped"] == 1
    listed2 = client.get(f"/api/conversations/{conv['id']}/schedules").json()["items"]
    assert listed2[0]["last_work_item_id"] == first_wid
    assert "上一轮" in (listed2[0]["last_skip_reason"] or "")

    # Toggle off -> next_run_at cleared; toggle back on -> next_run_at recomputed
    off = client.patch(f"/api/schedules/{sid}", json={"enabled": False}).json()
    assert off["enabled"] is False and off["next_run_at"] is None
    on = client.patch(f"/api/schedules/{sid}", json={"enabled": True}).json()
    assert on["enabled"] is True and on["next_run_at"] is not None

    # Run now triggers immediately on user request
    now_res = client.post(f"/api/schedules/{sid}/run")
    assert now_res.status_code == 200
    assert now_res.json()["work_item"]["work_item_id"] != first_wid
    repeated = client.post(f"/api/schedules/{sid}/run")
    assert repeated.status_code == 429 and int(repeated.headers["retry-after"]) == 10
    assert len(client.get(f"/api/conversations/{conv['id']}/work-items").json()["items"]) == 2
    fake.advance(seconds=10)
    assert client.post(f"/api/schedules/{sid}/run").status_code == 200

    # Delete removes the schedule while keeping created work items
    assert client.delete(f"/api/schedules/{sid}").status_code == 200
    assert client.get(f"/api/conversations/{conv['id']}/schedules").json()["items"] == []
    assert len(client.get(f"/api/conversations/{conv['id']}/work-items").json()["items"]) == 3


@pytest.mark.parametrize("kind", ["once", "interval"])
def test_due_schedule_retries_after_partial_write(client, settings, monkeypatch, kind):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "reliable schedule")["id"]
    path = f"/api/conversations/{cid}"
    timing = {"run_at": (fake.now() + timedelta(minutes=1)).isoformat()} if kind == "once" else {"interval_minutes": 15}
    result = client.post(path + "/schedules", json={
        "title": "retry me", "instructions": "scheduled message", "kind": kind, **timing,
    })
    assert result.status_code == 201, result.text
    due_at = result.json()["next_run_at"]
    fake.advance(minutes=16)

    # Simulate a temporary error after both the work item and its first message have been flushed.
    create = work.create
    attempts = []

    def fail_after_creation(*args, **kwargs):
        attempts.append(create(*args, **kwargs)["work_item"]["work_item_id"])
        raise OSError("temporarily unavailable")

    with monkeypatch.context() as patch:
        patch.setattr(work, "create", fail_after_creation)
        assert schedules.run_due(settings)["skipped"] == 1
    assert len(attempts) == 1
    state = client.get(path + "/schedules").json()["items"][0]
    assert state["enabled"] and state["next_run_at"] == due_at
    assert state["run_count"] == 0 and state["last_work_item_id"] is None
    assert "temporarily unavailable" in state["last_skip_reason"]
    assert client.get(path + "/work-items").json()["items"] == []
    assert client.get(path + "/messages").json()["items"] == []

    assert schedules.run_due(settings)["triggered"] == 1
    assert schedules.run_due(settings)["triggered"] == 0
    state = client.get(path + "/schedules").json()["items"][0]
    items = client.get(path + "/work-items").json()["items"]
    assert len(items) == 1 and items[0]["work_item_id"] == state["last_work_item_id"]
    assert state["run_count"] == 1 and state["last_skip_reason"] is None
    assert state["enabled"] == (kind == "interval")
    if kind == "interval":
        assert state["next_run_at"] > due_at
    else:
        assert state["next_run_at"] is None
    assert len(client.get(path + "/messages").json()["items"]) == 1


def test_concurrent_workers_claim_a_schedule_once(client, settings, monkeypatch):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "concurrent schedule")["id"]
    path = f"/api/conversations/{cid}"
    result = client.post(path + "/schedules", json={
        "title": "one trigger", "instructions": "run once", "kind": "once",
        "run_at": (fake.now() + timedelta(minutes=1)).isoformat(),
    })
    assert result.status_code == 201, result.text
    fake.advance(minutes=2)
    entered, release = Event(), Event()
    create = work.create

    def pause_while_claimed(*args, **kwargs):
        entered.set()
        assert release.wait(5)
        return create(*args, **kwargs)

    monkeypatch.setattr(work, "create", pause_while_claimed)
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(copy_context().run, schedules.run_due, settings)
        try:
            assert entered.wait(5)
            second = pool.submit(copy_context().run, schedules.run_due, settings)
            assert second.result(timeout=3)["triggered"] == 0
        finally:
            release.set()
        assert first.result(timeout=5)["triggered"] == 1
    assert len(client.get(path + "/work-items").json()["items"]) == 1
    assert client.get(path + "/schedules").json()["items"][0]["run_count"] == 1


def test_schedule_honors_current_grant_and_expiry(client, settings):
    from app.models import ApiTokenConversation

    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "定时任务权限")["id"]
    token = make_token(client, "执行端", [cid], permissions=["read", "execute_work"])
    grant_key = (token["id"], cid)
    expires = fake.now() + timedelta(minutes=20)
    with session_scope() as db:
        db.get(ApiTokenConversation, grant_key).expires_at = expires
    schedule = client.post(f"/api/conversations/{cid}/schedules", json={
        "title": "隔日整理", "instructions": "整理笔记", "kind": "interval", "interval_minutes": 15,
        "executor_token_id": token["id"],
    })
    assert schedule.status_code == 201, schedule.text
    sid = schedule.json()["id"]
    first = client.post(f"/api/schedules/{sid}/run").json()["work_item"]
    assert first["executor"]["token_id"] == token["id"]
    with session_scope() as db:
        assert db.get(ApiTokenConversation, grant_key).expires_at == expires

    assert client.post(f"/api/work-items/{first['work_item_id']}/cancel", json={}).is_success
    fake.advance(minutes=21)
    assert schedules.run_due(settings)["triggered"] == 1
    with session_scope() as db:
        assert db.get(ApiTokenConversation, grant_key).expires_at == expires
        db.delete(db.get(ApiTokenConversation, grant_key))
    after_withdrawal = client.post(f"/api/schedules/{sid}/run").json()["work_item"]
    assert after_withdrawal["executor"] is None
    with session_scope() as db:
        assert db.get(ApiTokenConversation, grant_key) is None


def test_schedule_uses_message_limit_and_pauses_legacy_invalid_rows(client, settings):
    from app.models import WorkSchedule

    settings.recorder_max_note_chars = 10
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "指示长度")["id"]
    path = f"/api/conversations/{cid}/schedules"
    payload = {"title": "任务", "instructions": "a" * 11, "kind": "interval", "interval_minutes": 15}
    assert client.post(path, json=payload).is_client_error
    accepted = client.post(path, json={**payload, "instructions": "a" * 10})
    assert accepted.status_code == 201, accepted.text
    sid = accepted.json()["id"]
    assert client.patch(f"/api/schedules/{sid}", json={"instructions": "b" * 11}).is_client_error
    with session_scope() as db:
        db.get(WorkSchedule, sid).instructions = "legacy instructions too long"
    fake.advance(minutes=16)
    assert schedules.run_due(settings)["disabled"] == 1
    paused = client.get(path).json()["items"][0]
    assert not paused["enabled"] and "10" in paused["last_skip_reason"] and paused["run_count"] == 0
    assert schedules.run_due(settings) == {"triggered": 0, "skipped": 0, "disabled": 0}
    patch = client.patch(f"/api/schedules/{sid}", json={"instructions": "fixed", "enabled": True})
    assert patch.is_success, patch.text
    fake.advance(minutes=16)
    assert schedules.run_due(settings)["triggered"] == 1
