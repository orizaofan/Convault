"""Tests for incremental workspace sync, selective GZip, archived_count, and invitation token cleanup."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path

from app.db import session_scope
from app.models import ApiToken

from .conftest import new_conversation, send, upload

REPO_ROOT = Path(__file__).resolve().parents[2]


def _load_workspace_helper():
    path = REPO_ROOT / "agent" / "convault_workspace.py"
    spec = importlib.util.spec_from_file_location("convault_workspace_test", path)
    assert spec and spec.loader
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def test_incremental_sync_api_delta_edits_deletions_and_isolation(client, anon):
    conv = new_conversation(client, "增量同步测试")
    other = new_conversation(client, "无权限会话")
    a1 = upload(client, conv["id"], "doc1.txt", b"alpha-content-111", "text/plain")
    m1 = send(client, conv["id"], "第一条消息", [a1["id"]])

    # Initial sync
    r1 = client.get(f"/api/conversations/{conv['id']}/sync")
    assert r1.status_code == 200, r1.text
    s1 = r1.json()
    assert s1["changed"] is True
    assert len(s1["new_messages"]) == 1
    assert s1["new_messages"][0]["seq"] == m1["seq"]
    assert s1["active_message_seqs"] == [m1["seq"]]
    assert len(s1["attachments"]) == 1
    assert s1["attachments"][0]["sha256"] == hashlib.sha256(b"alpha-content-111").hexdigest()
    assert s1["attachments"][0]["relpath"].startswith("attachments/000001-01_")

    cur1 = s1["sync_cursor"]

    # Unchanged re-sync hits O(1) fast path
    r2 = client.get(
        f"/api/conversations/{conv['id']}/sync",
        params={"since_seq": cur1["max_seq"], "since_state": cur1["state_hash"]},
    )
    assert r2.status_code == 200
    s2 = r2.json()
    assert s2["changed"] is False
    assert s2["new_messages"] == []
    assert s2["attachments"] == []

    # Add second message + edit first message
    a2 = upload(client, conv["id"], "doc2.txt", b"beta-content-222", "text/plain")
    m2 = send(client, conv["id"], "第二条消息", [a2["id"]])
    ed = client.patch(f"/api/messages/{m1['id']}", json={"text": "第一条消息（已修改）", "base_revision": 0})
    assert ed.status_code == 200, ed.text

    r3 = client.get(
        f"/api/conversations/{conv['id']}/sync",
        params={
            "since_seq": cur1["max_seq"],
            "since_state": cur1["state_hash"],
            "since_updated_at": cur1["updated_at"],
            "include_download_urls": "true",
        },
    )
    assert r3.status_code == 200
    s3 = r3.json()
    assert s3["changed"] is True
    assert [m["seq"] for m in s3["new_messages"]] == [m2["seq"]]
    assert [m["seq"] for m in s3["edited_messages"]] == [m1["seq"]]
    assert s3["edited_messages"][0]["text"] == "第一条消息（已修改）"
    assert len(s3["attachments"]) == 2
    # Download URL attached for newly arrived attachment only
    att_by_id = {a["id"]: a for a in s3["attachments"]}
    assert "download" in att_by_id[a2["id"]]
    assert "download" not in att_by_id[a1["id"]]

    # Delete attachment a1 and verify manifest drops it and state_hash changes
    assert client.delete(f"/api/attachments/{a1['id']}").status_code == 200
    r4 = client.get(
        f"/api/conversations/{conv['id']}/sync",
        params={"since_seq": s3["sync_cursor"]["max_seq"], "since_state": s3["sync_cursor"]["state_hash"]},
    )
    assert r4.status_code == 200
    s4 = r4.json()
    assert s4["changed"] is True
    assert [a["id"] for a in s4["attachments"]] == [a2["id"]]

    # Scoped token isolation: token for `other` gets 404 on `conv`, token for `conv` gets 200
    tok_other = client.post("/api/tokens", json={"name": "other-sync", "conversation_ids": [other["id"]], "expires_in_days": 7}).json()
    tok_conv = client.post("/api/tokens", json={"name": "conv-sync", "conversation_ids": [conv["id"]], "expires_in_days": 7}).json()
    assert anon.get(f"/api/conversations/{conv['id']}/sync", headers={"Authorization": f"Bearer {tok_other['token']}"}).status_code == 404
    assert anon.get(f"/api/conversations/{conv['id']}/sync", headers={"Authorization": f"Bearer {tok_conv['token']}"}).status_code == 200


def test_agent_workspace_helper_incremental_sync_reuses_sha256(client, tmp_path, monkeypatch):
    helper = _load_workspace_helper()
    conv = new_conversation(client, "Helper 增量同步")
    b1 = b"large-video-frame-bytes-" * 200
    b2 = b"second-file-bytes-" * 150
    a1 = upload(client, conv["id"], "clip1.bin", b1, "application/octet-stream")
    m1 = send(client, conv["id"], "首轮素材", [a1["id"]])

    download_calls: list[str] = []

    def fake_download(url: str, dest: Path, headers=None):
        download_calls.append(url)
        path_only = url.replace("http://testserver", "")
        r = client.get(path_only)
        assert r.status_code == 200, r.text
        dest.write_bytes(r.content)
        return len(r.content), hashlib.sha256(r.content).hexdigest()

    monkeypatch.setattr(helper, "download", fake_download)

    class FakeMCPClient:
        url = "http://testserver"

        def call(self, name: str, arguments: dict):
            if name == "sync_conversation":
                params = {k: v for k, v in arguments.items() if k != "conversation_id" and v is not None}
                if "include_download_urls" in params:
                    params["include_download_urls"] = "true" if params["include_download_urls"] else "false"
                r = client.get(f"/api/conversations/{arguments['conversation_id']}/sync", params=params)
                assert r.status_code == 200, r.text
                data = r.json()
                for att in data.get("attachments", []):
                    if "download" in att and att["download"]["url"].startswith("http"):
                        # Normalize testserver origin
                        u = att["download"]["url"]
                        idx = u.find("/dl/")
                        if idx != -1:
                            att["download"]["url"] = f"http://testserver{u[idx:]}"
                return data
            raise AssertionError(f"unexpected tool call: {name}")

    dest_root = tmp_path / "ws"
    # Round 1: initial sync downloads 1 file
    rep1 = helper.sync_workspace(FakeMCPClient(), conv["id"], dest_root)
    assert rep1["changed"] is True
    assert rep1["new_messages"] == 1
    assert rep1["downloaded_files"] == 1
    assert rep1["reused_files"] == 0
    assert (dest_root / conv["id"] / "conversation.md").is_file()
    assert (dest_root / conv["id"] / "manifest.json").is_file()

    # Round 2: unchanged -> 0 downloads
    download_calls.clear()
    rep2 = helper.sync_workspace(FakeMCPClient(), conv["id"], dest_root)
    assert rep2["changed"] is False
    assert rep2["downloaded_files"] == 0
    assert download_calls == []

    # Round 3: upload a duplicate-bytes file (reused locally by SHA-256!) + a new file, edit m1, delete a1
    a_dup = upload(client, conv["id"], "clip1-copy.bin", b1, "application/octet-stream")
    a_new = upload(client, conv["id"], "clip2.bin", b2, "application/octet-stream")
    m2 = send(client, conv["id"], "第二轮素材", [a_dup["id"], a_new["id"]])
    assert client.put(f"/api/messages/{m2['id']}/pin", json={"pinned": True}).is_success
    assert client.patch(f"/api/messages/{m1['id']}", json={"text": "首轮素材（已修订）", "base_revision": 0}).status_code == 200
    assert client.delete(f"/api/attachments/{a1['id']}").status_code == 200

    download_calls.clear()
    rep3 = helper.sync_workspace(FakeMCPClient(), conv["id"], dest_root)
    assert rep3["changed"] is True
    assert rep3["new_messages"] == 1
    assert rep3["edited_messages"] == 1
    assert rep3["downloaded_files"] == 1  # only clip2.bin downloaded!
    assert rep3["reused_files"] == 1  # clip1-copy.bin copied locally by matching SHA-256!
    assert rep3["removed_files"] == 1  # deleted clip1.bin pruned locally!
    assert len(download_calls) == 1
    md_text = (dest_root / conv["id"] / "conversation.md").read_text(encoding="utf-8")
    assert "首轮素材（已修订）" in md_text and "第二轮素材" in md_text

    # Delete one file and unpin an already mirrored message without editing or resending it.
    assert "clip2.bin" in md_text and "[pinned]" in md_text
    assert client.delete(f"/api/attachments/{a_new['id']}").is_success
    assert client.put(f"/api/messages/{m2['id']}/pin", json={"pinned": False}).is_success
    rep4 = helper.sync_workspace(FakeMCPClient(), conv["id"], dest_root)
    assert rep4["new_messages"] == 0 and rep4["removed_files"] == 1
    ws = dest_root / conv["id"]
    md_text = (ws / "conversation.md").read_text(encoding="utf-8")
    assert "clip2.bin" not in md_text and "[pinned]" not in md_text and "clip1-copy.bin" in md_text
    cached = json.loads((ws / ".convault-sync.json").read_text(encoding="utf-8"))["messages_by_seq"][str(m2["seq"])]
    assert [f["id"] for f in cached["attachments"]] == [a_dup["id"]]
    assert cached["deleted_attachment_count"] == 1 and not cached["pinned"] and cached["pinned_at"] is None
    assert client.put(f"/api/messages/{m2['id']}/pin", json={"pinned": True}).is_success
    helper.sync_workspace(FakeMCPClient(), conv["id"], dest_root)
    assert "[pinned]" in (ws / "conversation.md").read_text(encoding="utf-8")


def test_archived_count_and_selective_gzip_and_invitation_revoke_on_delete(client, anon):
    c1 = new_conversation(client, "归档计数一")
    c2 = new_conversation(client, "归档计数二")
    assert client.patch(f"/api/conversations/{c1['id']}", json={"archived": True}).status_code == 200

    # archived_count accurately reported in listing
    lst = client.get("/api/conversations", params={"archived": "exclude", "limit": 50})
    assert lst.status_code == 200
    assert lst.json()["archived_count"] >= 1

    # Selective GZip: large JSON response compressed, Range / attachment /view NOT compressed
    for i in range(12):
        send(client, c2["id"], f"用于触发 GZip 压缩的较长文本消息 #{i} " + ("convault-perf-" * 20))
    gz_resp = client.get(f"/api/conversations/{c2['id']}/messages?limit=50", headers={"Accept-Encoding": "gzip"})
    assert gz_resp.status_code == 200
    assert gz_resp.headers.get("content-encoding") == "gzip"
    assert "accept-encoding" in gz_resp.headers.get("vary", "").lower()

    wav = (
        b"RIFF" + (36 + 2048).to_bytes(4, "little") + b"WAVE"
        + b"fmt " + (16).to_bytes(4, "little") + (1).to_bytes(2, "little") + (1).to_bytes(2, "little")
        + (16000).to_bytes(4, "little") + (32000).to_bytes(4, "little")
        + (2).to_bytes(2, "little") + (16).to_bytes(2, "little")
        + b"data" + (2048).to_bytes(4, "little") + b"\x00" * 2048
    )
    att = upload(client, c2["id"], "voice.wav", wav, "audio/wav")
    send(client, c2["id"], "", [att["id"]])
    view_resp = client.get(
        f"/api/attachments/{att['id']}/view",
        headers={"Accept-Encoding": "gzip", "Range": "bytes=0-127"},
    )
    assert view_resp.status_code == 206
    assert "content-encoding" not in view_resp.headers

    # Auto-revoke invitation-issued participant token when its sole conversation is deleted
    inv = client.post(f"/api/conversations/{c2['id']}/invitations", json={})
    assert inv.status_code == 201, inv.text
    inv_url = inv.json()["url"]
    acc = anon.post(
        "/api/invitations/accept",
        json={"invitation": inv_url, "name": "temp-bot", "idempotency_key": "k-del-revoke-1"},
    )
    assert acc.status_code == 201, acc.text
    part_tok = acc.json()["token"]
    assert anon.get(f"/api/conversations/{c2['id']}", headers={"Authorization": f"Bearer {part_tok}"}).status_code == 200

    # Delete conversation c2 -> participant token must be auto-revoked immediately
    assert client.delete(f"/api/conversations/{c2['id']}").status_code == 200
    assert anon.get("/api/conversations", headers={"Authorization": f"Bearer {part_tok}"}).status_code == 401
    with session_scope() as db:
        tok_row = db.query(ApiToken).filter(ApiToken.invitation_id.is_not(None)).order_by(ApiToken.created_at.desc()).first()
        assert tok_row is not None and tok_row.revoked_at is not None


def test_workspace_redacts_only_quotes_from_deleted_messages(client, tmp_path):
    cid = new_conversation(client, "引用预览同步")["id"]
    removed = send(client, cid, "withdraw this excerpt")
    kept = send(client, cid, "keep this excerpt")
    reply = client.post(f"/api/conversations/{cid}/messages",
                        json={"text": "reply", "reply_to_message_id": removed["id"]})
    assert reply.is_success, reply.text
    reply_seq = str(reply.json()["seq"])
    task = client.post(f"/api/conversations/{cid}/work-items", json={
        "title": "Compare", "instructions": "Compare both records", "material_ids": [removed["id"], kept["id"]],
    })
    assert task.is_success, task.text

    class SyncClient:
        def call(self, tool, args):
            assert tool == "sync_conversation"
            resp = client.get(f"/api/conversations/{cid}/sync", params={k: v for k, v in args.items() if k != "conversation_id"})
            assert resp.is_success, resp.text
            return resp.json()

    helper = _load_workspace_helper()
    path = tmp_path / cid / ".convault-sync.json"
    helper.sync_workspace(SyncClient(), cid, tmp_path)
    rows = json.loads(path.read_text(encoding="utf-8"))["messages_by_seq"]
    task_seq = next(s for s, m in rows.items() if (m.get("work") or {}).get("kind") == "instruction")
    keep_quote = rows[task_seq]["quoted"][1]
    assert keep_quote["excerpt"] == kept["text"]
    assert rows[reply_seq]["reply_to"]["excerpt"] == rows[task_seq]["quoted"][0]["excerpt"] == removed["text"]

    assert client.delete(f"/api/messages/{removed['id']}").is_success
    result = helper.sync_workspace(SyncClient(), cid, tmp_path)
    assert result["edited_messages"] == 0 and result["removed_messages"] == 1
    rows = json.loads(path.read_text(encoding="utf-8"))["messages_by_seq"]
    tombstone = {"message_id": removed["id"], "deleted": True}
    assert rows[reply_seq]["reply_to"] == tombstone
    assert rows[task_seq]["quoted"] == [tombstone, keep_quote]
    assert removed["text"] not in path.read_text(encoding="utf-8")
    assert not helper.sync_workspace(SyncClient(), cid, tmp_path)["changed"]


def test_workspace_pages_old_edits_and_preserves_first_checkpoint(client, tmp_path):
    from sqlalchemy import update
    from app import clock
    from app.models import Conversation, Message

    helper = _load_workspace_helper()
    cid = new_conversation(client, "分页同步")["id"]
    url = f"/api/conversations/{cid}/sync"
    with session_scope() as db:
        db.add_all([Message(conversation_id=cid, seq=i, text="initial", source_kind="web") for i in range(1, 205)])
        c = db.get(Conversation, cid)
        c.last_seq = c.message_count = 204

    class Client:
        interleave = False
        edit_sizes = []

        def call(self, tool, args):
            assert tool == "sync_conversation"
            resp = client.get(url, params={k: v for k, v in args.items() if k != "conversation_id"})
            assert resp.is_success, resp.text
            page = resp.json()
            self.edit_sizes.append(len(page["edited_messages"]))
            if self.interleave and page["has_more"]:
                self.interleave = False
                with session_scope() as db:
                    db.execute(update(Message).where(Message.conversation_id == cid, Message.seq == 1)
                               .values(text="later edit", text_revision=2, edited_at=clock.now()))
            return page

    api = Client()
    first = helper.sync_workspace(api, cid, tmp_path)
    assert first["new_messages"] == 204
    with session_scope() as db:
        db.execute(update(Message).where(Message.conversation_id == cid)
                   .values(text="revised", text_revision=1, edited_at=clock.now()))
    send(client, cid, "new message")
    legacy = client.get(url, params={"since_seq": 204, "since_updated_at": first["sync_cursor"]["updated_at"]}).json()
    assert len(legacy["edited_messages"]) == 204
    api.edit_sizes.clear()
    api.interleave = True
    result = helper.sync_workspace(api, cid, tmp_path)
    assert (result["edited_messages"], result["new_messages"]) == (204, 1)
    assert api.edit_sizes == [200, 4]
    helper.sync_workspace(api, cid, tmp_path)
    state = json.loads((tmp_path / cid / ".convault-sync.json").read_text(encoding="utf-8"))["messages_by_seq"]
    assert state["1"]["text"] == "later edit" and state["204"]["text"] == "revised"
    assert state["205"]["text"] == "new message"
    assert not helper.sync_workspace(api, cid, tmp_path)["changed"]
