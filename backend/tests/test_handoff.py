"""授权给智能体: granting / removing one conversation for an existing token (web admin only)."""

from __future__ import annotations

import threading
from concurrent.futures import ThreadPoolExecutor

from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.models import ApiToken

from . import samples
from .conftest import login, make_token, new_conversation, send, upload
from .test_recorder import RECORDER, tool
from .test_scopes import bearer, rel


def snapshot(t: dict) -> dict:
    with session_scope() as db:
        tok = db.get(ApiToken, t["id"])
        return {"name": tok.name, "scopes": list(tok.scopes), "expires_at": tok.expires_at, "revoked_at": tok.revoked_at,
                "all": tok.all_conversations, "hash": tok.token_hash}


def overview(client, cid) -> dict:
    r = client.get(f"/api/conversations/{cid}/agent-access")
    assert r.status_code == 200, r.text
    return {t["id"]: t for t in r.json()["tokens"]}


def scope(client, tok) -> set[str]:
    t = next(x for x in client.get("/api/tokens").json()["items"] if x["id"] == tok["id"])
    return {c["id"] for c in t["conversations"]}


def test_grant_adds_only_this_conversation_and_keeps_everything_else(client, anon):
    keep, target = new_conversation(client, "已有的会话"), new_conversation(client, "交接的会话")
    tok = make_token(client, "Codex 阅读", [keep["id"]], expires_in_days=7)
    before = snapshot(tok)
    ov = overview(client, target["id"])[tok["id"]]
    assert ov["grantable"] and not ov["has_access"] and ov["permissions"] == ["read", "export"] and ov["expires_at"]
    r = client.put(f"/api/tokens/{tok['id']}/conversations/{target['id']}")
    assert r.status_code == 200 and r.json()["granted"] and r.json()["token"]["has_access"]
    again = client.put(f"/api/tokens/{tok['id']}/conversations/{target['id']}").json()
    assert again["already_had_access"] and not again["granted"]
    assert scope(client, tok) == {keep["id"], target["id"]}
    assert snapshot(tok) == before  # permissions, expiry, name, credential: unchanged
    ov = overview(client, target["id"])[tok["id"]]
    assert ov["has_access"] and ov["removable"] and not ov["grantable"] and ov["conversation_count"] == 2
    assert anon.get(f"/api/conversations/{target['id']}", headers=bearer(tok)).status_code == 200
    # Remove this conversation only: the token stays valid for the other one.
    r = client.delete(f"/api/tokens/{tok['id']}/conversations/{target['id']}")
    assert r.status_code == 200 and r.json()["removed"]
    assert client.delete(f"/api/tokens/{tok['id']}/conversations/{target['id']}").json()["removed"] is False
    assert scope(client, tok) == {keep["id"]} and snapshot(tok) == before
    assert anon.get(f"/api/conversations/{target['id']}", headers=bearer(tok)).status_code == 404
    assert anon.get(f"/api/conversations/{keep['id']}", headers=bearer(tok)).status_code == 200


def test_incompatible_tokens_are_explained_not_converted(client):
    c = new_conversation(client, "目标")
    other = new_conversation(client, "其他")["id"]
    rec = make_token(client, "记录员", [], permissions=RECORDER)
    read_only = make_token(client, "只读无导出", [other], permissions=["read"])
    legacy = make_token(client, "旧版")
    expired = make_token(client, "将过期", [other], expires_in_days=1)
    revoked = make_token(client, "已吊销", [other])
    client.delete(f"/api/tokens/{revoked['id']}")
    fake = clock_mod.FakeClock(clock_mod.now())
    clock_mod.set_clock(fake)
    fake.advance(days=2)
    ov = overview(client, c["id"])
    assert revoked["id"] not in ov  # revoked tokens are not offered
    assert ov[legacy["id"]]["legacy"] and ov[legacy["id"]]["has_access"] and ov[legacy["id"]]["issue"] == "legacy"
    assert not ov[legacy["id"]]["removable"]
    assert ov[rec["id"]]["grantable"] and ov[rec["id"]]["issue"] is None  # write tokens too (2026-11-10)
    expect = {read_only["id"]: "missing_read_export", legacy["id"]: "legacy",
              expired["id"]: "expired", revoked["id"]: "revoked"}
    for tid, code in expect.items():
        before = snapshot({"id": tid})
        r = client.put(f"/api/tokens/{tid}/conversations/{c['id']}")
        assert r.status_code == 409 and r.json()["detail"]["code"] == code, (code, r.text)
        assert r.json()["detail"]["message"]
        assert snapshot({"id": tid}) == before
    assert client.delete(f"/api/tokens/{legacy['id']}/conversations/{c['id']}").status_code == 409
    assert client.put(f"/api/tokens/tok_missing/conversations/{c['id']}").status_code == 404
    assert client.put(f"/api/tokens/{read_only['id']}/conversations/conv_missing").status_code == 404
    with session_scope() as db:
        assert db.get(ApiToken, legacy["id"]).all_conversations is True


def test_grant_endpoints_need_the_web_admin_with_csrf(app, client, anon):
    c = new_conversation(client, "受保护")
    tok = make_token(client, "目标令牌", [new_conversation(client, "x")["id"]])
    rec = make_token(client, "记录员", [], permissions=RECORDER)
    paths = [("GET", f"/api/conversations/{c['id']}/agent-access"),
             ("PUT", f"/api/tokens/{tok['id']}/conversations/{c['id']}"),
             ("DELETE", f"/api/tokens/{tok['id']}/conversations/{c['id']}"),
             ("PUT", f"/api/tokens/{tok['id']}/conversations")]
    for method, path in paths:
        assert anon.request(method, path, json={"conversation_ids": [c["id"]]}).status_code == 401, path
        for t in (tok, rec):  # MCP tokens, including the target itself and Recorder tokens
            r = anon.request(method, path, json={"conversation_ids": [c["id"]]}, headers=bearer(t))
            assert r.status_code == 403, (path, r.status_code)
    nocsrf = login(TestClient(app))  # no lifespan: the shared app keeps running for `anon`
    del nocsrf.headers["X-CSRF-Token"]
    assert nocsrf.put(f"/api/tokens/{tok['id']}/conversations/{c['id']}").status_code == 403
    nocsrf.headers["X-CSRF-Token"] = nocsrf.cookies.get("cv_csrf")
    r = nocsrf.put(f"/api/tokens/{tok['id']}/conversations/{c['id']}", headers={"Origin": "https://evil.example"})
    assert r.status_code == 403
    assert c["id"] not in scope(client, tok)
    # MCP has no tool for grants or credentials.
    from .test_security import LIST, mcp_post

    names = {t["name"] for t in mcp_post(anon, LIST, rec["token"]).json()["result"]["tools"]}
    assert not {n for n in names if "token" in n or "grant" in n or "access" in n or "scope" in n}


def test_concurrent_grants_and_scope_edits_do_not_overwrite_each_other(app, client):
    convs = [new_conversation(client, f"并发 {i}")["id"] for i in range(8)]
    base = new_conversation(client, "基础")["id"]
    tok = make_token(client, "并发令牌", [base])
    # Authenticate first. The login admission limit is independent of concurrent grants.
    start = threading.Barrier(len(convs), timeout=15)

    def grant(c, cid):
        start.wait()
        r = c.put(f"/api/tokens/{tok['id']}/conversations/{cid}")
        assert r.status_code == 200, r.text

    clients = [TestClient(app) for _ in convs]
    try:
        for c in clients:
            login(c)
        with ThreadPoolExecutor(max_workers=len(convs)) as pool:
            list(pool.map(grant, clients, convs))
    finally:
        for c in clients:
            c.close()
    assert scope(client, tok) == {base, *convs}
    # The settings editor opened before one more grant; saving its edit keeps that grant.
    stale = sorted(scope(client, tok))
    late = new_conversation(client, "编辑期间授权")["id"]
    client.put(f"/api/tokens/{tok['id']}/conversations/{late}")
    edited = [x for x in stale if x != convs[0]]  # the editor removed one conversation
    r = client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": edited, "base_conversation_ids": stale})
    assert r.status_code == 200, r.text
    assert scope(client, tok) == ({base, *convs, late} - {convs[0]})


def test_removing_a_grant_stops_search_reads_and_issued_links(client, anon, worker):
    c = new_conversation(client, "交接资料")
    a = upload(client, c["id"], "资料.png", samples.png())
    send(client, c["id"], "交接说明：请核对合同", [a["id"]])
    tok = make_token(client, "读者", [new_conversation(client, "无关")["id"]])
    h = bearer(tok)
    assert tool(anon, tok, "search_content", query="交接")["items"] == []
    client.put(f"/api/tokens/{tok['id']}/conversations/{c['id']}")
    found = tool(anon, tok, "search_content", query="交接")
    assert {i["type"] for i in found["items"]} == {"conversation", "message"}
    att = tool(anon, tok, "get_attachment", attachment_id=a["id"])
    exp = tool(anon, tok, "prepare_conversation_export", conversation_id=c["id"], wait_seconds=0)
    worker.drain()
    ready = tool(anon, tok, "get_export_status", export_id=exp["export_id"])
    assert ready["status"] == "ready"
    links = [rel(att["download"]["url"]), rel(ready["download"]["url"])]
    assert all(anon.get(u).status_code == 200 for u in links)
    client.delete(f"/api/tokens/{tok['id']}/conversations/{c['id']}")
    assert tool(anon, tok, "search_content", query="交接")["items"] == []
    assert all(anon.get(u).status_code == 401 for u in links)
    assert anon.get(f"/api/attachments/{a['id']}/content", headers=h).status_code == 404
    assert "not found" in tool(anon, tok, "get_messages", conversation_id=c["id"])["error"]


def test_existing_token_access_endpoint_still_works(client):
    c = new_conversation(client, "兼容")
    tok = make_token(client, "旧接口", [c["id"]])
    r = client.get(f"/api/conversations/{c['id']}/token-access").json()
    assert [t["id"] for t in r["scoped"]] == [tok["id"]]
