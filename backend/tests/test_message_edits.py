"""Editing a message's text and deleting whole messages (web admin only; Recorder tokens stay append-only)."""

from __future__ import annotations

import io
import json
import zipfile
from urllib.parse import urlparse

from app.db import session_scope
from app.models import Attachment, Conversation, Message

from . import samples
from .conftest import new_conversation, send, upload
from .test_recorder import RECORDER, recorder, tool, upload_file


def recorder_note(client, anon):
    """A Recorder note with an attachment in a conversation the Recorder created (written over MCP)."""
    r = recorder(client, perms=RECORDER)
    c = tool(anon, r, "create_conversation", title="记录员会话", idempotency_key="edit-conv-01")
    data = samples.pdf()
    uid, _ = upload_file(anon, r, c["conversation_id"], "会议纪要.pdf", data, "edit-upl-01")
    note = tool(anon, r, "append_message", conversation_id=c["conversation_id"], text="原始记录：报价 120 万",
                attachment_upload_ids=[uid], author_label="Grok", idempotency_key="edit-note-01")
    assert "error" not in note, note
    return r, c["conversation_id"], note


def message(client, cid, mid):
    return next(m for m in client.get(f"/api/conversations/{cid}/messages?limit=200").json()["items"] if m["id"] == mid)


def archive(client, export_id) -> tuple[dict, str]:
    z = zipfile.ZipFile(io.BytesIO(client.get(f"/api/exports/{export_id}/archive").content))
    return json.loads(z.read("messages.json")), z.read("conversation.txt").decode()


def test_edit_changes_only_the_text(client, anon):
    r, cid, note = recorder_note(client, anon)
    before = message(client, cid, note["message_id"])
    assert client.put(f"/api/messages/{note['message_id']}/pin", json={"pinned": True}).status_code == 200
    count = client.get(f"/api/conversations/{cid}").json()["message_count"]

    e = client.patch(f"/api/messages/{note['message_id']}", json={"text": "更正：报价 102 万", "base_revision": 0})
    assert e.status_code == 200, e.text
    m = e.json()
    assert m["text"] == "更正：报价 102 万" and m["edited_at"] and m["text_revision"] == 1
    for k in ("id", "seq", "created_at", "source", "attachments", "conversation_id"):
        assert m[k] == before[k], k
    assert m["source"]["kind"] == "agent" and m["pinned"]
    assert client.get(f"/api/conversations/{cid}").json()["message_count"] == count

    # every reader sees the correction: stream, pins, search (web and MCP), MCP get_messages
    assert message(client, cid, m["id"])["text"] == "更正：报价 102 万"
    assert client.get(f"/api/conversations/{cid}/pins").json()["items"][0]["text"] == "更正：报价 102 万"
    hits = lambda q: [h for h in client.get("/api/search", params={"q": q}).json()["items"] if h["type"] == "message"]  # noqa: E731
    assert len(hits("102 万")) == 1 and hits("120 万") == []
    got = tool(anon, r, "get_messages", conversation_id=cid)
    assert got["items"][0]["text"] == "更正：报价 102 万" and got["items"][0]["edited_at"]
    assert tool(anon, r, "search_content", query="120 万")["items"] == []

    # unchanged text is not an edit
    same = client.patch(f"/api/messages/{m['id']}", json={"text": "更正：报价 102 万", "base_revision": 1}).json()
    assert same["text_revision"] == 1


def test_concurrent_edit_is_a_conflict(client):
    conv = new_conversation(client, "并发编辑")
    m = send(client, conv["id"], "第一版")
    assert client.patch(f"/api/messages/{m['id']}", json={"text": "另一处的修改", "base_revision": 0}).status_code == 200
    late = client.patch(f"/api/messages/{m['id']}", json={"text": "我的修改", "base_revision": 0})
    assert late.status_code == 409
    body = late.json()
    assert body["code"] == "edit_conflict" and body["current"]["text"] == "另一处的修改"
    assert body["current"]["text_revision"] == 1
    assert message(client, conv["id"], m["id"])["text"] == "另一处的修改"  # nothing overwritten
    ok = client.patch(f"/api/messages/{m['id']}", json={"text": "我的修改", "base_revision": 1})
    assert ok.status_code == 200 and ok.json()["text_revision"] == 2


def test_clear_text_keeps_files_but_not_an_empty_message(client):
    conv = new_conversation(client, "清空文字")
    a = upload(client, conv["id"], "a.pdf", samples.pdf())
    with_file = send(client, conv["id"], "附言", [a["id"]])
    only_text = send(client, conv["id"], "只有文字")
    r = client.patch(f"/api/messages/{with_file['id']}", json={"text": "  \n", "base_revision": 0})
    assert r.status_code == 200 and r.json()["text"] == "" and len(r.json()["attachments"]) == 1
    r = client.patch(f"/api/messages/{only_text['id']}", json={"text": "", "base_revision": 0})
    assert r.status_code == 400 and "删除整条消息" in r.json()["detail"]
    assert message(client, conv["id"], only_text["id"])["text"] == "只有文字"


def test_snapshots_keep_their_captured_text(client, anon, worker):
    r, cid, note = recorder_note(client, anon)
    ready = client.post(f"/api/conversations/{cid}/exports").json()
    worker.drain()
    pending = client.post(f"/api/conversations/{cid}/exports", json={"reuse_existing": False}).json()
    assert pending["status"] == "pending"  # built after the edit, from the copy it captured

    assert client.patch(f"/api/messages/{note['message_id']}", json={"text": "更正：报价 102 万", "base_revision": 0}).status_code == 200
    worker.drain()
    for e in (ready, pending):
        msgs, txt = archive(client, e["export_id"])
        assert msgs["messages"][0]["text"] == "原始记录：报价 120 万" and msgs["messages"][0]["edited_at"] is None
        assert "管理员已编辑" not in txt

    # a new export is not the old one reused, and carries the correction marked as edited
    new = client.post(f"/api/conversations/{cid}/exports").json()
    assert new["export_id"] not in (ready["export_id"], pending["export_id"])
    worker.drain()
    msgs, txt = archive(client, new["export_id"])
    m = msgs["messages"][0]
    assert m["text"] == "更正：报价 102 万" and m["edited_at"] and m["source"]["kind"] == "agent"
    assert len(m["attachments"]) == 1 and "管理员已编辑" in txt and "120 万" not in txt
    assert client.get(f"/api/exports/{ready['export_id']}").json()["status"] == "ready"  # an edit revokes nothing


def test_delete_message_everywhere(client, anon, worker, settings):
    r, cid, note = recorder_note(client, anon)
    mid = note["message_id"]
    keep = send(client, cid, "保留的消息")
    att_id = note["attachments"][0]["attachment_id"]
    client.put(f"/api/messages/{mid}/pin", json={"pinned": True})
    link = client.post(f"/api/attachments/{att_id}/download-url").json()["url"]
    e = client.post(f"/api/conversations/{cid}/exports").json()
    worker.drain()
    exp_link = client.get(f"/api/exports/{e['export_id']}").json()["download"]["url"]
    before = client.get(f"/api/conversations/{cid}").json()
    assert anon.get(urlparse(link).path).status_code == 200 and anon.get(urlparse(exp_link).path).status_code == 200

    d = client.delete(f"/api/messages/{mid}")
    assert d.status_code == 200, d.text
    body = d.json()
    assert body["deleted"] == {"messages": 1, "attachments": 1} and body["cleanup"]["exports_revoked"] == 1
    after = client.get(f"/api/conversations/{cid}").json()
    assert after["message_count"] == before["message_count"] - 1
    assert after["attachment_count"] == before["attachment_count"] - 1 and after["attachment_bytes"] == 0
    assert client.delete(f"/api/messages/{mid}").status_code == 404  # exactly once
    assert client.get(f"/api/conversations/{cid}").json()["message_count"] == after["message_count"]

    ids = [m["id"] for m in client.get(f"/api/conversations/{cid}/messages").json()["items"]]
    assert ids == [keep["id"]]
    assert client.get(f"/api/conversations/{cid}/pins").json()["items"] == []
    assert client.get(f"/api/conversations/{cid}/files").json()["items"] == []
    assert client.get(f"/api/attachments/{att_id}").status_code == 404
    assert [h for h in client.get("/api/search", params={"q": "报价"}).json()["items"]] == []
    assert [m["id"] for m in tool(anon, r, "get_messages", conversation_id=cid)["items"]] == [keep["id"]]
    assert anon.get(urlparse(link).path).status_code == 401
    assert anon.get(urlparse(exp_link).path).status_code == 401
    assert client.get(f"/api/exports/{e['export_id']}").json()["status"] == "revoked"

    # the Recorder's retry with the same key does not bring the note back
    again = tool(anon, r, "append_message", conversation_id=cid, text="原始记录：报价 120 万",
                 author_label="Grok", idempotency_key="edit-note-01")
    assert "error" in again
    assert client.get(f"/api/conversations/{cid}").json()["message_count"] == after["message_count"]

    worker.drain()  # the attachment file and the revoked archive are purged
    with session_scope() as db:
        assert db.get(Attachment, att_id) is None and db.get(Message, mid) is None
        c = db.get(Conversation, cid)
        assert c.message_count == db.query(Message).filter(Message.conversation_id == cid).count()
    new = client.post(f"/api/conversations/{cid}/exports").json()
    worker.drain()
    msgs, _ = archive(client, new["export_id"])
    assert [m["id"] for m in msgs["messages"]] == [keep["id"]]


def test_tokens_cannot_edit_or_delete(client, anon):
    r, cid, note = recorder_note(client, anon)
    h = {"Authorization": f"Bearer {r['token']}"}
    assert anon.patch(f"/api/messages/{note['message_id']}", json={"text": "x", "base_revision": 0}, headers=h).status_code == 403
    assert anon.delete(f"/api/messages/{note['message_id']}", headers=h).status_code == 403
    assert anon.delete(f"/api/messages/{note['message_id']}").status_code == 401
    assert message(client, cid, note["message_id"])["text"] == "原始记录：报价 120 万"
