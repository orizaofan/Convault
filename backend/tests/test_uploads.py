"""Resumable chunked upload sessions (web UI and Recorder tokens share services/uploads.py)."""

from __future__ import annotations

import hashlib
import json
import os
import socket
import urllib.request
from urllib.parse import urlsplit

import pytest
from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.models import Attachment, UploadSession
from app.services.attachments import store_chunks
from app.services import uploads as up_svc

from .conftest import make_token, new_conversation, send
from .test_mcp_workspace import live  # noqa: F401  (fixture)

RECORDER = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]


def begin(client, conv_id, data: bytes, name="大文件.bin", **extra):
    r = client.post(f"/api/conversations/{conv_id}/upload-sessions", json={"filename": name, "size_bytes": len(data), **extra})
    assert r.status_code == 201, r.text
    return r.json()


def chunk(c, uid, offset, part: bytes, headers=None):
    return c.put(f"/api/upload-sessions/{uid}/chunks/{offset}", content=part, headers=headers or {})


def push(c, uid, data: bytes, size: int, headers=None):
    off = 0
    while off < len(data):
        part = data[off: off + size]
        r = chunk(c, uid, off, part, {**(headers or {}), "X-Chunk-SHA256": hashlib.sha256(part).hexdigest()})
        assert r.status_code == 200, r.text
        off = r.json()["received_bytes"]
    return off


def test_web_chunked_upload_end_to_end(client, settings):
    settings.upload_max_chunk_bytes = 64 * 1024
    c = new_conversation(client, "分块")
    data = os.urandom(1_000_003)  # not a multiple of the chunk size
    s = begin(client, c["id"], data)
    assert s["status"] == "pending" and s["upload"]["max_chunk_bytes"] == 64 * 1024 and s["received_bytes"] == 0
    assert push(client, s["upload_id"], data, 60_000) == len(data)
    prog = client.get(f"/api/upload-sessions/{s['upload_id']}").json()
    assert prog["received_bytes"] == len(data) and prog["remaining_bytes"] == 0 and not prog["file_stored"]
    done = client.post(f"/api/upload-sessions/{s['upload_id']}/complete", json={"sha256": hashlib.sha256(data).hexdigest()}).json()
    assert done["status"] == "ready" and done["sha256"] == hashlib.sha256(data).hexdigest()
    att = done["attachment"]
    assert att["status"] == "staged" and att["original_name"] == "大文件.bin"
    again = client.post(f"/api/upload-sessions/{s['upload_id']}/complete", json={}).json()
    assert again["attachment_id"] == att["id"]  # idempotent
    m = send(client, c["id"], "大文件", [att["id"]])
    assert client.get(f"/api/attachments/{att['id']}/content").content == data
    with session_scope() as db:
        assert db.get(UploadSession, s["upload_id"]).status == "attached"
    assert not up_svc.part_path(settings, s["upload_id"]).exists()  # moved into the blob store
    assert m["attachments"][0]["sha256"] == hashlib.sha256(data).hexdigest()


def test_complete_preserves_chunks_until_attachment_transaction_commits(client, settings, monkeypatch):
    cid = new_conversation(client, "resume completion")["id"]
    data = b"two uploaded chunks"
    uid = begin(client, cid, data)["upload_id"]
    push(client, uid, data, 10)
    complete = f"/api/upload-sessions/{uid}/complete"
    part = up_svc.part_path(settings, uid)
    settings.storage_quota_bytes = 1
    assert client.post(complete, json={}).status_code == 507
    assert part.read_bytes() == data
    settings.storage_quota_bytes = 0

    def unavailable(*args):
        raise OSError("temporary failure after publishing the blob")

    with monkeypatch.context() as patch:
        patch.setattr(up_svc, "revoke_capabilities", unavailable)
        with pytest.raises(OSError, match="temporary failure"):
            client.post(complete, json={})
    assert part.read_bytes() == data
    assert not any(p.is_file() for p in settings.blobs_dir.rglob("*"))
    state = client.get(f"/api/upload-sessions/{uid}").json()
    assert state["status"] == "pending" and state["received_bytes"] == len(data)
    ready = client.post(complete, json={}).json()
    assert ready["status"] == "ready" and not part.exists()
    send(client, cid, "", [ready["attachment_id"]])
    assert client.get(f"/api/attachments/{ready['attachment_id']}/content").content == data


def test_blob_cleanup_respects_savepoints(client, settings, worker):
    cid = new_conversation(client, "transaction boundaries")["id"]
    def write(db, data):
        return store_chunks(db, settings, worker.store, [data], conversation_id=cid,
                            original_name="example.txt", reported_mime=None).storage_key

    with session_scope() as db:
        keep = write(db, b"committed")
        with db.begin_nested() as nested:
            discard = write(db, b"rolled back savepoint")
            nested.rollback()
        assert not worker.store.exists(discard)
    with session_scope() as db:
        with db.begin_nested():
            provisional = write(db, b"released savepoint")
        assert worker.store.exists(provisional)
        db.rollback()
    assert worker.store.exists(keep) and not worker.store.exists(provisional)


def test_chunks_are_bounded_ordered_and_verified(client, anon, settings):
    settings.upload_max_chunk_bytes = 1000
    c = new_conversation(client, "检查")
    data = os.urandom(2500)
    s = begin(client, c["id"], data)
    uid = s["upload_id"]
    assert chunk(client, uid, 0, data[:1001]).status_code == 400  # larger than a chunk may be
    r = chunk(client, uid, 1000, data[1000:2000])  # gap
    assert r.status_code == 409 and r.json()["received_bytes"] == 0
    assert chunk(client, uid, 0, data[:1000], {"X-Chunk-SHA256": "0" * 64}).status_code == 400  # corrupted chunk
    assert client.get(f"/api/upload-sessions/{uid}").json()["received_bytes"] == 0
    assert chunk(client, uid, 0, data[:1000]).status_code == 200
    r = chunk(client, uid, 0, data[:1000])  # a retried chunk whose response was lost
    assert r.status_code == 409 and r.json()["received_bytes"] == 1000
    assert chunk(client, uid, 1000, data[1000:2000] + data[2000:2000]).status_code == 200
    assert chunk(client, uid, 2000, data[2000:] + b"x").status_code == 400  # beyond the declared size
    early = client.post(f"/api/upload-sessions/{uid}/complete", json={})
    assert early.status_code == 400 and "starting at offset 2000" in early.text
    # Transfer-Encoding: chunked without Content-Length is refused before reading.
    r = client.put(f"/api/upload-sessions/{uid}/chunks/2000", content=iter([data[2000:]]))
    assert r.status_code == 400 and "Content-Length" in r.text
    assert chunk(client, uid, 2000, data[2000:]).status_code == 200
    bad = client.post(f"/api/upload-sessions/{uid}/complete", json={"sha256": "1" * 64})
    assert bad.status_code == 400 and "verification failed" in bad.text
    assert client.get(f"/api/upload-sessions/{uid}").json()["status"] == "failed"
    assert not up_svc.part_path(settings, uid).exists()
    # Unrelated endpoints keep the 1 MiB body limit.
    assert client.post(f"/api/upload-sessions/{uid}/complete", content=b"x" * (2 * 1024 * 1024),
                       headers={"Content-Type": "application/json"}).status_code == 413


def test_authentication_and_ownership_before_the_body(client, anon, settings):
    c = new_conversation(client, "归属")
    data = b"0123456789"
    web = begin(client, c["id"], data)
    ro = make_token(client, "ro", [c["id"]])
    rec = make_token(client, "rec", [c["id"]], permissions=RECORDER)
    other = make_token(client, "rec2", [], permissions=RECORDER)
    url = f"/api/upload-sessions/{web['upload_id']}/chunks/0"
    assert anon.put(url, content=data).status_code == 401
    assert anon.put(url, content=data, headers={"Authorization": f"Bearer {ro['token']}"}).status_code == 403
    assert anon.put(url, content=data, headers={"Authorization": f"Bearer {rec['token']}"}).status_code == 404
    assert anon.get(f"/api/upload-sessions/{web['upload_id']}", headers={"Authorization": f"Bearer {rec['token']}"}).status_code == 404
    with TestClient(client.app) as fresh:  # cookie without CSRF header
        fresh.cookies.update(client.cookies)
        assert fresh.put(url, content=data).status_code == 403
    # A token's session is not reachable by the web session or by another token.
    from app.services import recorder as rec_svc

    s = rec_svc.begin_upload(settings, rec["id"], conversation_id=c["id"], filename="t.bin", size_bytes=10,
                             sha256=None, mime_type=None, idempotency_key="own-key-001")
    assert chunk(client, s["upload_id"], 0, data).status_code == 404
    assert anon.put(f"/api/upload-sessions/{s['upload_id']}/chunks/0", content=data,
                    headers={"Authorization": f"Bearer {other['token']}"}).status_code == 404
    h = {"Authorization": f"Bearer {rec['token']}"}
    assert anon.put(f"/api/upload-sessions/{s['upload_id']}/chunks/0", content=data[:4], headers=h).status_code == 200
    # Revoked between chunks: the next chunk is refused before its body is read.
    client.delete(f"/api/tokens/{rec['id']}")
    assert anon.put(f"/api/upload-sessions/{s['upload_id']}/chunks/4", content=data[4:], headers=h).status_code == 401
    with session_scope() as db:
        assert db.get(UploadSession, s["upload_id"]).status == "cancelled"


def test_scope_change_between_chunks_and_deleted_conversation(client, anon, settings):
    c = new_conversation(client, "范围")
    other = new_conversation(client, "其他")
    rec = make_token(client, "rec", [c["id"]], permissions=RECORDER)
    from app.services import recorder as rec_svc

    s = rec_svc.begin_upload(settings, rec["id"], conversation_id=c["id"], filename="x", size_bytes=8,
                             sha256=None, mime_type=None, idempotency_key="scope-key-01")
    h = {"Authorization": f"Bearer {rec['token']}"}
    assert anon.put(f"/api/upload-sessions/{s['upload_id']}/chunks/0", content=b"abcd", headers=h).status_code == 200
    client.put(f"/api/tokens/{rec['id']}/conversations", json={"conversation_ids": [other["id"]]})
    assert anon.put(f"/api/upload-sessions/{s['upload_id']}/chunks/4", content=b"efgh", headers=h).status_code == 404
    w = begin(client, c["id"], b"12345678")
    assert chunk(client, w["upload_id"], 0, b"1234").status_code == 200
    client.delete(f"/api/conversations/{c['id']}")
    assert chunk(client, w["upload_id"], 4, b"5678").status_code == 404


def test_quota_reservation_cancel_expiry_and_sweep(client, settings, worker):
    c = new_conversation(client, "清理")
    settings.storage_quota_bytes = 1000
    a = begin(client, c["id"], b"x" * 600)
    r = client.post(f"/api/conversations/{c['id']}/upload-sessions", json={"filename": "b", "size_bytes": 600})
    assert r.status_code == 507  # the first session's declared size is reserved
    settings.storage_quota_bytes = 0
    assert chunk(client, a["upload_id"], 0, b"x" * 300).status_code == 200
    assert up_svc.part_path(settings, a["upload_id"]).stat().st_size == 300
    assert client.delete(f"/api/upload-sessions/{a['upload_id']}").json()["status"] == "cancelled"
    assert not up_svc.part_path(settings, a["upload_id"]).exists()
    assert chunk(client, a["upload_id"], 300, b"x" * 300).status_code == 400

    b = begin(client, c["id"], b"y" * 10)
    assert chunk(client, b["upload_id"], 0, b"y" * 5).status_code == 200
    d = begin(client, c["id"], b"z" * 3)
    push(client, d["upload_id"], b"z" * 3, 3)
    ready = client.post(f"/api/upload-sessions/{d['upload_id']}/complete", json={}).json()
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(seconds=settings.upload_session_ttl_seconds + 1)
    assert chunk(client, b["upload_id"], 5, b"y" * 5).status_code == 400  # expired
    out = up_svc.sweep(settings, worker.store)
    assert out["files_removed"] == 1  # the finalized-but-never-sent file
    with session_scope() as db:
        assert db.get(Attachment, ready["attachment_id"]) is None
        assert {s.status for s in db.query(UploadSession)} == {"cancelled", "expired"}
    os.utime(up_svc.part_path(settings, b["upload_id"]), (0, 0)) if up_svc.part_path(settings, b["upload_id"]).exists() else None
    up_svc.sweep(settings, worker.store)
    assert list(settings.resumable_dir.glob("*.part")) == []


def test_concurrent_writer_lease(client, settings):
    from app.security.auth import Principal

    c = new_conversation(client, "并发")
    s = begin(client, c["id"], b"a" * 20)
    with session_scope() as db:
        uid = db.get(UploadSession, s["upload_id"]).user_id
    p = Principal(kind="user", user_id=uid)
    lease, _ = up_svc.claim_chunk(settings, p, s["upload_id"], 0, 10)
    r = chunk(client, s["upload_id"], 0, b"a" * 10)
    assert r.status_code == 409 and "being written" in r.text
    up_svc.release_lease(s["upload_id"], lease)
    assert chunk(client, s["upload_id"], 0, b"a" * 10).status_code == 200


def _raw_put(url: str, headers: dict, body: bytes, send_bytes: int) -> None:
    """Send a request whose body stops after send_bytes, then drop the connection."""
    u = urlsplit(url)
    s = socket.create_connection((u.hostname, u.port))
    head = f"PUT {u.path} HTTP/1.1\r\nHost: {u.netloc}\r\nContent-Length: {len(body)}\r\n"
    head += "".join(f"{k}: {v}\r\n" for k, v in headers.items()) + "\r\n"
    s.sendall(head.encode() + body[:send_bytes])
    s.close()


def test_interrupted_chunk_then_resume_over_a_real_connection(live):
    web, base = live["web"], live["url"]
    c = new_conversation(web, "断点续传")
    rec = make_token(web, "rec", [c["id"]], permissions=RECORDER)
    data = os.urandom(3 * 1024 * 1024 + 17)
    from app.services import recorder as rec_svc

    s = rec_svc.begin_upload(live["settings"], rec["id"], conversation_id=c["id"], filename="续传.bin",
                             size_bytes=len(data), sha256=hashlib.sha256(data).hexdigest(), mime_type=None,
                             idempotency_key="resume-key-1")
    h = {"Authorization": f"Bearer {rec['token']}", "Content-Type": "application/octet-stream"}
    one = 1024 * 1024

    def put(offset, part):
        req = urllib.request.Request(f"{base}/api/upload-sessions/{s['upload_id']}/chunks/{offset}", data=part, method="PUT", headers=h)
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())

    def progress():
        req = urllib.request.Request(f"{base}/api/upload-sessions/{s['upload_id']}", headers=h)
        with urllib.request.urlopen(req) as r:
            return json.loads(r.read())

    assert put(0, data[:one])["received_bytes"] == one
    # The second chunk breaks off after 300 KB.
    _raw_put(f"{base}/api/upload-sessions/{s['upload_id']}/chunks/{one}", h, data[one: 2 * one], 300 * 1024)
    import time

    for _ in range(50):  # the server notices the disconnect and releases the chunk
        p = progress()
        if p["received_bytes"] == one and not _lease(s["upload_id"]):
            break
        time.sleep(0.1)
    assert p["received_bytes"] == one and p["status"] == "pending"
    off = p["received_bytes"]
    while off < len(data):
        off = put(off, data[off: off + one])["received_bytes"]
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                       "params": {"name": "complete_attachment_upload", "arguments": {"upload_id": s["upload_id"]}}}).encode()
    req = urllib.request.Request(f"{base}/mcp", data=body, headers={**h, "Content-Type": "application/json",
                                                                     "Accept": "application/json, text/event-stream"})
    with urllib.request.urlopen(req) as r:
        done = json.loads(r.read())["result"]["structuredContent"]
    assert done["status"] == "ready" and done["sha256"] == hashlib.sha256(data).hexdigest()
    assert done["sha256_matches_declared"] is True


def test_stale_writer_lease_cannot_corrupt_or_truncate_committed_chunk(client, settings):
    from app.security.auth import Principal
    from app.services.conversations import Invalid

    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    c = new_conversation(client, "租约隔离")
    s = begin(client, c["id"], b"A" * 10 + b"B" * 10)
    uid = s["upload_id"]
    with session_scope() as db:
        user_id = db.get(UploadSession, uid).user_id
    p = Principal(kind="user", user_id=user_id)

    # Writer A acquires lease at offset 0 and streams bad bytes into its isolated chunk file.
    lease_a, _ = up_svc.claim_chunk(settings, p, uid, 0, 10)
    chunk_a = up_svc.ChunkFile(settings, uid, lease_a, 0, 10)
    chunk_a.write(b"X" * 10)

    # Lease expires; Writer B takes over and commits the valid first chunk.
    fake.advance(seconds=up_svc.LEASE_SECONDS + 1)
    assert chunk(client, uid, 0, b"A" * 10).status_code == 200
    assert up_svc.part_path(settings, uid).read_bytes() == b"A" * 10

    # Writer A tries to commit after takeover -> rejected, and discarding its chunk MUST NOT touch .part.
    try:
        up_svc.commit_chunk(settings, p, uid, lease_a, chunk_a, 10, None)
    except Invalid:
        pass
    else:
        raise AssertionError("stale writer lease must fail to commit")
    assert not chunk_a.path.exists()
    assert up_svc.part_path(settings, uid).read_bytes() == b"A" * 10

    # Second chunk and finalize succeed with exact expected bytes.
    assert chunk(client, uid, 10, b"B" * 10).status_code == 200
    done = client.post(f"/api/upload-sessions/{uid}/complete",
                       json={"sha256": hashlib.sha256(b"A" * 10 + b"B" * 10).hexdigest()})
    assert done.status_code == 200, done.text


def _lease(upload_id: str) -> str | None:
    with session_scope() as db:
        return db.get(UploadSession, upload_id).writer_lease
