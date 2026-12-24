"""Phase 1: conversations, messages, arbitrary attachments, persistence, downloads."""

from __future__ import annotations

import hashlib

from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.models import Attachment

from . import samples
from .conftest import login, new_conversation, send, upload


def sha(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def test_core_flow_arbitrary_files_persist_and_download_identically(app, client: TestClient):
    conv = new_conversation(client, "项目资料：合同与报价")
    files = {
        "报价单.pdf": (samples.pdf(), "application/pdf"),
        "合同草案.docx": (samples.docx(), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "预算.xlsx": (samples.xlsx(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
        "现场照片.png": (samples.png(), "image/png"),
        "源码.zip": (samples.zip_archive(), "application/zip"),
        "data.weird-ext": (samples.unknown_binary(), ""),
        "no_extension": (samples.unknown_binary(100), "application/x-whatever"),
    }
    uploaded = {name: upload(client, conv["id"], name, data, mime) for name, (data, mime) in files.items()}
    for name, a in uploaded.items():
        assert a["sha256"] == sha(files[name][0])
        assert a["size_bytes"] == len(files[name][0])
        assert a["original_name"] == name
        assert a["status"] == "staged"
    assert uploaded["现场照片.png"]["detected_mime"] == "image/png"
    assert uploaded["报价单.pdf"]["detected_mime"] == "application/pdf"
    assert uploaded["data.weird-ext"]["detected_mime"] is None  # unknown => generic attachment

    # Same original filename, different bytes: both kept, neither overwritten.
    d1 = upload(client, conv["id"], "notes.txt", "第一版".encode())
    d2 = upload(client, conv["id"], "notes.txt", "第二版".encode())
    assert d1["id"] != d2["id"] and d1["sha256"] != d2["sha256"]

    m1 = send(client, conv["id"], "你好，这是第一批资料。包含合同、报价和照片。")
    m2 = send(client, conv["id"], "附件如下", [a["id"] for a in uploaded.values()])
    m3 = send(client, conv["id"], "", [d1["id"], d2["id"]])  # attachment-only message
    assert m1["seq"] == 1 and m2["seq"] == 2 and m3["seq"] == 3
    assert [a["original_name"] for a in m2["attachments"]] == list(files)

    # "Refresh": a brand-new browser session sees everything persisted.
    with TestClient(app) as fresh:
        login(fresh)
        convs = fresh.get("/api/conversations").json()["items"]
        assert [c["title"] for c in convs] == ["项目资料：合同与报价"]
        assert convs[0]["message_count"] == 3 and convs[0]["attachment_count"] == 9
        msgs = fresh.get(f"/api/conversations/{conv['id']}/messages").json()["items"]
        assert [m["text"] for m in msgs] == ["你好，这是第一批资料。包含合同、报价和照片。", "附件如下", ""]
        all_atts = [a for m in msgs for a in m["attachments"]]
        expected = {**{n: d for n, (d, _) in files.items()}}
        for a in all_atts:
            r = fresh.get(f"/api/attachments/{a['id']}/content")
            assert r.status_code == 200
            assert sha(r.content) == a["sha256"]
            assert r.headers["x-content-sha256"] == a["sha256"]
            assert r.headers["content-disposition"].startswith("attachment;")
            assert r.headers["x-content-type-options"] == "nosniff"
            if a["original_name"] in expected:
                assert r.content == expected[a["original_name"]]
        notes = sorted(fresh.get(f"/api/attachments/{a['id']}/content").content.decode() for a in all_atts if a["original_name"] == "notes.txt")
        assert notes == sorted(["第一版", "第二版"])


def test_storage_keys_are_server_generated(client, settings):
    conv = new_conversation(client, "keys")
    a = upload(client, conv["id"], "../../etc/passwd", b"root:x:0:0")
    assert a["original_name"] == "passwd"
    with session_scope() as db:
        row = db.get(Attachment, a["id"])
        assert "passwd" not in row.storage_key and ".." not in row.storage_key
        assert (settings.blobs_dir / row.storage_key).is_file()
    # Nothing outside the blob root was written.
    assert not (settings.data_dir.parent / "etc").exists()


def test_image_preview_inline_only_for_safe_raster(client):
    conv = new_conversation(client, "images")
    img = upload(client, conv["id"], "photo.png", samples.png(size=(1200, 800)), "image/png")
    svg = upload(client, conv["id"], "x.svg", samples.svg_with_script(), "image/svg+xml")
    html = upload(client, conv["id"], "page.html", b"<script>alert(1)</script>", "text/html")
    send(client, conv["id"], "", [img["id"], svg["id"], html["id"]])
    assert img["previewable_image"] and img["image_width"] == 1200
    # SVG gets a rasterized preview (never its markup inline); HTML none at all.
    assert svg["preview"] == "svg" and not html["previewable_image"]
    r = client.get(f"/api/attachments/{svg['id']}/content?inline=1")
    assert r.headers["content-type"] == "application/octet-stream" and r.headers["content-disposition"].startswith("attachment")

    r = client.get(f"/api/attachments/{img['id']}/content?inline=1")
    assert r.headers["content-type"] == "image/png" and r.headers["content-disposition"].startswith("inline")
    assert "sandbox" in r.headers["content-security-policy"]
    t = client.get(f"/api/attachments/{img['id']}/thumbnail")
    assert t.status_code == 200 and t.headers["content-type"] == "image/webp" and t.content[:4] == b"RIFF"

    for bad in (svg, html):
        r = client.get(f"/api/attachments/{bad['id']}/content?inline=1")
        assert r.headers["content-type"] == "application/octet-stream"
        assert r.headers["content-disposition"].startswith("attachment")
        assert "sandbox" in r.headers["content-security-policy"]
    assert client.get(f"/api/attachments/{html['id']}/thumbnail").status_code == 404
    t = client.get(f"/api/attachments/{svg['id']}/thumbnail")  # a re-encoded raster, never the markup
    assert t.headers["content-type"] == "image/webp" and t.content[:4] == b"RIFF"


def test_corrupt_image_still_stored_and_downloadable(client):
    conv = new_conversation(client, "corrupt")
    data = b"\x89PNG\r\n\x1a\n" + b"garbage" * 100
    a = upload(client, conv["id"], "broken.png", data, "image/png")
    send(client, conv["id"], "", [a["id"]])
    assert client.get(f"/api/attachments/{a['id']}/thumbnail").status_code == 404
    assert client.get(f"/api/attachments/{a['id']}/content").content == data


def test_upload_limit_rejects_and_leaves_no_partials(client, settings):
    conv = new_conversation(client, "limits")
    big = b"x" * (settings.max_upload_bytes + 1)
    r = client.post(f"/api/conversations/{conv['id']}/uploads?filename=big.bin", content=big)
    assert r.status_code == 413
    # Chunked body without Content-Length is also cut off mid-stream.
    def gen():
        for _ in range(21):
            yield b"y" * (1024 * 1024)
    r = client.post(f"/api/conversations/{conv['id']}/uploads?filename=big2.bin", content=gen())
    assert r.status_code == 413
    assert list(settings.tmp_dir.glob("*.part")) == []
    with session_scope() as db:
        assert db.query(Attachment).count() == 0
    cfg = client.get("/api/config").json()
    assert cfg["max_upload_bytes"] == settings.max_upload_bytes


def test_quota(app, client, settings):
    settings.storage_quota_bytes = 1000
    conv = new_conversation(client, "quota")
    upload(client, conv["id"], "a.bin", b"a" * 900)
    r = client.post(f"/api/conversations/{conv['id']}/uploads?filename=b.bin", content=b"b" * 200)
    assert r.status_code == 507


def test_pagination_upward_loading(client):
    conv = new_conversation(client, "long")
    for i in range(1, 121):
        send(client, conv["id"], f"消息 {i}")
    page = client.get(f"/api/conversations/{conv['id']}/messages?limit=50").json()
    assert [m["seq"] for m in page["items"]] == list(range(71, 121)) and page["has_more"]
    page2 = client.get(f"/api/conversations/{conv['id']}/messages?limit=50&before_seq=71").json()
    assert [m["seq"] for m in page2["items"]] == list(range(21, 71)) and page2["has_more"]
    page3 = client.get(f"/api/conversations/{conv['id']}/messages?limit=50&before_seq=21").json()
    assert [m["seq"] for m in page3["items"]] == list(range(1, 21)) and not page3["has_more"]
    newer = client.get(f"/api/conversations/{conv['id']}/messages?after_seq=118").json()
    assert [m["seq"] for m in newer["items"]] == [119, 120]


def test_rename_archive_search(client):
    a = new_conversation(client, "Alpha 项目")
    new_conversation(client, "Beta")
    assert client.patch(f"/api/conversations/{a['id']}", json={"title": "Alpha 二期"}).json()["title"] == "Alpha 二期"
    assert [c["title"] for c in client.get("/api/conversations?q=二期").json()["items"]] == ["Alpha 二期"]
    assert [c["title"] for c in client.get("/api/conversations?q=%25").json()["items"]] == []  # LIKE wildcards escaped
    client.patch(f"/api/conversations/{a['id']}", json={"archived": True})
    assert [c["title"] for c in client.get("/api/conversations").json()["items"]] == ["Beta"]
    assert [c["title"] for c in client.get("/api/conversations?archived=only").json()["items"]] == ["Alpha 二期"]
    assert client.post("/api/conversations", json={"title": "   "}).status_code == 400


def test_message_idempotency_and_attachment_rules(client):
    c1 = new_conversation(client, "c1")
    c2 = new_conversation(client, "c2")
    a = upload(client, c1["id"], "x.bin", b"123")
    body = {"text": "hi", "attachment_ids": [a["id"]], "client_message_id": "client-1"}
    r1 = client.post(f"/api/conversations/{c1['id']}/messages", json=body)
    r2 = client.post(f"/api/conversations/{c1['id']}/messages", json=body)
    assert r1.status_code == 201 and r2.status_code == 200 and r1.json()["id"] == r2.json()["id"]
    # cannot re-bind or cross conversations
    assert client.post(f"/api/conversations/{c1['id']}/messages", json={"text": "", "attachment_ids": [a["id"]]}).status_code == 400
    b = upload(client, c1["id"], "y.bin", b"456")
    assert client.post(f"/api/conversations/{c2['id']}/messages", json={"text": "", "attachment_ids": [b["id"]]}).status_code == 400
    assert client.post(f"/api/conversations/{c1['id']}/messages", json={"text": "  "}).status_code == 400


def test_abandoned_unsent_uploads_are_swept(client, settings, worker):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv = new_conversation(client, "sweep")
    staged = upload(client, conv["id"], "never-sent.bin", b"zzz")
    kept = upload(client, conv["id"], "sent.bin", b"kkk")
    send(client, conv["id"], "", [kept["id"]])
    fake.advance(hours=settings.staged_upload_abandon_hours + 1)
    worker.periodic(force=True)
    with session_scope() as db:
        assert db.get(Attachment, staged["id"]) is None
        assert db.get(Attachment, kept["id"]) is not None
    assert client.get(f"/api/attachments/{kept['id']}/content").content == b"kkk"


def test_remove_unsent_upload(client):
    conv = new_conversation(client, "remove")
    a = upload(client, conv["id"], "oops.bin", b"oops")
    assert client.delete(f"/api/uploads/{a['id']}").status_code == 200
    assert client.get(f"/api/attachments/{a['id']}").status_code == 404
    b = upload(client, conv["id"], "keep.bin", b"keep")
    send(client, conv["id"], "", [b["id"]])
    assert client.delete(f"/api/uploads/{b['id']}").status_code == 400


def test_session_expiry(client):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    assert client.get("/api/conversations").status_code == 200
    fake.advance(days=31)
    assert client.get("/api/conversations").status_code == 401


def test_incremental_chat_counts_include_files_and_deletions(client):
    cid = new_conversation(client, "计数同步")["id"]
    first = send(client, cid, "first")
    file = upload(client, cid, "data.txt", b"abc")
    last = send(client, cid, "last", [file["id"]])
    url = f"/api/conversations/{cid}"
    messages = url + "/messages"
    assert "counts" not in client.get(messages).json()
    page = client.get(messages, params={"after_seq": 0, "limit": 1}).json()
    assert page["has_more"] and page["items"][0]["seq"] == first["seq"]
    assert page["counts"]["last_seq"] == last["seq"]
    assert page["counts"]["message_count"] == 2
    assert page["counts"]["attachment_count"] == 1 and page["counts"]["attachment_bytes"] == 3
    client.delete("/api/messages/" + first["id"]).raise_for_status()
    latest = client.get(messages, params={"after_seq": first["seq"]}).json()
    assert latest["counts"]["message_count"] == 1
    header = client.get(url).json()
    assert latest["counts"] == {key: header[key] for key in latest["counts"]}
    assert "counts" not in client.get(messages, params={"after_seq": last["seq"]}).json()
