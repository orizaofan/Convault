"""Files without a task or a shell: reading shared originals, saving written text, finding settled conclusions."""
from .conftest import make_token, new_conversation, send, upload
from .content_samples import docx
from .test_agent_collaboration import setup, task
from .test_collaboration_flow import deliver, setup as collaboration
from .test_recorder import tool
from .test_work_attachments import book
from .test_work_continue import claim, submit

PERMS = ["read", "append_messages", "upload_attachments", "execute_work"]

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"


def test_read_without_a_task(client, anon):
    cid = new_conversation(client, "展会资料")["id"]
    ids = [upload(client, cid, *f)["id"] for f in (
        ("方案.docx", docx(["主标语：让材料说话"], [["项目", "预算"], ["展台", "8 万"]]), DOCX),
        ("报价.xlsx", book(), XLSX),
        ("名单.csv", "姓名,电话\n小林,123\n".encode(), "text/csv"),
        ("包.bin", b"\x00\x01\x02", "application/octet-stream"))]
    staged = upload(client, cid, "未发送.txt", "草稿".encode(), "text/plain")["id"]
    send(client, cid, "资料", ids)
    reader = make_token(client, "只读", [cid])
    outside = make_token(client, "外人", [new_conversation(client, "别处")["id"]])

    def read(index, tok=reader, **kw):
        return tool(anon, tok, "read_attachment", attachment_id=ids[index], **kw)

    first = read(0)
    assert first["available"] and first["text"] == "主标语：让材料说话\n项目\t预算\n展台\t8 万"
    assert first["conversation_id"] == cid and first["source_seq"] == 1 and "run_id" not in first
    assert "1776" in read(1, sheet="报价", cell_range="A1:D2")["text"]
    assert read(2)["text"].startswith("姓名,电话")
    assert read(3)["issue"] == "unsupported_type" and not read(3)["available"]
    assert read(0, page=2)["issue"] == "invalid_selection"
    assert "not found" in read(0, tok=outside)["error"]
    assert "not found" in tool(anon, reader, "read_attachment", attachment_id=staged)["error"]


def test_written_text_becomes_a_file(client, anon):
    cid = new_conversation(client, "成稿")["id"]
    writer = make_token(client, "写手", [cid], permissions=PERMS)
    body = "# 展会开场\n\n欢迎来到现场。\n"

    def save(key="text-file-1", tok=writer, **kw):
        return tool(anon, tok, "store_text_file", **{"conversation_id": cid, "filename": "开场稿.md", "text": body,
                                                      "idempotency_key": key} | kw)

    saved = save()
    assert saved["file_stored"] and not saved["attached"] and saved["size_bytes"] == len(body.encode())
    again = save()
    assert again["replayed"] and again["upload_id"] == saved["upload_id"]
    assert "already used" in save(text="换了内容")["error"]
    note = tool(anon, writer, "append_message", conversation_id=cid, text="开场稿", idempotency_key="text-note-1",
                attachment_upload_ids=[saved["upload_id"]])
    file = tool(anon, writer, "get_messages", conversation_id=cid)["items"][-1]["attachments"][0]
    assert note["saved"] and file["original_name"] == "开场稿.md"
    assert client.get(f"/api/attachments/{file['id']}/content").content == body.encode()
    for n, bad in enumerate(({"filename": "报告.docx"}, {"filename": "md"}, {"text": "  "}, {"text": "a\x00b"},
                             {"text": "字" * 200_000}, {"conversation_id": "conv_missing"})):
        assert "error" in save(f"text-bad-{n}", **bad)
    assert "permission" in save("text-reader", tok=make_token(client, "只读", [cid]))["error"]


def test_interrupted_text_file_continues(client, anon, monkeypatch):
    from app.services import uploads

    cid = new_conversation(client, "断线")["id"]
    writer = make_token(client, "写手", [cid], permissions=PERMS)
    args = dict(conversation_id=cid, filename="稿.txt", text="断线后继续", idempotency_key="text-resume")
    real = uploads.finalize
    monkeypatch.setattr(uploads, "finalize", lambda *a, **k: (_ for _ in ()).throw(uploads.Invalid("lost")))
    assert "lost" in tool(anon, writer, "store_text_file", **args)["error"]
    monkeypatch.setattr(uploads, "finalize", real)
    assert tool(anon, writer, "store_text_file", **args)["file_stored"]


def test_task_result_from_text_in_a_shared_space(client, anon):
    token, _, _, cid, headers, grant = setup(client)
    wid = task(client, cid, grant["token_id"], headers)
    receipt = tool(anon, token, "claim_work_item", work_item_id=wid, fenced=True, idempotency_key="text-claim-1")
    saved = tool(anon, token, "store_text_file", conversation_id=cid, filename="开场.md", text="欢迎",
                 idempotency_key="text-space-1")
    done = tool(anon, token, "submit_work_result", run_id=receipt["run_id"], lease_token=receipt["lease_token"],
                summary="写好了", upload_ids=[saved["upload_id"]], idempotency_key="text-result-1")
    assert "error" not in done, done
    file = tool(anon, token, "get_messages", conversation_id=cid)["items"][-1]["attachments"][0]
    assert tool(anon, token, "read_attachment", attachment_id=file["id"])["text"] == "欢迎"


def test_search_shows_what_was_decided(client, anon):
    cid, ts, _, body = collaboration(client)
    body.update(title="灰度发布安排")
    ov = client.post(f"/api/conversations/{cid}/collaborations", json=body).json()
    wid = ov["work_item"]["work_item_id"]
    for i, branch in enumerate(ov["collaboration"]["branches"]):
        deliver(anon, ts[i], branch["work_item_id"], f"part{i}")
    mid = submit(anon, ts[2], claim(anon, ts[2], wid)["run_id"], "同意周五上线")["result_message_id"]

    def search(**kw):
        return tool(anon, ts[0], "search_content", query="上线", conversation_id=cid, **kw)["items"]

    assert next(h for h in search() if h.get("message_id") == mid)["conclusion"]["state"] == "draft"
    assert not search(adopted_only=True)
    view = client.get(f"/api/work-items/{wid}/collaboration").json()
    client.post(f"/api/work-items/{wid}/confirmation",
                json={"result_message_id": mid, "evidence_token": view["evidence"]}).raise_for_status()
    hit, = search(adopted_only=True)
    assert hit["message_id"] == mid and hit["conclusion"]["state"] in ("adopted", "recorded")
    assert hit["conclusion"]["by"] and hit["conclusion"]["title"] == "灰度发布安排"
    outside = make_token(client, "外人", [new_conversation(client, "别处")["id"]])
    assert not tool(anon, outside, "search_content", query="上线", adopted_only=True)["items"]
