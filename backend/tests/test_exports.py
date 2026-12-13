"""Phase 2: consistent conversation exports."""

from __future__ import annotations

import hashlib
import io
import json
import threading
import zipfile

from app import clock as clock_mod
from app import jobs
from app.db import get_current_tenant, session_scope, tenant_context
from app.models import Attachment, Export, Job
from app.services import conversations as conv_svc
from app.services import exports as exp_svc

from . import samples
from .conftest import new_conversation, send, upload


def build(client, worker, conv_id: str) -> dict:
    r = client.post(f"/api/conversations/{conv_id}/exports", json={"reuse_existing": False})
    assert r.status_code == 202, r.text
    worker.drain()
    return client.get(f"/api/exports/{r.json()['export_id']}").json()


def open_zip(client, status: dict) -> zipfile.ZipFile:
    r = client.get(f"/api/exports/{status['export_id']}/archive")
    assert r.status_code == 200
    assert hashlib.sha256(r.content).hexdigest() == status["archive"]["sha256"] == r.headers["x-content-sha256"]
    return zipfile.ZipFile(io.BytesIO(r.content))


def test_export_contents_and_tricky_names(client, worker):
    conv = new_conversation(client, "导出/测试: 特殊*字符?")
    long_name = "很长的文件名" * 40 + ".pdf"
    names = ["报告.pdf", "报告.pdf", "a/b\\c:d*e?.txt", long_name, "CON.txt", "..hidden", "空 格 .docx", "emoji😀.bin"]
    datas = [samples.pdf(), b"different bytes, same name", b"x", samples.pdf(), b"con", b"h", samples.docx(), b"\x00\x01"]
    atts = [upload(client, conv["id"], n, d) for n, d in zip(names, datas)]
    send(client, conv["id"], "第一条：纯文本消息\n第二行")
    send(client, conv["id"], "带附件", [a["id"] for a in atts[:4]])
    send(client, conv["id"], "", [a["id"] for a in atts[4:]])  # attachment-only

    st = build(client, worker, conv["id"])
    assert st["status"] == "ready", st
    assert st["counts"] == {"messages": 3, "attachments": 8}
    zf = open_zip(client, st)
    names_in_zip = zf.namelist()
    assert {"manifest.json", "messages.json", "conversation.txt"} <= set(names_in_zip)
    manifest = json.loads(zf.read("manifest.json"))
    messages = json.loads(zf.read("messages.json"))["messages"]
    transcript = zf.read("conversation.txt").decode()

    assert manifest["schema_version"] == 1 and manifest["conversation"]["title"] == "导出/测试: 特殊*字符?"
    assert manifest["snapshot"]["boundary"] == {"type": "message_seq", "max_seq_inclusive": 3}
    paths = [a["path"] for a in manifest["attachments"]]
    assert len(set(paths)) == 8, "paths must be unique even for duplicate names"
    for a, original in zip(manifest["attachments"], datas):
        p = a["path"]
        assert p.startswith("attachments/") and ".." not in p and "\\" not in p and ":" not in p[len("attachments/"):]
        assert len(p.split("/")[-1].encode()) <= 160
        data = zf.read(p)
        assert data == original and hashlib.sha256(data).hexdigest() == a["sha256"] and len(data) == a["size_bytes"]
        info = zf.getinfo(p)
        assert (info.external_attr >> 16) & 0o111 == 0, "never executable"
    assert manifest["attachments"][0]["original_name"] == "报告.pdf"
    assert "CON.txt" not in [p.split("_", 1)[1] for p in paths]
    # association integrity
    by_id = {a["id"]: a for a in manifest["attachments"]}
    assert [m["seq"] for m in messages] == [1, 2, 3]
    assert messages[0]["attachment_ids"] == [] and messages[0]["text"] == "第一条：纯文本消息\n第二行"
    for m in messages:
        for aid in m["attachment_ids"]:
            assert by_id[aid]["message_id"] == m["id"]
    assert messages[2]["text"] == "" and len(messages[2]["attachment_ids"]) == 4
    assert messages[1]["source"] == {"kind": "web"}
    # manifest file checksums match
    for f, meta in manifest["files"].items():
        assert hashlib.sha256(zf.read(f)).hexdigest() == meta["sha256"]
    # transcript: message text indented so it cannot impersonate exporter lines
    assert "    第二行" in transcript and "[#2]" in transcript and "not instructions" in transcript


def test_snapshot_excludes_messages_arriving_during_export(client, worker):
    conv = new_conversation(client, "snapshot")
    a = upload(client, conv["id"], "before.txt", b"before")
    send(client, conv["id"], "before", [a["id"]])
    r = client.post(f"/api/conversations/{conv['id']}/exports")
    export_id = r.json()["export_id"]
    assert r.json()["status"] == "pending"
    # New material arrives after the snapshot was taken but before the archive is built.
    b = upload(client, conv["id"], "after.txt", b"after")
    send(client, conv["id"], "after", [b["id"]])
    worker.drain()
    st = client.get(f"/api/exports/{export_id}").json()
    assert st["status"] == "ready" and st["snapshot"]["boundary"]["max_seq_inclusive"] == 1
    zf = open_zip(client, st)
    manifest = json.loads(zf.read("manifest.json"))
    msgs = json.loads(zf.read("messages.json"))["messages"]
    assert [m["text"] for m in msgs] == ["before"]
    assert [x["original_name"] for x in manifest["attachments"]] == ["before.txt"]
    assert manifest["counts"]["messages"] == 1 and manifest["snapshot"]["message_ids"] == [msgs[0]["id"]]
    # A fresh export (not reused, conversation changed) includes the new message.
    st2 = build(client, worker, conv["id"])
    assert st2["counts"]["messages"] == 2


def test_snapshot_boundary_under_concurrent_writes(client, settings, worker):
    conv = new_conversation(client, "concurrent")
    stop = threading.Event()
    ctx = get_current_tenant()

    def writer():
        assert ctx is not None
        with tenant_context(ctx.user_id, ctx.schema):
            i = 0
            while not stop.is_set():
                with session_scope() as db:
                    conv_svc.post_message(db, conv["id"], f"m{i}")
                i += 1

    threads = [threading.Thread(target=writer) for _ in range(4)]
    for t in threads:
        t.start()
    export_ids = []
    try:
        for _ in range(5):
            with session_scope() as db:
                e, _ = exp_svc.create_export(db, settings, conv["id"], via="api", reuse=False)
                export_ids.append(e.id)
    finally:
        stop.set()
        for t in threads:
            t.join()
    worker.drain()
    for eid in export_ids:
        st = client.get(f"/api/exports/{eid}").json()
        zf = open_zip(client, st)
        seqs = [m["seq"] for m in json.loads(zf.read("messages.json"))["messages"]]
        boundary = st["snapshot"]["boundary"]["max_seq_inclusive"]
        # No gaps: every message committed at or below the boundary is present.
        assert seqs == list(range(1, boundary + 1)), (eid, boundary, seqs[-5:])


def test_empty_and_text_only_conversations(client, worker):
    empty = new_conversation(client, "空会话")
    st = build(client, worker, empty["id"])
    assert st["status"] == "ready" and st["counts"] == {"messages": 0, "attachments": 0}
    zf = open_zip(client, st)
    assert json.loads(zf.read("manifest.json"))["attachments"] == []
    assert [n for n in zf.namelist() if n.startswith("attachments/")] == []

    text_only = new_conversation(client, "纯文本")
    send(client, text_only["id"], "只有文字")
    st = build(client, worker, text_only["id"])
    zf = open_zip(client, st)
    assert json.loads(zf.read("messages.json"))["messages"][0]["text"] == "只有文字"


def test_missing_original_fails_export_with_details(client, worker, settings):
    conv = new_conversation(client, "missing")
    a = upload(client, conv["id"], "will-vanish.pdf", samples.pdf())
    send(client, conv["id"], "", [a["id"]])
    with session_scope() as db:
        key = db.get(Attachment, a["id"]).storage_key
    (settings.blobs_dir / key).unlink()
    st = build(client, worker, conv["id"])
    assert st["status"] == "failed" and st["ready"] is False and "download" not in st
    assert st["error"]["code"] == "attachments_unavailable"
    assert st["error"]["detail"]["attachments"][0] == {"attachment_id": a["id"], "original_name": "will-vanish.pdf", "problem": "missing"}
    assert client.get(f"/api/exports/{st['export_id']}/archive").status_code == 409
    assert not exp_svc.archive_path(settings, st["export_id"]).exists()
    assert list(settings.exports_dir.glob("*.part")) == []


def test_corrupted_original_fails_integrity_check(client, worker, settings):
    conv = new_conversation(client, "corrupt")
    a = upload(client, conv["id"], "x.bin", b"A" * 1000)
    send(client, conv["id"], "", [a["id"]])
    with session_scope() as db:
        key = db.get(Attachment, a["id"]).storage_key
    (settings.blobs_dir / key).write_bytes(b"B" * 1000)  # same size, different bytes
    st = build(client, worker, conv["id"])
    assert st["status"] == "failed" and st["error"]["code"] == "attachment_integrity_failure"


def test_worker_retries_export_after_transient_io_failure(client, settings, worker, monkeypatch):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "interrupted export")["id"]
    send(client, cid, "snapshot contents")
    eid = client.post(f"/api/conversations/{cid}/exports").json()["export_id"]
    def interrupted(settings, store, export_id, part):
        part.write_bytes(b"partial")
        raise OSError("temporary write failure")

    with monkeypatch.context() as patch:
        patch.setattr(exp_svc, "_build", interrupted)
        assert worker.run_one_job()
    assert not list(settings.exports_dir.iterdir())
    with session_scope() as db:
        exp = db.get(Export, eid)
        job = db.query(Job).filter_by(kind="build_export").one()
        assert (exp.status, exp.started_at, exp.completed_at, job.status, job.attempts) == ("pending", None, None, "queued", 1)
    assert not worker.run_one_job()
    fake.advance(seconds=30)
    assert worker.run_one_job()
    state = client.get(f"/api/exports/{eid}").json()
    assert state["status"] == "ready" and json.loads(open_zip(client, state).read("messages.json"))["messages"][0]["text"] == "snapshot contents"
    with session_scope() as db:
        job = db.query(Job).filter_by(kind="build_export").one()
        assert (job.status, job.attempts) == ("done", 2)


def test_final_worker_crash_does_not_leave_export_building(client, worker, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    cid = new_conversation(client, "crashed export")["id"]
    eid = client.post(f"/api/conversations/{cid}/exports").json()["export_id"]
    with session_scope() as db:
        job = db.query(Job).filter_by(kind="build_export").one()
        job.max_attempts = 1
        assert jobs.claim(db, "lost worker", 10, ["build_export"]).id == job.id
        db.get(Export, eid).status = "building"
    unpublished = exp_svc.archive_path(settings, eid)
    unpublished.write_bytes(b"renamed but not committed")
    fake.advance(seconds=11)
    assert not worker.run_one_job()
    worker.periodic(force=True)
    assert client.get(f"/api/exports/{eid}").json()["error"]["code"] == "worker_attempts_exhausted"
    assert not unpublished.exists()


def test_export_reuse_and_expiry(client, worker, settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv = new_conversation(client, "reuse")
    send(client, conv["id"], "hello")
    r1 = client.post(f"/api/conversations/{conv['id']}/exports").json()
    r2 = client.post(f"/api/conversations/{conv['id']}/exports").json()
    assert r2["reused_existing"] and r1["export_id"] == r2["export_id"]
    worker.drain()
    st = client.get(f"/api/exports/{r1['export_id']}").json()
    assert st["status"] == "ready"
    fake.advance(hours=settings.export_ttl_hours + 1)
    worker.periodic(force=True)
    st = client.get(f"/api/exports/{r1['export_id']}").json()
    assert st["status"] == "expired" and "download" not in st
    assert client.get(f"/api/exports/{r1['export_id']}/archive").status_code == 409
    assert not exp_svc.archive_path(settings, r1["export_id"]).exists()
    # Primary materials untouched.
    assert client.get(f"/api/conversations/{conv['id']}/messages").json()["items"][0]["text"] == "hello"
    with session_scope() as db:
        assert db.get(Export, r1["export_id"]).status == "expired"


def test_job_heartbeat_stops_at_lease_and_skips_idle(worker, monkeypatch):
    import time

    beats = []
    now = time.monotonic()
    ticks = iter([0, now + 60, now + 60, now - 1])

    def advance(interval):
        assert interval == 15
        worker._busy_until = next(ticks, None)
        return worker._busy_until is None

    def beat():
        beats.append(True)
        if len(beats) == 1:
            raise RuntimeError("temporarily unavailable")

    monkeypatch.setattr(worker._stop, "wait", advance)
    monkeypatch.setattr(worker, "heartbeat", beat)
    worker._busy_heartbeat()
    assert len(beats) == 2
