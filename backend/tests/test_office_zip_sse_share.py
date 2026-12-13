"""Tests for 2026-11-21 batch 2: PPTX/XLSX content indexing, safe ZIP archive preview,
selective message share links + notes, and SSE event hub / auth boundary."""

from __future__ import annotations

import asyncio
import io
import zipfile

from app.events import EventHub

from .conftest import new_conversation, send, upload


def _make_pptx() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>',
        )
        zf.writestr(
            "ppt/slides/slide1.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            "<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第一页标题 AlphaDeckSlideOne</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
        )
        zf.writestr(
            "ppt/slides/slide2.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            "<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第二页结论 BetaDeckSlideTwo</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>",
        )
        zf.writestr(
            "ppt/notesSlides/notesSlide2.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"'
            ' xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
            "<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>演讲者备注 SpeakerNoteSecret99</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>",
        )
    return buf.getvalue()


def _make_xlsx() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "xl/workbook.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheets><sheet name="季度汇总" sheetId="1"/><sheet name="明细表" sheetId="2"/></sheets></workbook>',
        )
        zf.writestr(
            "xl/sharedStrings.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            "<si><t>项目预算</t></si><si><t>XlsxUniqueToken42</t></si></sst>",
        )
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1"><v>98500</v></c></row></sheetData></worksheet>',
        )
        zf.writestr(
            "xl/worksheets/sheet2.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row></sheetData></worksheet>',
        )
    return buf.getvalue()


# Minimal valid 1x1 transparent PNG
_PNG_1X1 = (
    b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01"
    b"\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc`\x00\x00"
    b"\x00\x02\x00\x01H\xaf\xa4q\x00\x00\x00\x00IEND\xaeB`\x82"
)


def _make_zip() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("README.md", "# 项目说明\n欢迎使用 Convault ZIP 预览。\n".encode("utf-8"))
        zf.writestr("src/app.py", "def greet():\n    return 'hello-zip-preview'\n".encode("utf-8"))
        zf.writestr("assets/shot.png", _PNG_1X1)
        zf.writestr("assets/fake.png", b"<html><script>alert(1)</script></html>")
        zf.writestr("slides/deck.pptx", _make_pptx())
        zf.writestr("bin/blob.bin", b"\x00\x01\x02\x03\x00\xff\xfe" * 20)
    return buf.getvalue()


def test_pptx_and_xlsx_content_indexing_and_search(client, worker):
    conv = client.post("/api/conversations", json={"title": "Office 索引测试", "auto_index": True}).json()
    pptx = upload(
        client,
        conv["id"],
        "deck.pptx",
        _make_pptx(),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    xlsx = upload(
        client,
        conv["id"],
        "budget.xlsx",
        _make_xlsx(),
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    )
    send(client, conv["id"], "附上演示文稿和表格", [pptx["id"], xlsx["id"]])

    # Office OOXML files expose structured "office" preview (never raw .zip archive preview)
    assert client.get(f"/api/attachments/{pptx['id']}").json()["preview"] == "office"
    assert client.get(f"/api/attachments/{xlsx['id']}").json()["preview"] == "office"
    assert client.get(f"/api/attachments/{pptx['id']}/archive").status_code == 415
    assert client.get(f"/api/attachments/{xlsx['id']}/archive").status_code == 415

    # Structured standalone Office preview API
    p_view = client.get(f"/api/attachments/{pptx['id']}/office")
    assert p_view.status_code == 200, p_view.text
    p_data = p_view.json()
    assert p_data["kind"] == "pptx" and p_data["total_pages"] == 2
    assert any("SpeakerNoteSecret99" in s["notes"] for s in p_data["slides"])

    x_view = client.get(f"/api/attachments/{xlsx['id']}/office")
    assert x_view.status_code == 200, x_view.text
    x_data = x_view.json()
    assert x_data["kind"] == "xlsx" and x_data["total_sheets"] == 2
    assert x_data["sheets"][0]["name"] == "季度汇总" and x_data["sheets"][0]["rows"][0][:2] == ["项目预算", "98500"]
    assert x_data["sheets"][1]["name"] == "明细表" and "XlsxUniqueToken42" in x_data["sheets"][1]["rows"][0]

    worker.drain()

    # Slide 2 speaker note indexed on page 2
    s_ppt = client.get("/api/search", params={"q": "SpeakerNoteSecret99", "conversation_id": conv["id"], "types": "content"}).json()
    assert len(s_ppt["items"]) == 1
    assert s_ppt["items"][0]["attachment_id"] == pptx["id"]
    assert s_ppt["items"][0]["page"] == 2

    # Sheet 2 shared string indexed on page 2
    s_xls = client.get("/api/search", params={"q": "XlsxUniqueToken42", "conversation_id": conv["id"], "types": "content"}).json()
    assert len(s_xls["items"]) == 1
    assert s_xls["items"][0]["attachment_id"] == xlsx["id"]
    assert s_xls["items"][0]["page"] == 2


def test_zip_archive_directory_and_text_member_preview_and_isolation(client, anon):
    conv = new_conversation(client, "ZIP 预览测试")
    other = new_conversation(client, "隔离会话")
    z = upload(client, conv["id"], "bundle.zip", _make_zip(), "application/zip")
    txt = upload(client, conv["id"], "plain.txt", b"not a zip", "text/plain")
    send(client, conv["id"], "代码包", [z["id"], txt["id"]])

    meta = client.get(f"/api/attachments/{z['id']}").json()
    assert meta["preview"] == "archive"

    listing = client.get(f"/api/attachments/{z['id']}/archive")
    assert listing.status_code == 200, listing.text
    data = listing.json()
    assert data["total_entries"] == 6 and data["truncated"] is False
    by_path = {e["display_path"]: e for e in data["entries"]}
    assert by_path["src/app.py"]["previewable"] is True and by_path["src/app.py"]["preview_kind"] == "text"
    assert by_path["assets/shot.png"]["previewable"] is True and by_path["assets/shot.png"]["preview_kind"] == "image"
    assert by_path["slides/deck.pptx"]["previewable"] is True and by_path["slides/deck.pptx"]["preview_kind"] == "office"
    assert by_path["bin/blob.bin"]["previewable"] is False and by_path["bin/blob.bin"]["preview_kind"] is None

    member = client.get(f"/api/attachments/{z['id']}/archive/entry", params={"path": "src/app.py"})
    assert member.status_code == 200
    assert "hello-zip-preview" in member.json()["text"]

    # PNG member served safely via magic-byte check; disguised HTML-as-PNG rejected
    img = client.get(f"/api/attachments/{z['id']}/archive/raw", params={"path": "assets/shot.png"})
    assert img.status_code == 200 and img.headers["content-type"].startswith("image/png")
    assert img.content == _PNG_1X1
    assert client.get(f"/api/attachments/{z['id']}/archive/raw", params={"path": "assets/fake.png"}).status_code == 400

    # PPTX member inside ZIP extracts slide text + speaker notes in memory
    ppt = client.get(f"/api/attachments/{z['id']}/archive/entry", params={"path": "slides/deck.pptx"})
    assert ppt.status_code == 200, ppt.text
    ppt_data = ppt.json()
    assert ppt_data["kind"] == "office" and ppt_data["encoding"] == "pptx"
    assert "SpeakerNoteSecret99" in ppt_data["text"] and "第 2 页" in ppt_data["text"]

    # Single-member streaming download works directly from ZIP
    dl = client.get(f"/api/attachments/{z['id']}/archive/download", params={"path": "slides/deck.pptx"})
    assert dl.status_code == 200
    assert "attachment" in dl.headers["content-disposition"] and "deck.pptx" in dl.headers["content-disposition"]
    assert dl.content[:2] == b"PK"

    # Binary entry refused cleanly; non-ZIP returns 415
    assert client.get(f"/api/attachments/{z['id']}/archive/entry", params={"path": "bin/blob.bin"}).status_code == 400
    assert client.get(f"/api/attachments/{txt['id']}/archive").status_code == 415

    # Scoped token for `other` cannot inspect, view image, or download from `conv`'s ZIP
    scoped = client.post("/api/tokens", json={"name": "zip-other", "conversation_ids": [other["id"]], "expires_in_days": 7}).json()
    h = {"Authorization": f"Bearer {scoped['token']}"}
    assert anon.get(f"/api/attachments/{z['id']}/archive", headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{z['id']}/archive/entry", params={"path": "src/app.py"}, headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{z['id']}/archive/raw", params={"path": "assets/shot.png"}, headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{z['id']}/archive/download", params={"path": "slides/deck.pptx"}, headers=h).status_code == 404


def test_selective_message_share_link_note_and_attachment_isolation(client, anon):
    conv = new_conversation(client, "局部选择分享测试")
    a1 = upload(client, conv["id"], "secret1.txt", b"first-secret", "text/plain")
    a2 = upload(client, conv["id"], "deliverable2.txt", b"second-deliverable", "text/plain")
    a3 = upload(client, conv["id"], "secret3.txt", b"third-secret", "text/plain")
    m1 = send(client, conv["id"], "机密消息一", [a1["id"]])
    m2 = send(client, conv["id"], "公开交付消息二", [a2["id"]])
    m3 = send(client, conv["id"], "机密消息三", [a3["id"]])

    r = client.post(
        f"/api/conversations/{conv['id']}/share-links",
        json={"hours": 24, "include_files": True, "note": "仅分享第二条最终交付", "message_ids": [m2["id"]]},
    )
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["note"] == "仅分享第二条最终交付"
    assert created["selected_count"] == 1
    secret = created["url"].rsplit("/s/", 1)[1]

    # JSON response includes ONLY m2 and the owner note
    j = anon.get(f"/s/{secret}?format=json")
    assert j.status_code == 200
    body = j.json()
    assert body["note"] == "仅分享第二条最终交付"
    assert body["selected_count"] == 1
    assert [m["seq"] for m in body["messages"]] == [m2["seq"]]

    # HTML and Markdown render note and exclude m1/m3
    html = anon.get(f"/s/{secret}", headers={"Accept": "text/html"}).text
    assert "仅分享第二条最终交付" in html and "公开交付消息二" in html
    assert "机密消息一" not in html and "机密消息三" not in html

    md = anon.get(f"/s/{secret}?format=md").text
    assert "仅分享第二条最终交付" in md and "公开交付消息二" in md
    assert "机密消息一" not in md

    # Attachment belonging to m2 downloads cleanly; attachments from m1/m3 return 404
    assert anon.get(f"/s/{secret}/files/{a2['id']}").status_code == 200
    assert anon.get(f"/s/{secret}/files/{a1['id']}").status_code == 404
    assert anon.get(f"/s/{secret}/files/{a3['id']}").status_code == 404


def test_sse_events_requires_auth_and_hub_fanout(anon):
    assert anon.get("/api/events").status_code == 401

    async def check_hub():
        hub = EventHub(None)
        loop = asyncio.get_running_loop()
        q1 = hub.subscribe(1, loop)
        q2 = hub.subscribe(1, loop)
        hub.broadcast('{"_uid":1,"kind":"message","conversation_id":"conv_1","seq":5}')
        assert await asyncio.wait_for(q1.get(), timeout=1.0) == '{"kind":"message","conversation_id":"conv_1","seq":5}'
        assert await asyncio.wait_for(q2.get(), timeout=1.0) == '{"kind":"message","conversation_id":"conv_1","seq":5}'
        hub.unsubscribe(1, q1)
        hub.unsubscribe(1, q2)

    asyncio.run(check_hub())


def test_library_files_kind_role_and_largest_sort(client):
    conv = new_conversation(client, "资料库筛选与排序测试")
    small_txt = upload(client, conv["id"], "small.txt", b"tiny", "text/plain")
    big_ppt = upload(
        client,
        conv["id"],
        "big.pptx",
        _make_pptx(),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    mid_png = upload(client, conv["id"], "mid.png", _PNG_1X1 + b"\x00" * 300, "image/png")
    send(client, conv["id"], "附件合集", [small_txt["id"], big_ppt["id"], mid_png["id"]])

    # PPTX is classified under document (never archive)
    docs = client.get("/api/files", params={"kind": "document", "q": "big.pptx"}).json()
    assert any(item["id"] == big_ppt["id"] and item["kind"] == "document" for item in docs["items"])

    # sort=largest with keyset cursor pagination orders strictly descending by size_bytes
    page1 = client.get("/api/files", params={"sort": "largest", "limit": 2}).json()
    assert len(page1["items"]) == 2
    assert page1["items"][0]["size_bytes"] >= page1["items"][1]["size_bytes"]
    assert page1["next_cursor"] is not None
    page2 = client.get("/api/files", params={"sort": "largest", "limit": 2, "cursor": page1["next_cursor"]}).json()
    assert len(page2["items"]) >= 1
    assert page1["items"][-1]["size_bytes"] >= page2["items"][0]["size_bytes"]
    ids1 = {x["id"] for x in page1["items"]}
    assert not (ids1 & {x["id"] for x in page2["items"]})

    # role=generated returns only generated outputs (none of these manual uploads)
    gen = client.get("/api/files", params={"role": "generated", "q": "big.pptx"}).json()
    assert gen["total"] == 0


def _make_minimal_2page_pdf() -> bytes:
    """Create a valid 2-page PDF in memory with zero external helpers."""
    objs = [
        b"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
        b"2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n",
        b"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] >>\nendobj\n",
        b"4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 120] >>\nendobj\n",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for o in objs:
        offsets.append(len(out))
        out.extend(o)
    xref = len(out)
    out.extend(f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode())
    for off in offsets[1:]:
        out.extend(f"{off:010d} 00000 n \n".encode())
    out.extend(f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode())
    return bytes(out)


def test_zip_pdf_preview_and_storage_breakdown(client, anon):
    conv = new_conversation(client, "ZIP内PDF与空间分布测试")
    other = new_conversation(client, "空间隔离会话")

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("docs/spec.pdf", _make_minimal_2page_pdf())
        zf.writestr("web/page.html", "<h1>Prototype</h1>".encode("utf-8"))
        zf.writestr("arch/diagram.svg", "<svg xmlns='http://www.w3.org/2000/svg' width='40' height='40'></svg>".encode("utf-8"))
    z = upload(client, conv["id"], "deliverable.zip", buf.getvalue(), "application/zip")
    send(client, conv["id"], "交付包含PDF", [z["id"]])

    listing = client.get(f"/api/attachments/{z['id']}/archive").json()
    by_path = {e["display_path"]: e for e in listing["entries"]}
    assert by_path["docs/spec.pdf"]["previewable"] is True
    assert by_path["docs/spec.pdf"]["preview_kind"] == "pdf"

    info = client.get(f"/api/attachments/{z['id']}/archive/pdf", params={"path": "docs/spec.pdf"})
    assert info.status_code == 200, info.text
    assert info.json()["page_count"] == 2

    pg1 = client.get(f"/api/attachments/{z['id']}/archive/pdf/pages/1", params={"path": "docs/spec.pdf"})
    assert pg1.status_code == 200 and pg1.headers["content-type"].startswith("image/webp")
    assert pg1.content[:4] == b"RIFF" and pg1.content[8:12] == b"WEBP"

    # Out-of-range page returns 404
    assert client.get(f"/api/attachments/{z['id']}/archive/pdf/pages/9", params={"path": "docs/spec.pdf"}).status_code == 404

    # Scoped token for `other` cannot access ZIP PDF endpoints
    scoped = client.post("/api/tokens", json={"name": "zip-pdf-other", "conversation_ids": [other["id"]], "expires_in_days": 7}).json()
    h = {"Authorization": f"Bearer {scoped['token']}"}
    assert anon.get(f"/api/attachments/{z['id']}/archive/pdf", params={"path": "docs/spec.pdf"}, headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{z['id']}/archive/pdf/pages/1", params={"path": "docs/spec.pdf"}, headers=h).status_code == 404

    # Ops status storage breakdown includes by_kind & top_conversations
    st = client.get("/api/ops/status").json()["storage"]
    assert st["attachment_bytes"] >= len(buf.getvalue())
    assert st["attachment_count"] >= 1
    assert any(k["kind"] == "archive" and k["bytes"] >= len(buf.getvalue()) for k in st["by_kind"])
    assert any(c["id"] == conv["id"] and c["bytes"] >= len(buf.getvalue()) for c in st["top_conversations"])
