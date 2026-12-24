"""Bounded reads through the actual MCP tool and isolated decoder."""
import base64
import io
import zipfile

from PIL import Image

from .conftest import make_token, new_conversation, send, upload
from .content_samples import docx, needs_font, scanned_pdf, text_pdf
from .test_recorder import tool
from .test_security import mcp_post
from .test_work import EXECUTOR


def book():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w") as z:
        z.writestr("[Content_Types].xml", "<Types/>")
        z.writestr("xl/workbook.xml", '<workbook xmlns:r="urn:rel"><sheets>'
                   '<sheet name="Guide" r:id="start"/><sheet name="报价" r:id="prices"/></sheets></workbook>')
        z.writestr("xl/_rels/workbook.xml.rels", '<Relationships>'
                   '<Relationship Id="start" Type="a/worksheet" Target="worksheets/sheet2.xml"/>'
                   '<Relationship Id="prices" Type="a/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>')
        z.writestr("xl/worksheets/sheet2.xml", '<worksheet><row><c r="A1"><v>987</v></c></row></worksheet>')
        z.writestr("xl/worksheets/sheet1.xml", '<worksheet><row><c r="A2"><v>888</v></c>'
                   '<c r="C2"><f>A2*2</f><v>1776</v></c><c r="D2"><f>A2*3</f></c></row></worksheet>')
    return data.getvalue()


def claim(client, anon, files):
    cid = new_conversation(client, "核算")["id"]
    tok = make_token(client, "reader", [cid], permissions=EXECUTOR)
    ids = [upload(client, cid, name, body, mime)["id"] for name, body, mime in files]
    send(client, cid, "结算原件", ids)
    wid = client.post(f"/api/conversations/{cid}/work-items", json={
        "title": "审核", "instructions": "按上面原件核算", "executor_token_id": tok["id"]}).json()["work_item"]["work_item_id"]
    receipt = tool(anon, tok, "claim_work_item", work_item_id=wid, fenced=True, idempotency_key="attach-read-1")
    lease = {k: receipt[k] for k in ("run_id", "lease_token")}

    def read(index, **args):
        return tool(anon, tok, "read_work_attachment", **(lease | {"attachment_id": ids[index]} | args))

    return cid, tok, ids, lease, read


def test_read_office_and_recheck_source(client, anon, monkeypatch):
    from app.services import content_index as index

    paragraph = "上文" * 3020
    cid, tok, ids, lease, read = claim(client, anon, [
        ("报价.docx", docx([paragraph], [["批次", "数量"], ["KS667", "125"]]),
         "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        ("报价.xlsx", book(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")])
    first = read(0)
    assert first.get("available"), first
    second = read(0, text_offset=first["next_text_offset"])
    assert first["text"] + second["text"] == paragraph + "\n批次\t数量\nKS667\t125"
    assert second["next_text_offset"] is None and "cvl_" not in str(first)
    assert "error" in read(0, lease_token="foreign")
    assert "error" in read(0, lease_token="")
    table = read(1)
    assert table["sheets"] == ["Guide", "报价"] and "987" in table["text"]
    selection = read(1, sheet="报价", cell_range="C2:D2")
    assert "C2 =A2*2 [cached: 1776]" in selection["text"]
    assert "unavailable" in selection["text"] and "888" not in selection["text"]
    assert read(1, sheet="Missing")["issue"] == "unknown_sheet"
    assert read(1, cell_range="C3:A1")["issue"] == "invalid_range"
    late = upload(client, cid, "late.txt", b"future", "text/plain")
    send(client, cid, "发单后", [late["id"]])
    assert "error" in read(0, attachment_id=late["id"])

    def revoke(*args, **kwargs):
        assert tool(anon, tok, "release_work_item", **lease, idempotency_key="release-reader")["released"]
        return index.Outcome(reading={"text": "never disclose"})

    monkeypatch.setattr(index, "run_extraction", revoke)
    refused = read(0)
    assert "error" in refused and "never disclose" not in str(refused)


@needs_font
def test_read_page_scan_and_picture(client, anon):
    from .content_samples import image_bytes
    _, tok, ids, lease, read = claim(client, anon, [
        ("s.pdf", text_pdf([["first page"], ["second page"]]), "application/pdf"),
        ("scan.pdf", scanned_pdf([["Invoice 5432"], ["Invoice 4567"]]), "application/pdf"),
        ("quote.png", image_bytes(["Invoice 6789"]), "image/png")])
    first = read(0)
    assert first["next_page"] == 2 and "first" in first["text"] and "second" not in first["text"]
    assert "second" in read(0, page=2)["text"]
    assert read(0, page=3)["issue"] == "page_out_of_range"
    assert "5432" in read(1)["text"]
    assert "6789" in read(2)["text"]
    assert read(1, page=3, view="image")["issue"] == "page_out_of_range"
    assert read(1, page=2, text_offset=1, view="image")["issue"] == "invalid_selection"
    assert read(1, section="unrelated")["issue"] == "invalid_selection"
    for index, page in [(2, 1), (1, 1), (1, 2), (0, 2)]:
        check_image(anon, tok, lease, ids[index], page, index != 2)


def check_image(anon, tok, lease, attachment_id, page, pdf):
    result = mcp_post(anon, {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {
        "name": "read_work_attachment", "arguments": dict(**lease, attachment_id=attachment_id, page=page, view="image")}},
        tok["token"]).json()["result"]
    if pdf:
        data = result["structuredContent"]
        assert data["page"] == page and data["pages_total"] == 2
        assert data["next_page"] == (2 if page == 1 else None) and data["method"] == "image"
        assert max(data["width"], data["height"]) <= 1800
    meta, picture = result["content"]
    assert picture["type"] == "image" and picture["mimeType"] == "image/png"
    assert "data" not in result["structuredContent"] and "base64" not in meta["text"]
    Image.open(io.BytesIO(base64.b64decode(picture["data"]))).verify()


def test_attachment_boundaries_and_deletion_during_read(client, anon, monkeypatch):
    from app.services import content_index as index

    cid, other = [new_conversation(client, name)["id"] for name in ("报价", "另一会话")]
    token = make_token(client, "reader", [cid, other], permissions=EXECUTOR)

    def stage(conv, value):
        return upload(client, conv, "报价.txt", value, "text/plain")["id"]

    def task(file_id, **opts):
        response = client.post(f"/api/conversations/{cid}/work-items", json={
            "title": "复核", "instructions": "复核报价", "executor_token_id": token["id"],
            "attachment_ids": [file_id], **opts})
        return response.json()["work_item"]["work_item_id"]

    foreign = stage(other, b"elsewhere")
    send(client, other, "同名文件", [foreign])
    hidden, shared, own = (stage(cid, v) for v in (b"hidden", b"shared", b"own"))
    task(hidden)
    task(shared)
    wid = task(own, material_ids=[shared])
    receipt = tool(anon, token, "claim_work_item", work_item_id=wid, fenced=True, idempotency_key="file-scope")

    def read(file_id):
        return tool(anon, token, "read_work_attachment", run_id=receipt["run_id"],
                    lease_token=receipt["lease_token"], attachment_id=file_id)

    assert "error" in read(foreign)
    assert "error" in read(hidden)
    assert read(shared)["text"] == "shared"
    assert read(own)["text"] == "own"
    later = stage(cid, b"follow up")
    msg = send(client, cid, "后补报价", [later])
    assert client.post(f"/api/work-items/{wid}/inputs", json={"kind": "follow_up", "text": "查后补报价"}).status_code == 201
    assert "error" in read(later)
    assert tool(anon, token, "report_work_progress", run_id=receipt["run_id"],
                lease_token=receipt["lease_token"])["new_inputs"]
    assert read(later)["text"] == "follow up"

    def remove(*args, **kwargs):
        assert client.delete(f"/api/messages/{msg['id']}").status_code == 200
        return index.Outcome(reading={"text": "deleted data"})

    monkeypatch.setattr(index, "run_extraction", remove)
    refused = read(later)
    assert "error" in refused and "deleted data" not in str(refused)


def test_reader_socket_never_falls_back_to_the_app(client, anon, settings, monkeypatch, tmp_path):
    from app.services import attachment_reader
    from app.storage.blobs import build_blob_store

    _, _, _, _, read = claim(client, anon, [("source.txt", b"only on indexer", "text/plain")])
    settings.task_reader_socket = tmp_path / "reader.sock"
    store = build_blob_store(settings, read_only=True)
    decode = attachment_reader._decode
    calls = []

    def tracked(config, blobs, *args, **kwargs):
        calls.append(blobs is store)
        return decode(config, blobs, *args, **kwargs)

    monkeypatch.setattr(attachment_reader, "_decode", tracked)
    assert read(0)["issue"] == "reader_unavailable"
    with attachment_reader.serve(settings, store):
        assert read(0)["text"] == "only on indexer"
    assert read(0)["issue"] == "reader_unavailable"
    assert calls == [True]


def test_word_heading_selection_and_nested_sections(client, anon):
    def heading(title, depth=1):
        return f'<w:p><w:pPr><w:pStyle w:val="Heading{depth}"/></w:pPr><w:r><w:t>{title}</w:t></w:r></w:p>'

    src = docx(["Z" * 6500], [["Express", "57", "36"]])
    buf = io.BytesIO()
    with zipfile.ZipFile(io.BytesIO(src)) as old, zipfile.ZipFile(buf, "w") as new:
        for name in old.namelist():
            body = old.read(name)
            if name == "word/document.xml":
                body = body.decode().replace("<w:tbl>", heading("Silver Bay") + heading("Prices", 2) + "<w:tbl>")
                body = body.replace("</w:body>", heading("Silver Lake") + heading("Prices", 2) + "</w:body>").encode()
            new.writestr(name, body)
    _, _, _, _, read = claim(client, anon, [("rates.docx", buf.getvalue(),
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document")])
    part = read(0, section="silver  bay")
    assert part["section"] == "Silver Bay" and part["next_text_offset"] is None
    assert part["text"] == "Silver Bay\nPrices\nExpress\t57\t36"
    assert read(0, section="Bay", text_offset=11)["text"] == "Prices\nExpress\t57\t36"
    for query in ("Silver", "Prices"):
        assert read(0, section=query)["issue"] == "ambiguous_section"
    assert read(0, section="unknown")["issue"] == "unknown_section"
    assert read(0, section="  ")["issue"] == "invalid_selection"
