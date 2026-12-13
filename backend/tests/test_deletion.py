"""Deleting attachments and conversations: access revoked on every path, files purged by the worker."""

from __future__ import annotations

import hashlib
import threading
from urllib.parse import urlparse

import pytest
from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.main import create_app
from app.models import Attachment, Conversation, Export, Message, StagedObject
from app.services import exports as exp_svc
from app.services.conversations import total_attachment_bytes
from app.staging.registry import StagingRegistry
from app.storage.blobs import LocalBlobStore
from app.worker import Worker

from . import samples
from .conftest import login, make_token, new_conversation, send, upload
from .test_staging import FlakyLocal

sha = lambda b: hashlib.sha256(b).hexdigest()  # noqa: E731


def blob_path(settings, attachment_id: str):
    with session_scope() as db:
        a = db.get(Attachment, attachment_id)
        return LocalBlobStore(settings.blobs_dir, settings.tmp_dir).local_path(a.storage_key)


def dl_path(url: str) -> str:
    return urlparse(url).path


def conv_with_files(c: TestClient, title: str = "删除测试"):
    conv = new_conversation(c, title)
    pdf, png, notes = samples.pdf(), samples.png(), b"same bytes\n"
    a1 = upload(c, conv["id"], "合同.pdf", pdf, "application/pdf")
    a2 = upload(c, conv["id"], "图片.png", png, "image/png")
    n1 = upload(c, conv["id"], "notes.txt", notes, "text/plain")
    n2 = upload(c, conv["id"], "notes.txt", notes, "text/plain")  # same name AND same bytes
    msg = send(c, conv["id"], "正文要保留", [a1["id"], a2["id"], n1["id"], n2["id"]])
    return conv, msg, {"pdf": (a1, pdf), "png": (a2, png), "n1": (n1, notes), "n2": (n2, notes)}


def test_delete_one_attachment_keeps_rest_of_message(client, worker, settings):
    conv, msg, f = conv_with_files(client)
    pdf_id = f["pdf"][0]["id"]
    pdf_file = blob_path(settings, pdf_id)
    with session_scope() as db:
        used_before = total_attachment_bytes(db)
    r = client.delete(f"/api/attachments/{pdf_id}")
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["cleanup"]["access_revoked"] and body["cleanup"]["local_files"] == "scheduled"
    m = body["message"]
    assert m["text"] == "正文要保留" and m["deleted_attachment_count"] == 1
    assert [a["id"] for a in m["attachments"]] == [f["png"][0]["id"], f["n1"][0]["id"], f["n2"][0]["id"]]

    # every read path: listing, metadata, content, thumbnail
    listed = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"][0]
    assert pdf_id not in [a["id"] for a in listed["attachments"]] and listed["deleted_attachment_count"] == 1
    assert client.get(f"/api/attachments/{pdf_id}").status_code == 404
    assert client.get(f"/api/attachments/{pdf_id}/content").status_code == 404
    c2 = client.get(f"/api/conversations/{conv['id']}").json()
    assert c2["attachment_count"] == 3 and c2["attachment_bytes"] == sum(len(f[k][1]) for k in ("png", "n1", "n2"))
    with session_scope() as db:
        assert total_attachment_bytes(db) == used_before - len(f["pdf"][1])  # quota usage updated at once

    # the remaining attachments are intact and downloadable
    for k in ("png", "n1", "n2"):
        r = client.get(f"/api/attachments/{f[k][0]['id']}/content")
        assert r.status_code == 200 and sha(r.content) == sha(f[k][1])

    assert pdf_file.exists()  # physical removal is the worker's job
    worker.drain()
    assert not pdf_file.exists()
    with session_scope() as db:
        assert db.get(Attachment, pdf_id) is None
    for k in ("png", "n1", "n2"):
        assert blob_path(settings, f[k][0]["id"]).exists()
    # deleting again is a 404, not a second success
    assert client.delete(f"/api/attachments/{pdf_id}").status_code == 404


def test_same_name_and_same_bytes_attachments_are_independent(client, worker, settings):
    _, _, f = conv_with_files(client)
    n1, n2 = f["n1"][0]["id"], f["n2"][0]["id"]
    assert blob_path(settings, n1) != blob_path(settings, n2)
    assert client.delete(f"/api/attachments/{n1}").status_code == 200
    worker.drain()
    r = client.get(f"/api/attachments/{n2}/content")
    assert r.status_code == 200 and r.content == b"same bytes\n"
    assert blob_path(settings, n2).exists()


def test_message_with_only_attachments_becomes_placeholder(client, worker):
    conv = new_conversation(client, "仅附件")
    a = upload(client, conv["id"], "x.bin", samples.unknown_binary())
    send(client, conv["id"], "", [a["id"]])
    m = client.delete(f"/api/attachments/{a['id']}").json()["message"]
    assert m["text"] == "" and m["attachments"] == [] and m["deleted_attachment_count"] == 1
    worker.drain()
    m = client.get(f"/api/conversations/{conv['id']}/messages").json()["items"][0]
    assert m["attachments"] == [] and m["deleted_attachment_count"] == 1


def test_old_links_and_exports_cannot_return_deleted_material(client, worker, settings):
    conv, _, f = conv_with_files(client)
    pdf_id, png_id = f["pdf"][0]["id"], f["png"][0]["id"]
    att_link = client.post(f"/api/attachments/{pdf_id}/download-url").json()["url"]
    other_link = client.post(f"/api/attachments/{png_id}/download-url").json()["url"]
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    worker.drain()
    e = client.get(f"/api/exports/{e['export_id']}").json()
    assert e["status"] == "ready"
    exp_link = e["download"]["url"]
    with TestClient(client.app) as anon:
        assert anon.get(dl_path(att_link)).status_code == 200
        assert anon.get(dl_path(exp_link)).status_code == 200

    assert client.delete(f"/api/attachments/{pdf_id}").json()["cleanup"]["exports_revoked"] == 1
    with TestClient(client.app) as anon:
        assert anon.get(dl_path(att_link)).status_code == 401
        assert anon.get(dl_path(exp_link)).status_code == 401
        r = anon.get(dl_path(other_link))  # unrelated attachment link still works
        assert r.status_code == 200 and sha(r.content) == sha(f["png"][1])
    old = client.get(f"/api/exports/{e['export_id']}").json()
    assert old["status"] == "revoked" and old["error"]["code"] == "content_deleted" and "download" not in old
    assert client.get(f"/api/exports/{e['export_id']}/archive").status_code == 409
    worker.drain()
    assert not exp_svc.archive_path(settings, e["export_id"]).exists()

    # a new export no longer contains the deleted file
    e2 = client.post(f"/api/conversations/{conv['id']}/exports").json()
    assert e2["export_id"] != e["export_id"] and e2["counts"]["attachments"] == 3
    worker.drain()
    e2 = client.get(f"/api/exports/{e2['export_id']}").json()
    import io
    import zipfile
    z = zipfile.ZipFile(io.BytesIO(client.get(f"/api/exports/{e2['export_id']}/archive").content))
    names = z.namelist()
    assert not any("合同" in n for n in names) and sum("notes.txt" in n for n in names) == 2


def test_export_racing_with_deletion_never_publishes(client, worker, settings, monkeypatch):
    """Deletion commits while the archive is being written: the build must discard it."""
    conv, _, f = conv_with_files(client)
    pdf_id = f["pdf"][0]["id"]
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    store = worker.store
    real_open = store.open
    deleted = threading.Event()

    def open_and_delete(key):
        fh = real_open(key)
        if not deleted.is_set():
            deleted.set()
            # A second client (separate DB session) deletes mid-build.
            with TestClient(client.app) as other:
                login(other)
                assert other.delete(f"/api/attachments/{pdf_id}").status_code == 200
        return fh

    monkeypatch.setattr(store, "open", open_and_delete)
    exp_svc.build_export(settings, store, e["export_id"])
    assert deleted.is_set()
    with session_scope() as db:
        assert db.get(Export, e["export_id"]).status == "revoked"
    assert not exp_svc.archive_path(settings, e["export_id"]).exists()
    r = client.get(f"/api/exports/{e['export_id']}").json()
    assert r["status"] == "revoked" and "download" not in r


def test_pending_export_is_revoked_before_build(client, worker, settings):
    conv, _, f = conv_with_files(client)
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    assert e["status"] == "pending"
    client.delete(f"/api/attachments/{f['png'][0]['id']}")
    worker.drain()
    assert client.get(f"/api/exports/{e['export_id']}").json()["status"] == "revoked"
    assert not exp_svc.archive_path(settings, e["export_id"]).exists()


def test_delete_conversation_everywhere(client, worker, settings):
    conv, msg, f = conv_with_files(client, "要删除的会话")
    keep = new_conversation(client, "保留的会话")
    ka = upload(client, keep["id"], "keep.pdf", samples.pdf())
    send(client, keep["id"], "保留", [ka["id"]])
    keep_export = client.post(f"/api/conversations/{keep['id']}/exports").json()
    e = client.post(f"/api/conversations/{conv['id']}/exports").json()
    worker.drain()
    link = client.post(f"/api/attachments/{f['pdf'][0]['id']}/download-url").json()["url"]
    tok = make_token(client)["token"]
    files = [blob_path(settings, f[k][0]["id"]) for k in f]

    r = client.delete(f"/api/conversations/{conv['id']}")
    assert r.status_code == 200, r.text
    assert r.json()["deleted"] == {"messages": 1, "attachments": 4}

    ids = [i["id"] for i in client.get("/api/conversations?archived=include").json()["items"]]
    assert conv["id"] not in ids and keep["id"] in ids
    assert client.get(f"/api/conversations/{conv['id']}").status_code == 404
    assert client.get(f"/api/conversations/{conv['id']}/messages").status_code == 404
    assert client.post(f"/api/conversations/{conv['id']}/exports").status_code == 404
    assert client.get(f"/api/exports/{e['export_id']}").status_code == 404
    for k in f:
        assert client.get(f"/api/attachments/{f[k][0]['id']}/content").status_code == 404
    with TestClient(client.app) as anon:
        assert anon.get(dl_path(link)).status_code == 401
        h = {"Authorization": f"Bearer {tok}"}
        assert anon.get(f"/api/conversations/{conv['id']}", headers=h).status_code == 404
        assert anon.get(f"/api/attachments/{f['png'][0]['id']}", headers=h).status_code == 404
    assert client.delete(f"/api/conversations/{conv['id']}").status_code == 404

    worker.drain()
    assert not any(p.exists() for p in files)
    assert not exp_svc.archive_path(settings, e["export_id"]).exists()
    with session_scope() as db:
        assert db.get(Conversation, conv["id"]) is None
        assert db.query(Message).filter(Message.conversation_id == conv["id"]).count() == 0
        assert db.get(Export, e["export_id"]) is None
    # the other conversation, its file and its export are intact
    assert blob_path(settings, ka["id"]).exists()
    ke = client.get(f"/api/exports/{keep_export['export_id']}").json()
    assert ke["status"] == "ready"
    assert client.get(f"/api/exports/{keep_export['export_id']}/archive").status_code == 200


def test_deletion_requires_web_user(client, anon):
    conv, _, f = conv_with_files(client)
    tok = make_token(client)["token"]
    h = {"Authorization": f"Bearer {tok}"}
    for path in (f"/api/attachments/{f['pdf'][0]['id']}", f"/api/conversations/{conv['id']}"):
        assert anon.delete(path).status_code == 401
        assert anon.delete(path, headers=h).status_code == 403
    # a session without the CSRF header is rejected too
    with TestClient(client.app) as c:
        login(c)
        del c.headers["X-CSRF-Token"]
        assert c.delete(f"/api/conversations/{conv['id']}").status_code in (401, 403)
    assert client.get(f"/api/conversations/{conv['id']}").json()["attachment_count"] == 4


def test_mcp_has_no_delete_tools(client):
    tok = make_token(client)["token"]
    h = {"Authorization": f"Bearer {tok}", "Accept": "application/json, text/event-stream", "Content-Type": "application/json"}
    init = {"jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "0"}}}
    r = client.post("/mcp", json=init, headers=h)
    sid = r.headers.get("mcp-session-id")
    if sid:
        h["Mcp-Session-Id"] = sid
    client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=h)
    r = client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=h)
    assert "list_conversations" in r.text and "delete" not in r.text.lower()


# ------------------------------------------------------ cloud-staged copies


@pytest.fixture
def staged_env(settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    provider = FlakyLocal(settings.staging_local_dir, settings.staging_instance_id)
    app = create_app(settings, staging=StagingRegistry({"local": provider}), init_db=False)
    with TestClient(app) as c:
        login(c)
        yield c, provider, Worker(settings, staging=app.state.staging, worker_id="w1")


def test_staged_copy_deleted_and_conversation_waits_for_it(staged_env, settings):
    c, provider, w = staged_env
    conv, _, f = conv_with_files(c, "暂存后删除")
    e = c.post(f"/api/conversations/{conv['id']}/exports").json()
    w.drain()
    s = c.post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 3600,
                                     "confirm_transfer": True}).json()
    w.drain()
    s = c.get(f"/api/staging/{s['id']}").json()
    assert s["state"] == "active"
    remote = provider.root / s["remote_id"]
    assert remote.exists()
    staged_dl = c.post(f"/api/staging/{s['id']}/download").json()
    assert staged_dl["kind"] == "proxy"
    staged_link = staged_dl["url"]

    provider.fail_deletes = 1  # first remote delete fails: state must stay retryable
    r = c.delete(f"/api/conversations/{conv['id']}").json()
    assert r["cleanup"]["staged_copies_pending_deletion"] == 1
    with TestClient(c.app) as anon:
        assert anon.get(dl_path(staged_link)).status_code == 401
    w.drain()
    w.periodic(force=True)
    with session_scope() as db:
        o = db.get(StagedObject, s["id"])
        assert o.state == "deleting" and o.delete_attempts == 1 and o.last_error
        assert db.get(Conversation, conv["id"]) is not None  # hidden, but kept until remote deletion is confirmed
    ops = c.get("/api/ops/status").json()["deletion"]
    assert ops["deleted_conversations_pending_removal"][0]["staged_copies_pending"][0]["state"] == "deleting"
    assert remote.exists()

    clock_mod.get_clock().advance(seconds=3600)  # past the delete backoff
    w.periodic(force=True)
    w.periodic(force=True)
    with session_scope() as db:
        assert db.get(StagedObject, s["id"]).state == "deleted"
        assert db.get(StagedObject, s["id"]).object_name == "[deleted conversation]"
        assert db.get(Conversation, conv["id"]) is None
    assert not remote.exists()
    assert c.get("/api/ops/status").json()["deletion"]["deleted_conversations_pending_removal"] == []


def test_staging_a_revoked_export_is_refused(staged_env):
    c, _, w = staged_env
    conv, _, f = conv_with_files(c)
    e = c.post(f"/api/conversations/{conv['id']}/exports").json()
    w.drain()
    c.delete(f"/api/attachments/{f['pdf'][0]['id']}")
    r = c.post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 3600,
                                     "confirm_transfer": True})
    assert r.status_code == 400 and "revoked" in r.json()["detail"]


# ------------------------------------------------------- thumbnails vs. deletion


def test_thumbnail_render_racing_with_deletion_leaves_no_preview(client, worker, settings, monkeypatch):
    """Deterministic: the attachment is deleted and fully purged while its thumbnail is being rendered."""
    from app.services import attachments as att_svc

    conv = new_conversation(client, "缩略图竞态")
    img = upload(client, conv["id"], "竞态.png", samples.png(), "image/png")
    send(client, conv["id"], "", [img["id"]])
    thumb = att_svc.thumbnail_path(settings, img["id"])
    assert not thumb.exists()
    real_render = att_svc._render_thumbnail

    def render_then_delete(settings_, store_, att, tmp):
        real_render(settings_, store_, att, tmp)  # the preview is rendered…
        assert client.delete(f"/api/attachments/{img['id']}").status_code == 200  # …then deleted
        worker.drain()  # …and cleanup completes before the render publishes
        with session_scope() as db:
            assert db.get(Attachment, img["id"]) is None

    monkeypatch.setattr(att_svc, "_render_thumbnail", render_then_delete)
    with session_scope() as db:
        att = db.get(Attachment, img["id"])
        result = att_svc.ensure_thumbnail(settings, worker.store, att)
    assert result is None
    assert not thumb.exists(), "thumbnail was published after the attachment was purged"
    assert not list(thumb.parent.glob("*.tmp")), "partial render left behind"
    assert not any(p.is_file() for p in settings.blobs_dir.rglob("*"))  # the only original is gone
    assert client.get(f"/api/attachments/{img['id']}/thumbnail").status_code == 404
    assert client.get(f"/api/attachments/{img['id']}/content?inline=1").status_code == 404


def test_orphan_thumbnails_from_crashes_are_swept(client, worker, settings):
    import os
    import time

    from app.services import attachments as att_svc

    conv = new_conversation(client, "缩略图孤儿")
    keep = upload(client, conv["id"], "保留.png", samples.png(), "image/png")
    send(client, conv["id"], "", [keep["id"]])
    r = client.get(f"/api/attachments/{keep['id']}/thumbnail")
    assert r.status_code == 200 and r.headers["cache-control"] == "private, no-cache"
    d = att_svc.thumbnail_path(settings, keep["id"]).parent
    orphan = d / "att_00000000000000000000000000000000.webp"  # published, then the process died
    orphan.write_bytes(b"RIFF")
    stale = d / "att_11111111111111111111111111111111.123.abcd1234.tmp"  # crashed mid-render
    stale.write_bytes(b"x")
    old = time.time() - 3600
    os.utime(stale, (old, old))
    fresh = d / "att_22222222222222222222222222222222.456.abcd1234.tmp"  # render in progress
    fresh.write_bytes(b"x")
    worker.periodic(force=True)
    assert not orphan.exists() and not stale.exists()
    assert fresh.exists() and att_svc.thumbnail_path(settings, keep["id"]).exists()
