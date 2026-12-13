"""Recorder tokens: MCP writes (create conversation, append note, upload originals) and their limits."""

from __future__ import annotations

import hashlib
import io
import json
import urllib.request
import zipfile

import httpx2
import pytest
from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.models import Attachment, UploadSession
from app.security import create_api_token
from app.services import recorder as rec_svc

from . import samples
from .conftest import make_token, new_conversation, send
from .test_mcp_workspace import live, mcp_call, structured  # noqa: F401  (fixture)
from .test_security import mcp_post

RECORDER = ["read", "export", "create_conversations", "append_messages", "upload_attachments"]
WRITE_TOOLS = ("create_conversation", "append_message", "begin_attachment_upload", "complete_attachment_upload",
               "cancel_attachment_upload")


def recorder(client, conversation_ids=(), perms=RECORDER, name="recorder"):
    return make_token(client, name, list(conversation_ids), permissions=perms)


def tool(c: TestClient, tok: dict, name: str, **args) -> dict:
    """Call an MCP tool; returns structured content, or {"error": text} for a tool error."""
    r = mcp_post(c, {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": name, "arguments": args}}, tok["token"])
    if r.status_code == 401:  # revoked/expired tokens are refused before any tool runs
        return {"error": "token revoked or expired (HTTP 401)"}
    assert r.status_code == 200, r.text
    res = r.json()["result"]
    if res.get("isError"):
        return {"error": " ".join(x.get("text", "") for x in res["content"])}
    return res["structuredContent"]


def put(c: TestClient, tok: dict, upload_id: str, data, length: int | None = None, **headers):
    h = {"Authorization": f"Bearer {tok['token']}", "Content-Type": "application/octet-stream", **headers}
    if length is not None:
        h["Content-Length"] = str(length)
    return c.put(f"/api/agent-uploads/{upload_id}", content=data, headers=h)


def upload_file(c, tok, conv_id, name, data, key, sha=True):
    b = tool(c, tok, "begin_attachment_upload", conversation_id=conv_id, filename=name, size_bytes=len(data),
             idempotency_key=key, sha256=hashlib.sha256(data).hexdigest() if sha else None)
    assert "error" not in b, b
    r = put(c, tok, b["upload_id"], data)
    assert r.status_code == 200, r.text
    done = tool(c, tok, "complete_attachment_upload", upload_id=b["upload_id"])
    assert done["status"] == "ready" and done["file_stored"], done
    return b["upload_id"], done


# ------------------------------------------------------------------ permissions


def test_existing_and_read_only_tokens_cannot_write(client, anon):
    c = new_conversation(client, "只读")
    for tok in (make_token(client, "legacy"), make_token(client, "scoped", [c["id"]])):
        assert tok.get("permissions", ["read", "export"]) == ["read", "export"]
        for name, args in (("create_conversation", {"title": "x", "idempotency_key": "k-000001"}),
                           ("append_message", {"conversation_id": c["id"], "text": "x", "idempotency_key": "k-000002"}),
                           ("begin_attachment_upload", {"conversation_id": c["id"], "filename": "a", "size_bytes": 1,
                                                        "idempotency_key": "k-000003"}),
                           ("complete_attachment_upload", {"upload_id": "ups_x"}),
                           ("cancel_attachment_upload", {"upload_id": "ups_x"})):
            res = tool(anon, tok, name, **args)
            assert "permission" in res.get("error", ""), (name, res)
        assert put(anon, tok, "ups_x", b"x", 1).status_code == 403
    assert client.get(f"/api/conversations/{c['id']}").json()["message_count"] == 0
    assert len(client.get("/api/conversations").json()["items"]) == 1
    with session_scope() as db, pytest.raises(ValueError):
        create_api_token(db, "bad", all_conversations=True, permissions=RECORDER)


def test_token_permission_validation_and_listing(client):
    c = new_conversation(client, "c")
    bad = [{"permissions": ["read", "delete"]}, {"permissions": []},
           {"permissions": ["upload_attachments", "read"]},  # upload without append
           {"permissions": ["append_messages"], "conversation_ids": []}]  # empty scope without create
    for extra in bad:
        body = {"name": "t", "conversation_ids": [c["id"]], **extra}
        assert client.post("/api/tokens", json=body).status_code == 400, extra
    own = recorder(client)  # no conversations, may create its own
    assert own["conversations"] == [] and own["recorder"] is True and own["all_conversations"] is False
    assert own["permissions"] == RECORDER
    write_only = recorder(client, [c["id"]], perms=["append_messages"], name="write-only")
    row = next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == write_only["id"])
    assert row["permissions"] == ["append_messages"]
    # A write-only token cannot read, even its own conversation.
    with TestClient(client.app) as t:
        assert t.get(f"/api/conversations/{c['id']}", headers={"Authorization": f"Bearer {write_only['token']}"}).status_code == 403
        assert t.get("/api/conversations", headers={"Authorization": f"Bearer {write_only['token']}"}).status_code == 403
    # Read without export: exports refused.
    ro = recorder(client, [c["id"]], perms=["read"], name="read-only")
    with TestClient(client.app) as t:
        h = {"Authorization": f"Bearer {ro['token']}"}
        assert t.get(f"/api/conversations/{c['id']}", headers=h).status_code == 200
        assert t.post(f"/api/conversations/{c['id']}/exports", headers=h, json={}).status_code == 403


# --------------------------------------------------------------- conversations


def test_create_conversation_grants_exactly_that_conversation(client, anon):
    web = new_conversation(client, "网页创建的会话")
    r1, r2 = recorder(client, name="r1"), recorder(client, name="r2")
    made = tool(anon, r1, "create_conversation", title="秘书记录 2026-11", description="背景：会议纪要",
                idempotency_key="conv-key-0001")
    assert made["saved"] and made["web_url"].endswith(f"/#/c/{made['conversation_id']}")
    cid = made["conversation_id"]
    listed = tool(anon, r1, "list_conversations", include_archived=True)
    assert [i["id"] for i in listed["items"]] == [cid]
    assert tool(anon, r1, "get_conversation", conversation_id=cid)["description"] == "背景：会议纪要"
    assert "error" in tool(anon, r1, "get_conversation", conversation_id=web["id"])  # web conversation not granted
    assert tool(anon, r2, "list_conversations")["items"] == []  # another token gets nothing
    assert "error" in tool(anon, r2, "append_message", conversation_id=cid, text="x", idempotency_key="other-0001")
    tokens = {t["id"]: t for t in client.get("/api/tokens").json()["items"]}
    assert [c["id"] for c in tokens[r1["id"]]["conversations"]] == [cid] and tokens[r2["id"]]["conversations"] == []
    # The web user sees it; it records which token created it.
    w = client.get(f"/api/conversations/{cid}").json()
    assert w["title"] == "秘书记录 2026-11" and w["created_via"] == "mcp"


def test_idempotent_retries_and_conflicts(client, anon):
    r = recorder(client)
    a = tool(anon, r, "create_conversation", title="会议", idempotency_key="same-key-01")
    b = tool(anon, r, "create_conversation", title="会议", idempotency_key="same-key-01")
    assert a["conversation_id"] == b["conversation_id"] and b["replayed"] and not a["replayed"]
    clash = tool(anon, r, "create_conversation", title="另一个会议", idempotency_key="same-key-01")
    assert "already used" in clash["error"] and "Nothing was saved" in clash["error"]
    assert "required" in tool(anon, r, "create_conversation", title="x", idempotency_key="short")["error"]
    cid = a["conversation_id"]
    m1 = tool(anon, r, "append_message", conversation_id=cid, text="第一条笔记", idempotency_key="note-key-01")
    m2 = tool(anon, r, "append_message", conversation_id=cid, text="第一条笔记", idempotency_key="note-key-01")
    assert m1["message_id"] == m2["message_id"] and m2["replayed"]
    assert "already used" in tool(anon, r, "append_message", conversation_id=cid, text="改了", idempotency_key="note-key-01")["error"]
    assert client.get(f"/api/conversations/{cid}").json()["message_count"] == 1
    assert len([c for c in client.get("/api/conversations").json()["items"] if c["title"] == "会议"]) == 1

    # A replay re-checks authorization: scope removed -> not found; revoked -> refused.
    other = new_conversation(client, "其他")
    client.put(f"/api/tokens/{r['id']}/conversations", json={"conversation_ids": [other["id"]]})
    assert "not found" in tool(anon, r, "append_message", conversation_id=cid, text="第一条笔记",
                                idempotency_key="note-key-01")["error"]
    client.delete(f"/api/tokens/{r['id']}")
    assert "revoked" in tool(anon, r, "create_conversation", title="会议", idempotency_key="same-key-01")["error"]


def test_concurrent_duplicate_requests_create_one_conversation(client, settings):
    r = recorder(client)
    import threading

    results, barrier = [], threading.Barrier(4)

    def go():
        from app.db import tenant_context

        barrier.wait()
        with tenant_context(1, "u_1"):
            results.append(rec_svc.create_conversation(settings, r["id"], title="并发", description=None,
                                                       idempotency_key="race-key-01"))

    threads = [threading.Thread(target=go) for _ in range(4)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert len({x["conversation_id"] for x in results}) == 1 and len(results) == 4
    assert len(client.get("/api/conversations").json()["items"]) == 1


# --------------------------------------------------------------------- notes


def test_append_note_records_token_as_source(client, anon, settings):
    c = new_conversation(client, "笔记")
    other = new_conversation(client, "未授权")
    r = recorder(client, [c["id"]], name="Grok 秘书")
    res = tool(anon, r, "append_message", conversation_id=c["id"], text="会议纪要：明天 10 点评审。\n第二行",
               author_label="Grok\u0000\u202e伪造", idempotency_key="note-0000001")
    assert res["saved"] and res["seq"] == 1 and res["created_at"]
    msg = client.get(f"/api/conversations/{c['id']}/messages").json()["items"][0]
    assert msg["text"] == "会议纪要：明天 10 点评审。\n第二行"
    src = msg["source"]
    assert src["kind"] == "agent" and src["token_id"] == r["id"]
    assert src["sender"]["label_is_verified"] is False and src["sender"]["token_name"] == "Grok 秘书"
    assert "\u0000" not in src["sender"]["label"] and "\u202e" not in src["sender"]["label"]
    assert "not found" in tool(anon, r, "append_message", conversation_id=other["id"], text="x",
                                idempotency_key="note-0000002")["error"]
    long = tool(anon, r, "append_message", conversation_id=c["id"], text="长" * (settings.recorder_max_note_chars + 1),
                idempotency_key="note-0000003")
    assert "too long" in long["error"]
    assert "message must contain" in tool(anon, r, "append_message", conversation_id=c["id"], text="  ",
                                          idempotency_key="note-0000004")["error"]
    assert client.get(f"/api/conversations/{c['id']}").json()["message_count"] == 1


def test_write_rate_and_creation_limits(client, anon, settings):
    settings.recorder_max_messages_per_minute = 3
    settings.recorder_max_conversations_per_day = 2
    r = recorder(client)
    ids = [tool(anon, r, "create_conversation", title=f"c{i}", idempotency_key=f"conv-lim-{i:02d}") for i in range(3)]
    assert "error" not in ids[1] and "limit 2" in ids[2]["error"]
    cid = ids[0]["conversation_id"]
    out = [tool(anon, r, "append_message", conversation_id=cid, text=f"n{i}", idempotency_key=f"rate-key-{i:02d}") for i in range(4)]
    assert all(o.get("saved") for o in out[:3]) and "rate limit" in out[3]["error"]
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(seconds=61)
    assert tool(anon, r, "append_message", conversation_id=cid, text="n3", idempotency_key="rate-key-03")["saved"]


# ------------------------------------------------------------------- uploads


def test_upload_flow_and_checks(client, anon, worker):
    c = new_conversation(client, "文件")
    r = recorder(client, [c["id"]])
    data = samples.pdf()
    uid, done = upload_file(anon, r, c["id"], "合同 最终版.pdf", data, "upl-key-001")
    assert done["sha256"] == hashlib.sha256(data).hexdigest() and done["sha256_matches_declared"] is True
    # Not visible as a message until attached; a pending upload cannot be attached.
    pending = tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename="later.bin", size_bytes=3,
                   idempotency_key="upl-key-002")
    assert pending["upload"]["method"] == "PUT" and "Bearer" in pending["upload"]["auth"]
    assert pending["upload"]["chunk_url"].endswith(f"/api/upload-sessions/{pending['upload_id']}/chunks/{{offset}}")
    # Agents are told which User-Agent to send (the edge rejects urllib's default) and where a human can upload instead.
    assert pending["upload"]["headers"]["User-Agent"] == "convault-agent/1" and "1010" in pending["upload"]["if_403"]
    # Every value in headers is meant to be sent as-is (no placeholders): including this upload's own
    # short-lived capability, so the sending program needs no MCP token.
    h = pending["upload"]["headers"]
    assert set(h) == {"Content-Type", "User-Agent", "Authorization"} and h["Content-Type"] == "application/octet-stream"
    assert h["Authorization"] == "Bearer " + pending["upload"]["capability"]["value"] and "cvu_" in h["Authorization"]
    assert "X-Chunk-SHA256" not in h and "X-Chunk-SHA256" in pending["upload"]["optional_headers"]
    assert pending["upload"]["web_url"].endswith(f"/#/c/{c['id']}")
    bad = tool(anon, r, "append_message", conversation_id=c["id"], text="附件", attachment_upload_ids=[pending["upload_id"]],
               idempotency_key="att-key-001")
    assert "not ready" in bad["error"] and "not stored" in bad["error"]
    note = tool(anon, r, "append_message", conversation_id=c["id"], text="附上合同", attachment_upload_ids=[uid],
                idempotency_key="att-key-002")
    assert note["attachments"][0]["sha256"] == hashlib.sha256(data).hexdigest()
    att = note["attachments"][0]["attachment_id"]
    body = client.get(f"/api/attachments/{att}/content")
    assert body.content == data and "%E5%90%88%E5%90%8C" in body.headers["content-disposition"]  # 合同 (original name)
    # Attaching the same upload twice is refused.
    assert "attached" in tool(anon, r, "append_message", conversation_id=c["id"], text="再来", attachment_upload_ids=[uid],
                              idempotency_key="att-key-003")["error"]
    # Export through the token: archive contains the original bytes.
    e = client.post(f"/api/conversations/{c['id']}/exports", json={}).json()
    worker.drain()
    st = tool(anon, r, "get_export_status", export_id=e["export_id"])
    z = zipfile.ZipFile(io.BytesIO(anon.get(st["download"]["url"].replace("http://testserver", "")).content))
    entry = json.loads(z.read("manifest.json"))["attachments"][0]
    assert hashlib.sha256(z.read(entry["path"])).hexdigest() == entry["sha256"] == hashlib.sha256(data).hexdigest()
    assert entry["original_name"] == "合同 最终版.pdf" and entry["provenance"]["source_kind"] == "agent"


def test_upload_transfer_is_bound_and_verified(client, anon, settings):
    c = new_conversation(client, "校验")
    r, other = recorder(client, [c["id"]]), recorder(client, [c["id"]], name="other")
    data = b"hello original bytes"

    def begin(key, **kw):
        args = {"conversation_id": c["id"], "filename": "f.txt", "size_bytes": len(data), "idempotency_key": key, **kw}
        return tool(anon, r, "begin_attachment_upload", **args)

    s = begin("bind-key-01")
    assert put(anon, other, s["upload_id"], data).status_code == 404  # bound to the issuing token
    web = client.put(f"/api/agent-uploads/{s['upload_id']}", content=data)  # web session is not a token
    assert web.status_code == 403
    assert put(anon, r, s["upload_id"], data + b"!").status_code == 400  # Content-Length != declared
    assert "NOT stored" in tool(anon, r, "complete_attachment_upload", upload_id=s["upload_id"])["error"]
    assert put(anon, r, s["upload_id"], data).status_code == 200
    assert put(anon, r, s["upload_id"], data).status_code == 400  # only once

    wrong = begin("bind-key-02", sha256=hashlib.sha256(b"something else").hexdigest())
    r2 = put(anon, r, wrong["upload_id"], data)
    assert r2.status_code == 400 and "verification failed" in r2.text
    assert "NOT stored" in tool(anon, r, "complete_attachment_upload", upload_id=wrong["upload_id"])["error"]

    assert "between" in begin("bind-key-03", size_bytes=settings.max_upload_bytes + 1)["error"]
    settings.storage_quota_bytes = 10
    assert "quota" in begin("bind-key-04")["error"].lower()
    with session_scope() as db:
        staged = db.query(Attachment).filter(Attachment.status == "staged").count()
    assert staged == 1  # only the one complete transfer is stored


def test_revocation_during_upload_fails_later_stages(client, anon, worker, settings):
    c = new_conversation(client, "吊销")
    r = recorder(client, [c["id"]])
    data = b"x" * (3 * 1024 * 1024)
    s = tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename="big.bin", size_bytes=len(data),
             idempotency_key="revoke-key-1")

    def body():
        yield data[: 1024 * 1024]
        assert client.delete(f"/api/tokens/{r['id']}").status_code == 200  # revoked mid-transfer
        yield data[1024 * 1024:]

    res = put(anon, r, s["upload_id"], body(), len(data))
    assert res.status_code == 403 and "revoked" in res.text
    assert "revoked" in tool(anon, r, "complete_attachment_upload", upload_id=s["upload_id"])["error"]
    with session_scope() as db:
        assert db.get(UploadSession, s["upload_id"]).status == "cancelled"
        assert db.query(Attachment).count() == 0
    assert list(settings.blobs_dir.rglob("*")) == [] or all(p.is_dir() for p in settings.blobs_dir.rglob("*"))


def test_scope_change_and_expiry_stop_uploads_and_sweep_cleans(client, anon, worker, settings):
    c = new_conversation(client, "范围")
    other = new_conversation(client, "另一个")
    r = recorder(client, [c["id"]])
    data = b"payload"
    s1 = tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename="a.txt", size_bytes=len(data),
              idempotency_key="scope-key-1")
    assert put(anon, r, s1["upload_id"], data).status_code == 200
    client.put(f"/api/tokens/{r['id']}/conversations", json={"conversation_ids": [other["id"]]})
    assert "not found" in tool(anon, r, "complete_attachment_upload", upload_id=s1["upload_id"])["error"]
    client.put(f"/api/tokens/{r['id']}/conversations", json={"conversation_ids": [c["id"]]})

    s2 = tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename="b.txt", size_bytes=len(data),
              idempotency_key="scope-key-2")
    assert put(anon, r, s2["upload_id"], data).status_code == 200
    s3 = tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename="c.txt", size_bytes=len(data),
              idempotency_key="scope-key-3")
    assert put(anon, r, s3["upload_id"], data).status_code == 200
    assert tool(anon, r, "cancel_attachment_upload", upload_id=s3["upload_id"])["status"] == "cancelled"

    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    fake.advance(seconds=settings.upload_session_ttl_seconds + 1)
    assert "expired" in tool(anon, r, "complete_attachment_upload", upload_id=s2["upload_id"])["error"]
    out = rec_svc.sweep_uploads(settings, worker.store)
    assert out["files_removed"] == 3 and out["expired"] >= 1  # s1 and s2 expired, s3 cancelled
    with session_scope() as db:
        assert db.query(Attachment).count() == 0
        assert {s.status for s in db.query(UploadSession)} == {"expired", "cancelled"}


def test_open_upload_limit(client, anon, settings):
    settings.recorder_max_open_uploads = 2
    c = new_conversation(client, "上限")
    r = recorder(client, [c["id"]])
    res = [tool(anon, r, "begin_attachment_upload", conversation_id=c["id"], filename=f"{i}", size_bytes=1,
                idempotency_key=f"open-key-{i:02d}") for i in range(3)]
    assert "upload_id" in res[1] and "still open" in res[2]["error"]


def test_existing_read_and_delete_behaviour_unchanged(client, anon, worker):
    c = new_conversation(client, "混合")
    r = recorder(client, [c["id"]])
    send(client, c["id"], "网页消息")
    uid, _ = upload_file(anon, r, c["id"], "a.bin", b"\x00\x01", "mix-key-001")
    note = tool(anon, r, "append_message", conversation_id=c["id"], text="智能体消息", attachment_upload_ids=[uid],
                idempotency_key="mix-key-002")
    e = client.post(f"/api/conversations/{c['id']}/exports", json={}).json()
    worker.drain()
    att = note["attachments"][0]["attachment_id"]
    assert client.delete(f"/api/attachments/{att}").status_code == 200  # web deletion still works
    assert client.get(f"/api/exports/{e['export_id']}").json()["status"] == "revoked"
    assert "error" in tool(anon, r, "get_attachment", attachment_id=att)


# ---------------------------------------------------------- official MCP SDK


def test_sdk_client_end_to_end(live):
    web = live["web"]
    r = make_token(web, "sdk recorder", [], permissions=RECORDER)
    data = samples.png() + b"\x00trailer"

    async def steps(client):
        tools = {t.name: t for t in (await client.list_tools()).tools}
        made = structured(await client.call_tool("create_conversation", {"title": "SDK 记录", "idempotency_key": "sdk-conv-01"}))
        again = structured(await client.call_tool("create_conversation", {"title": "SDK 记录", "idempotency_key": "sdk-conv-01"}))
        cid = made["conversation_id"]
        b = structured(await client.call_tool("begin_attachment_upload", {
            "conversation_id": cid, "filename": "截图 原件.png", "size_bytes": len(data),
            "sha256": hashlib.sha256(data).hexdigest(), "mime_type": "image/png", "idempotency_key": "sdk-upl-01"}))
        async with httpx2.AsyncClient(timeout=60) as hc:  # chunked, 100 bytes at a time
            h = {"Authorization": f"Bearer {r['token']}", "Content-Type": "application/octet-stream"}
            offset = 0
            while offset < len(data):
                part = data[offset: offset + 100]
                resp = await hc.put(b["upload"]["chunk_url"].format(offset=offset), content=part,
                                    headers={**h, "X-Chunk-SHA256": hashlib.sha256(part).hexdigest()})
                assert resp.status_code == 200, resp.text
                offset = resp.json()["received_bytes"]
            progress = structured(await client.call_tool("get_attachment_upload", {"upload_id": b["upload_id"]}))
            assert progress["received_bytes"] == len(data) and not progress["file_stored"]
        done = structured(await client.call_tool("complete_attachment_upload", {"upload_id": b["upload_id"]}))
        note = structured(await client.call_tool("append_message", {
            "conversation_id": cid, "text": "这是 Grok 记下的笔记，附原始截图。", "author_label": "Grok",
            "attachment_upload_ids": [b["upload_id"]], "idempotency_key": "sdk-note-01"}))
        exp = structured(await client.call_tool("prepare_conversation_export", {"conversation_id": cid, "wait_seconds": 30}))
        return tools, made, again, resp.status_code, done, note, exp

    tools, made, again, put_status, done, note, exp = mcp_call(live["url"], r["token"], steps)
    for name in WRITE_TOOLS:
        a = tools[name].annotations
        assert a.read_only_hint is False and a.destructive_hint is False and a.idempotent_hint is True, name
    assert again["conversation_id"] == made["conversation_id"] and again["replayed"]
    assert put_status == 200 and done["status"] == "ready"
    assert note["saved"] and note["attachments"][0]["sha256"] == hashlib.sha256(data).hexdigest()
    with urllib.request.urlopen(exp["download"]["url"]) as resp:
        z = zipfile.ZipFile(io.BytesIO(resp.read()))
    m = json.loads(z.read("manifest.json"))
    assert m["counts"] == {"messages": 1, "attachments": 1, "attachment_bytes": len(data)}
    assert z.read(m["attachments"][0]["path"]) == data
    msgs = json.loads(z.read("messages.json"))["messages"]
    assert msgs[0]["source"]["kind"] == "agent" and msgs[0]["source"]["sender"]["label"] == "Grok"
    # Visible to the web user as a normal conversation.
    items = web.get(f"/api/conversations/{made['conversation_id']}/messages").json()["items"]
    assert items[0]["text"] == "这是 Grok 记下的笔记，附原始截图。" and items[0]["attachments"][0]["original_name"] == "截图 原件.png"


def test_original_source_url_rejects_non_http_schemes(client, anon):
    c = new_conversation(client, "链接校验")
    r = recorder(client, [c["id"]])
    for bad_url in ("javascript:alert(1)", "data:text/html,<script>alert(1)</script>", "file:///etc/passwd", "/api/tokens"):
        res = tool(anon, r, "append_message", conversation_id=c["id"], text="来源测试",
                   idempotency_key=f"url-bad-{hashlib.sha256(bad_url.encode()).hexdigest()[:10]}",
                   original_source={"url": bad_url})
        assert "http://" in res.get("error", "") or "https://" in res.get("error", ""), (bad_url, res)
    ok = tool(anon, r, "append_message", conversation_id=c["id"], text="合法来源",
              idempotency_key="url-good-0001", original_source={"url": "https://example.com/thread/1"})
    assert ok.get("saved"), ok
