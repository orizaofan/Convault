"""Conversation list previews: the newest message's speaker (the verified token name for an agent, never
the label it reports about itself), its first line, or its file count."""

from __future__ import annotations

from .conftest import make_token
from .test_recorder import tool


def listed(client, cid):
    return next(c for c in client.get("/api/conversations").json()["items"] if c["id"] == cid)


def test_preview_names_the_verified_speaker(client, anon):
    cid = client.post("/api/conversations", json={"title": "预览"}).json()["id"]
    assert listed(client, cid)["last_message"] is None
    client.post(f"/api/conversations/{cid}/messages", json={"text": "\n  第一行\n第二行"})
    lm = listed(client, cid)["last_message"]
    assert lm["speaker"] == "你" and lm["speaker_kind"] == "user" and lm["text"] == "第一行" and lm["file_count"] == 0
    rec = make_token(client, "记录员 A", [cid], permissions=["read", "append_messages"])
    post = dict(conversation_id=cid, text="已整理好", idempotency_key="prev-00001")
    assert "Nothing was done" in tool(anon, rec, "append_message", sender={"label": "冒充的名字"}, **post)["error"]
    r = tool(anon, rec, "append_message", author_label="冒充的名字", **post)
    assert "error" not in r, r
    lm = listed(client, cid)["last_message"]
    assert lm["speaker"] == "记录员 A" and lm["speaker_kind"] == "agent" and lm["token_id"] == rec["id"] and lm["text"] == "已整理好"
    assert "冒充" not in str(lm)
