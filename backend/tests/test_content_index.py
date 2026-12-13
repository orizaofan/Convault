"""Content index: explicit indexing, extraction/OCR, search results, deletion/cancel/restart safety, access."""

from __future__ import annotations

import threading
from datetime import timedelta

from sqlalchemy import func, select

from app import clock as clock_mod
from app import jobs
from app.db import session_scope
from app.models import AttachmentContent, AttachmentTextChunk, Job
from app.services import content_index as idx

from . import samples
from .conftest import make_token, new_conversation, send, upload
from .content_samples import docx, image_bytes, needs_font, scanned_pdf, text_pdf
from .test_office_zip_sse_share import _make_xlsx
from .test_recorder import tool

CONTRACT_P1 = ["采购合同 第一页", "Supplier: Example Trading Ltd."]
CONTRACT_P2 = ["第十二条 违约责任：每逾期一日按合同总价的千分之三支付违约金。", "Article 12 Liability for late delivery."]


def files(client, cid) -> dict[str, dict]:
    return {f["original_name"]: f for f in client.get(f"/api/conversations/{cid}/files?limit=100").json()["items"]}


def content_hits(client, q, **params) -> list[dict]:
    r = client.get("/api/search", params={"q": q, "types": "content", **params})
    assert r.status_code == 200, r.text
    return r.json()["items"]


def index(client, cid, ids=None) -> dict:
    r = client.post(f"/api/conversations/{cid}/content-index", json={"attachment_ids": ids} if ids else {})
    assert r.status_code == 200, r.text
    return r.json()


def add(client, cid, name, data, text="") -> dict:
    a = upload(client, cid, name, data)
    return send(client, cid, text, [a["id"]])["attachments"][0]


def chunk_count(att_id=None) -> int:
    with session_scope() as db:
        q = select(func.count()).select_from(AttachmentTextChunk)
        if att_id:
            q = q.where(AttachmentTextChunk.attachment_id == att_id)
        return db.scalar(q)


def index_jobs() -> int:
    with session_scope() as db:
        return db.scalar(select(func.count()).select_from(Job).where(Job.kind == idx.JOB_KIND))


def test_upload_alone_does_not_index(client, worker):
    conv = new_conversation(client, "只存储")
    add(client, conv["id"], "notes.txt", "季度预算调整为 120 万元".encode())
    worker.drain()
    assert index_jobs() == 0 and chunk_count() == 0
    f = files(client, conv["id"])["notes.txt"]["content_index"]
    assert f["state"] == "not_indexed" and not f["searchable"] and f["needs_index"]
    s = client.get(f"/api/conversations/{conv['id']}/content-index").json()
    assert s["action"] == "build" and s["needs_index"] == 1 and s["searchable"] == 0
    assert content_hits(client, "预算调整") == []
    assert [h["type"] for h in client.get("/api/search", params={"q": "notes"}).json()["items"]] == ["attachment"]


@needs_font
def test_formats_ocr_and_results(client, worker):
    conv = new_conversation(client, "合同资料")
    cid = conv["id"]
    pdf = add(client, cid, "采购合同.pdf", text_pdf([CONTRACT_P1, CONTRACT_P2]))
    scan = add(client, cid, "扫描件.pdf", scanned_pdf([["关于采购服务器设备的请示"], ["预算总额八十五万元，请批示。"]]))
    png = add(client, cid, "截图.png", image_bytes(["项目代号：青松", "上线日期 2026年11月20日", "Release checklist ready"]))
    jpg = add(client, cid, "照片.jpg", image_bytes(["报销申请单 差旅费用"], fmt="JPEG"))
    webp = add(client, cid, "white.webp", image_bytes(["Invoice total USD 1,908.00"], fmt="WEBP"))
    word = add(client, cid, "会议纪要.docx", docx(["会议纪要：确认第三季度", "预算调整"], table=[["负责人", "赵敏"]]))
    txt = add(client, cid, "旧系统导出.txt", "供应商名单：华东仓储有限公司\r\n联系人 王强".encode("gb18030"))
    md = add(client, cid, "readme.md", "# 部署说明\n\n运行 `docker compose up`，然后检查 **健康状态**。".encode())
    xlsx = add(client, cid, "报表.xlsx", _make_xlsx())
    add(client, cid, "资料.zip", samples.zip_archive())
    add(client, cid, "空白.png", image_bytes([" "]))

    r = index(client, cid)
    assert r["queued"] == 10 and r["running"] == 10 and r["states"]["unsupported"] == 1
    assert index(client, cid)["queued"] == 0  # pressing again adds no work
    assert index_jobs() == 10
    worker.drain()

    f = files(client, cid)
    archive = f["资料.zip"]["content_index"]
    assert archive["state"] == "unsupported" and not archive["searchable"] and "已完整存储" in archive["message"]
    assert f["空白.png"]["content_index"]["state"] == "no_text" and not f["空白.png"]["content_index"]["searchable"]
    for name in ("采购合同.pdf", "扫描件.pdf", "截图.png", "照片.jpg", "white.webp", "会议纪要.docx", "旧系统导出.txt", "readme.md", "报表.xlsx"):
        st = f[name]["content_index"]
        assert st["state"] == "done" and st["searchable"], (name, st)
    assert f["采购合同.pdf"]["content_index"]["method"] == "text" and f["扫描件.pdf"]["content_index"]["method"] == "ocr"
    assert f["采购合同.pdf"]["content_index"]["pages_total"] == 2
    s = client.get(f"/api/conversations/{cid}/content-index").json()
    assert s["action"] is None and s["running"] == 0 and s["searchable"] == 9

    # the contract clause: the PDF, its real page, the source message, highlighted excerpt
    (h,) = content_hits(client, "违约金 千分之三")
    assert h["attachment_id"] == pdf["id"] and h["filename"] == "采购合同.pdf" and h["page"] == 2
    assert h["matching_pages"] == [2] and h["method"] == "text"
    assert h["web_url"].endswith(f"/#/c/{cid}/m/{h['message_seq']}/a/{pdf['id']}")
    assert any(m and t == "违约金" for t, m in h["excerpt_parts"])
    assert content_hits(client, "liability")[0]["attachment_id"] == pdf["id"]  # English, any case
    # scanned PDF and images: OCR, Chinese and English; pages only where the file has pages
    (h,) = content_hits(client, "八十五万元")
    assert h["attachment_id"] == scan["id"] and h["page"] == 2 and h["method"] == "ocr"
    (h,) = content_hits(client, "青松")
    assert h["attachment_id"] == png["id"] and h["page"] is None and h["previewable_image"]
    assert content_hits(client, "checklist")[0]["attachment_id"] == png["id"]
    assert content_hits(client, "差旅费用")[0]["attachment_id"] == jpg["id"]
    assert content_hits(client, "1,908.00")[0]["attachment_id"] == webp["id"]
    # DOCX (paragraphs and table cells), GB18030 text, Markdown; Chinese across a line break
    assert content_hits(client, "第三季度预算调整")[0]["attachment_id"] == word["id"]
    assert content_hits(client, "赵敏")[0]["attachment_id"] == word["id"]
    assert content_hits(client, "华东仓储")[0]["attachment_id"] == txt["id"]
    assert content_hits(client, "健康状态")[0]["attachment_id"] == md["id"]
    # all terms must be in the same chunk (page): page 1 and page 2 terms do not combine
    assert content_hits(client, "Supplier 违约金") == []
    # every type together still works, and content results carry the type "content"
    types = {x["type"] for x in client.get("/api/search", params={"q": "合同"}).json()["items"]}
    assert {"conversation", "attachment", "content"} <= types
    (sheet_hit,) = content_hits(client, "XlsxUniqueToken42")
    assert sheet_hit["attachment_id"] == xlsx["id"] and sheet_hit["page"] == 2
    assert content_hits(client, "inside an archive") == []


@needs_font
def test_new_files_need_update_and_retries_do_not_duplicate(client, worker):
    conv = new_conversation(client, "增量")
    cid = conv["id"]
    add(client, cid, "a.txt", "第一份材料 alpha".encode())
    index(client, cid)
    worker.drain()
    b = add(client, cid, "b.txt", "第二份材料 bravo".encode())
    worker.drain()
    s = client.get(f"/api/conversations/{cid}/content-index").json()
    assert s["action"] == "update" and s["needs_index"] == 1 and index_jobs() == 1  # nothing ran by itself
    assert content_hits(client, "bravo") == []
    r = index(client, cid)
    assert r["queued"] == 1  # only the new file
    worker.drain()
    assert content_hits(client, "bravo")[0]["attachment_id"] == b["id"] and content_hits(client, "alpha")
    # an explicit retry of one file re-runs it; its previous text stays searchable meanwhile
    assert index(client, cid, [b["id"]])["queued"] == 1
    assert content_hits(client, "bravo")
    worker.drain()
    assert chunk_count(b["id"]) == 1


def test_permanent_failures_and_limits(client, worker, settings):
    conv = new_conversation(client, "失败")
    cid = conv["id"]
    add(client, cid, "broken.pdf", b"%PDF-1.4\n" + b"\x00garbage" * 50)
    add(client, cid, "simple.pdf", samples.pdf())
    add(client, cid, "binary.txt", bytes(range(256)) * 3)  # a binary file renamed .txt
    settings.index_max_text_bytes = 1000
    add(client, cid, "big.txt", b"x" * 2000)
    index(client, cid)
    worker.drain()
    f = files(client, cid)
    assert f["broken.pdf"]["content_index"]["state"] == "failed"
    assert f["broken.pdf"]["content_index"]["error_code"] == "corrupt" and "损坏" in f["broken.pdf"]["content_index"]["message"]
    assert not f["broken.pdf"]["content_index"]["needs_index"]  # retrying would fail the same way
    assert f["broken.pdf"]["content_index"]["retryable"]  # but the user may still retry it
    assert f["big.txt"]["content_index"]["state"] == "unsupported" and f["big.txt"]["content_index"]["error_code"] == "too_large"
    assert f["simple.pdf"]["content_index"]["state"] == "done"
    assert f["binary.txt"]["content_index"]["error_code"] == "corrupt" and chunk_count(f["binary.txt"]["id"]) == 0
    s = client.get(f"/api/conversations/{cid}/content-index").json()
    assert s["action"] is None and s["states"]["failed"] == 2


@needs_font
def test_encrypted_and_page_limit(client, worker, settings):
    conv = new_conversation(client, "边界")
    cid = conv["id"]
    add(client, cid, "locked.pdf", text_pdf([["机密内容"]], password="secret123"))
    settings.index_max_pdf_pages = 1
    add(client, cid, "long.pdf", text_pdf([["第一页 关键词甲"], ["第二页 关键词乙"]]))
    index(client, cid)
    worker.drain()
    f = files(client, cid)
    assert f["locked.pdf"]["content_index"]["error_code"] == "encrypted"
    long = f["long.pdf"]["content_index"]
    assert long["state"] == "partial" and long["error_code"] == "page_limit" and long["searchable"]
    assert content_hits(client, "关键词甲") and content_hits(client, "关键词乙") == []


def test_extraction_timeout(client, worker, settings, tmp_path, monkeypatch):
    # A real, deliberately waiting child makes this independent of OCR speed.
    script = tmp_path / "waiting.py"
    script.write_text("import signal, sys\nsys.stdin.read()\nsignal.pause()\n")
    monkeypatch.setattr(idx, "EXTRACTOR", script)
    settings.index_file_timeout_seconds = 1
    cid = new_conversation(client, "处理超时")["id"]
    add(client, cid, "slow.txt", b"ordinary text")
    index(client, cid)
    worker.drain()
    st = files(client, cid)["slow.txt"]["content_index"]
    assert st["error_code"] == "timeout" and st["state"] == "failed" and st["needs_index"]


@needs_font
def test_memory_limit_is_contained(client, worker, settings):
    conv = new_conversation(client, "内存")
    settings.index_child_memory_bytes = 300 * 1024 * 1024  # too little for the OCR runtime
    a = add(client, conv["id"], "scan.png", image_bytes(["内存上限测试"]))
    index(client, conv["id"])
    worker.drain()
    st = files(client, conv["id"])["scan.png"]["content_index"]
    assert st["state"] == "failed" and st["error_code"] in ("memory", "crashed"), st
    assert chunk_count(a["id"]) == 0
    assert client.get("/healthz").status_code == 200  # the app and worker are unaffected


def test_delete_excludes_immediately_and_purges(client, worker):
    conv = new_conversation(client, "删除")
    cid = conv["id"]
    a = add(client, cid, "a.txt", "删除测试 甲方材料".encode())
    b = add(client, cid, "b.txt", "删除测试 乙方材料".encode())
    c = add(client, cid, "c.txt", "删除测试 丙方材料".encode())
    index(client, cid)
    worker.drain()
    assert len(content_hits(client, "删除测试")) == 3

    assert client.delete(f"/api/attachments/{a['id']}").status_code == 200
    assert {h["attachment_id"] for h in content_hits(client, "删除测试")} == {b["id"], c["id"]}  # before any purge
    assert client.delete(f"/api/messages/{b['message_id']}").status_code == 200
    assert [h["attachment_id"] for h in content_hits(client, "删除测试")] == [c["id"]]
    worker.drain()
    assert chunk_count(a["id"]) == 0 and chunk_count(b["id"]) == 0  # derived text purged with the file

    assert client.delete(f"/api/conversations/{cid}").status_code == 200
    assert content_hits(client, "删除测试") == []
    worker.drain()
    assert chunk_count() == 0
    with session_scope() as db:
        assert db.scalar(select(func.count()).select_from(AttachmentContent)) == 0


@needs_font
def test_deletion_while_processing_is_not_resurrected(client, worker, monkeypatch):
    conv = new_conversation(client, "处理中删除")
    cid = conv["id"]
    late = add(client, cid, "late.png", image_bytes(["处理结束前已删除"]))
    killed = add(client, cid, "killed.pdf", scanned_pdf([["长时间扫描"]] * 6))
    real = idx.run_extraction
    outcomes = {}

    def deleting_late(s, path, kind, keep_going):
        out = real(s, path, kind, keep_going)
        if kind.startswith("image/"):  # extraction finished, the source is deleted before the write
            assert client.delete(f"/api/attachments/{late['id']}").status_code == 200
        outcomes[kind] = out
        return out

    monkeypatch.setattr(idx, "run_extraction", deleting_late)
    index(client, cid, [late["id"]])
    worker.drain()
    assert outcomes["image/png"].segments and chunk_count(late["id"]) == 0

    # deleted while the extraction process runs: it is killed at the next check
    def deleting_first(s, path, kind, keep_going):
        assert client.delete(f"/api/messages/{killed['message_id']}").status_code == 200
        out = real(s, path, kind, keep_going)
        outcomes["pdf"] = out
        return out

    monkeypatch.setattr(idx, "run_extraction", deleting_first)
    index(client, cid, [killed["id"]])
    worker.drain()
    assert outcomes["pdf"].stopped and outcomes["pdf"].pages_done < 6
    assert chunk_count(killed["id"]) == 0 and content_hits(client, "长时间扫描") == []


@needs_font
def test_cancel_keeps_earlier_results(client, worker):
    conv = new_conversation(client, "取消")
    cid = conv["id"]
    a = add(client, cid, "a.png", image_bytes(["取消测试原有结果"]))
    b = add(client, cid, "b.txt", "从未索引的文件 delta".encode())
    index(client, cid, [a["id"]])
    worker.drain()
    r = index(client, cid, [a["id"], b["id"]])
    assert r["queued"] == 2
    c = client.post(f"/api/conversations/{cid}/content-index/cancel").json()
    assert c["cancelled"] == 2 and c["running"] == 0
    worker.drain()  # the queued jobs find their run cancelled and do nothing
    f = files(client, cid)
    assert f["a.png"]["content_index"]["state"] == "cancelled" and f["a.png"]["content_index"]["searchable"]
    assert f["b.txt"]["content_index"]["state"] == "cancelled" and not f["b.txt"]["content_index"]["searchable"]
    assert content_hits(client, "原有结果") and content_hits(client, "delta") == []
    s = client.get(f"/api/conversations/{cid}/content-index").json()
    assert s["action"] == "update" and s["needs_index"] == 2


def test_worker_restart_resumes_and_gives_up(client, worker):
    conv = new_conversation(client, "重启")
    cid = conv["id"]
    attachment = add(client, cid, "r.txt", "重启后继续 echo".encode())
    index(client, cid)
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    with session_scope() as db:  # a worker claims the job and dies without finishing
        j = jobs.claim(db, "dead-worker", worker.lease, [idx.JOB_KIND])
        assert j is not None
    with session_scope() as db:
        row = db.scalar(select(AttachmentContent))
        row.status, row.attempts = "processing", 1
    assert worker.drain() == 0  # still leased
    fake.advance(seconds=worker.lease + 1)
    worker.drain()
    st = files(client, cid)["r.txt"]["content_index"]
    assert st["state"] == "done" and content_hits(client, "echo")

    # a file whose job keeps dying is failed after MAX_ATTEMPTS, not retried forever
    index(client, cid, [attachment["id"]])
    for _ in range(idx.MAX_ATTEMPTS):
        with session_scope() as db:
            assert jobs.claim(db, "dead-worker", worker.lease, [idx.JOB_KIND]) is not None
            db.scalar(select(AttachmentContent)).attempts += 1
        fake.advance(seconds=worker.lease + 1)
    worker.drain()
    assert content_hits(client, "echo")[0]["attachment_id"] == attachment["id"]
    # The worker reconciles orphaned runs periodically, after a grace period on the database clock.
    with session_scope() as db:
        row = db.get(AttachmentContent, attachment["id"])
        row.requested_at = db.scalar(select(func.now())) - timedelta(minutes=3)
    assert worker.periodic(force=True)["index_rows_failed"] == 1
    st = files(client, cid)["r.txt"]["content_index"]
    assert st["state"] == "failed" and st["error_code"] == "interrupted" and st["searchable"]
    assert content_hits(client, "echo")[0]["attachment_id"] == attachment["id"]


def test_reconcile_fails_rows_without_a_job(client, worker):
    conv = new_conversation(client, "对账")
    add(client, conv["id"], "x.txt", b"reconcile me")
    index(client, conv["id"])
    with session_scope() as db:
        db.query(Job).delete()
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    with session_scope() as db:
        db.execute(AttachmentContent.__table__.update().values(requested_at=fake.now() - timedelta(minutes=5)))
    with session_scope() as db:
        assert idx.reconcile(db) == 1
    assert files(client, conv["id"])["x.txt"]["content_index"]["error_code"] == "interrupted"


def test_access_tokens_and_mcp(client, anon, worker, settings):
    mine = new_conversation(client, "可读会话")
    other = new_conversation(client, "其他会话")
    a = add(client, mine["id"], "spec.md", "授权范围内的规格说明 gamma".encode())
    add(client, other["id"], "secret.md", "范围外的规格说明 gamma".encode())
    for c in (mine, other):
        index(client, c["id"])
    worker.drain()
    assert len(content_hits(client, "gamma")) == 2

    tok = make_token(client, "reader", [mine["id"]])
    h = {"Authorization": f"Bearer {tok['token']}"}
    r = anon.get("/api/search", params={"q": "gamma", "types": "content"}, headers=h).json()["items"]
    assert [x["attachment_id"] for x in r] == [a["id"]]
    assert anon.get("/api/search", params={"q": "gamma", "conversation_id": other["id"]}, headers=h).status_code == 404
    # tokens cannot start, cancel or even look at indexing
    for method, path in (("post", f"/api/conversations/{mine['id']}/content-index"),
                         ("post", f"/api/conversations/{mine['id']}/content-index/cancel"),
                         ("get", f"/api/conversations/{mine['id']}/content-index")):
        assert getattr(anon, method)(path, headers=h).status_code == 403
    assert anon.post(f"/api/conversations/{mine['id']}/content-index").status_code == 401

    # MCP: same results, references to download the original, no indexing tool
    res = tool(anon, tok, "search_content", query="gamma", types=["content"])
    assert [x["attachment_id"] for x in res["items"]] == [a["id"]] and "content" in res["how_to_open"]
    att = tool(anon, tok, "get_attachment", attachment_id=a["id"])
    assert att["content_index"]["searchable"] and att["download"]["url"]
    from .test_recorder import mcp_post

    names = [t["name"] for t in mcp_post(anon, {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, tok["token"]).json()["result"]["tools"]]
    # No general indexing tool; only the Steward's, which works solely under an assignment where the user
    # enabled indexing (tests/test_steward.py).
    # Independently of what any token is shown: among ALL registered tools there is no general indexing
    # tool, only the Steward's, which works solely under an assignment where the user enabled indexing.
    import anyio

    from app.mcp_server import build_mcp

    registered = [t.name for t in anyio.run(build_mcp(settings).list_tools)]
    assert [n for n in registered if "index" in n] == ["steward_request_indexing"]
    # And this read-only token is not shown even the Steward's (tools/list follows permissions, 2026-11-11).
    assert [n for n in names if "index" in n] == []
    # a write-only Recorder token cannot read through content search either
    rec = make_token(client, "writer", [mine["id"]], permissions=["append_messages"])
    assert "error" in tool(anon, rec, "search_content", query="gamma")


def test_content_timeout_does_not_hide_other_results(client, worker, monkeypatch):
    """A file-content scan that hits the statement timeout returns the other result types, marked incomplete."""
    from sqlalchemy.exc import OperationalError
    from sqlalchemy.orm import Session

    conv = new_conversation(client, "超时 omega")
    add(client, conv["id"], "omega.txt", "omega 文件内容".encode())
    send(client, conv["id"], "omega 消息")
    index(client, conv["id"])
    worker.drain()
    real = Session.execute

    def slow(self, stmt, *a, **kw):
        if "attachment_text_chunks" in str(stmt) and "EXISTS" in str(stmt).upper() or "cand" in str(stmt):
            raise OperationalError(str(stmt)[:40], {}, Exception("canceling statement due to statement timeout"))
        return real(self, stmt, *a, **kw)

    monkeypatch.setattr(Session, "execute", slow)
    r = client.get("/api/search", params={"q": "omega"}).json()
    assert {i["type"] for i in r["items"]} == {"conversation", "message", "attachment"}
    assert r["incomplete"]["content"] == "timeout" and "3 个字以上" in r["incomplete"]["message"]
