"""Conversation-scoped tokens: every reader path, MCP, /dl links, scope changes, legacy tokens."""

from __future__ import annotations

from datetime import datetime

from fastapi.testclient import TestClient

from app import clock as clock_mod

from . import samples
from .conftest import make_token, new_conversation, send, upload
from .test_mcp_workspace import live, mcp_call, structured  # noqa: F401  (fixture)
from .test_security import INIT, mcp_post


def seed_two(client, worker):
    """Two conversations, each with an attachment and a ready export."""
    out = {}
    for key, title in (("mine", "允许的项目"), ("other", "保密的项目")):
        c = new_conversation(client, title)
        a = upload(client, c["id"], f"{key}.png", samples.png())
        send(client, c["id"], f"{title} 的消息", [a["id"]])
        e = client.post(f"/api/conversations/{c['id']}/exports", json={}).json()
        out[key] = {"conv": c, "att": a, "export_id": e["export_id"]}
    worker.drain()
    return out


def bearer(tok: dict) -> dict:
    return {"Authorization": f"Bearer {tok['token']}"}


def rel(url: str) -> str:
    return url.replace("http://testserver", "")


def reader_paths(d: dict) -> list[tuple[str, str]]:
    cid, aid, eid = d["conv"]["id"], d["att"]["id"], d["export_id"]
    return [
        ("GET", f"/api/conversations/{cid}"),
        ("GET", f"/api/conversations/{cid}/messages"),
        ("GET", f"/api/conversations/{cid}/pins"),
        ("GET", f"/api/conversations/{cid}/files"),
        ("GET", f"/api/conversations/{cid}/exports"),
        ("POST", f"/api/conversations/{cid}/exports"),
        ("GET", f"/api/attachments/{aid}"),
        ("GET", f"/api/attachments/{aid}/content"),
        ("GET", f"/api/attachments/{aid}/thumbnail"),
        ("POST", f"/api/attachments/{aid}/download-url"),
        ("GET", f"/api/exports/{eid}"),
        ("GET", f"/api/exports/{eid}/archive"),
    ]


def test_token_creation_requires_explicit_conversations_and_defaults_to_30_days(client):
    c = new_conversation(client, "x")
    assert client.post("/api/tokens", json={"name": "t"}).status_code == 422
    # An empty list is refused (it is allowed only for a Recorder that may create conversations).
    assert client.post("/api/tokens", json={"name": "t", "conversation_ids": []}).status_code == 400
    assert client.post("/api/tokens", json={"name": "t", "conversation_ids": ["conv_nope"]}).status_code == 400
    assert client.post("/api/tokens", json={"name": "t", "conversation_ids": [c["id"]], "expires_in_days": 366}).status_code == 422
    assert client.post("/api/tokens", json={"name": "t", "conversation_ids": [c["id"]], "expires_in_days": None}).status_code == 422
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    t = make_token(client, "t", [c["id"]])
    days = (datetime.fromisoformat(t["expires_at"].replace("Z", "+00:00")) - fake.now()).total_seconds() / 86400
    assert round(days) == 30
    assert t["all_conversations"] is False and [x["id"] for x in t["conversations"]] == [c["id"]]
    listed = client.get("/api/tokens").json()["items"][0]
    assert "token" not in listed and listed["prefix"] == t["prefix"]


def test_scoped_token_cannot_reach_other_conversations(client, anon, worker):
    d = seed_two(client, worker)
    tok = make_token(client, "scoped", [d["mine"]["conv"]["id"]])
    h = bearer(tok)
    for m, path in reader_paths(d["mine"]):
        assert anon.request(m, path, headers=h, json={}).status_code in (200, 202), (m, path)
    for m, path in reader_paths(d["other"]):
        r = anon.request(m, path, headers=h, json={})
        assert r.status_code == 404, (m, path, r.status_code)
        # Indistinguishable from an id that does not exist, and no title leaks.
        missing = anon.request(m, path.replace(d["other"]["conv"]["id"], "conv_x").replace(d["other"]["att"]["id"], "att_x")
                               .replace(d["other"]["export_id"], "exp_x"), headers=h, json={})
        assert r.status_code == missing.status_code
        assert "保密" not in r.text
    # Listing and search: only the granted conversation, no counts of the others.
    r = anon.get("/api/conversations?archived=include", headers=h).json()
    assert [c["id"] for c in r["items"]] == [d["mine"]["conv"]["id"]]
    assert anon.get("/api/conversations?q=保密", headers=h).json()["items"] == []
    assert anon.get(f"/api/conversations?q={d['other']['conv']['id']}", headers=h).json()["items"] == []


def test_new_conversations_are_not_added_and_archiving_keeps_access(client, anon):
    a = new_conversation(client, "A")
    tok = make_token(client, "scoped", [a["id"]])
    b = new_conversation(client, "B (later)")
    h = bearer(tok)
    assert [c["id"] for c in anon.get("/api/conversations", headers=h).json()["items"]] == [a["id"]]
    assert anon.get(f"/api/conversations/{b['id']}", headers=h).status_code == 404
    client.patch(f"/api/conversations/{a['id']}", json={"archived": True})
    assert anon.get(f"/api/conversations/{a['id']}", headers=h).status_code == 200
    assert [c["id"] for c in anon.get("/api/conversations?archived=include", headers=h).json()["items"]] == [a["id"]]


def test_scope_changes_apply_to_existing_download_links(client, anon, worker):
    d = seed_two(client, worker)
    both = [d["mine"]["conv"]["id"], d["other"]["conv"]["id"]]
    tok = make_token(client, "scoped", both)
    h = bearer(tok)
    att_link = anon.post(f"/api/attachments/{d['other']['att']['id']}/download-url", headers=h).json()["url"]
    exp_link = anon.get(f"/api/exports/{d['other']['export_id']}", headers=h).json()["download"]["url"]
    mine_link = anon.post(f"/api/attachments/{d['mine']['att']['id']}/download-url", headers=h).json()["url"]
    assert anon.get(rel(att_link)).status_code == 200 and anon.get(rel(exp_link)).status_code == 200

    r = client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": [d["mine"]["conv"]["id"]]})
    assert r.status_code == 200 and [c["id"] for c in r.json()["conversations"]] == [d["mine"]["conv"]["id"]]
    assert anon.get(rel(att_link)).status_code == 401
    assert anon.get(rel(exp_link)).status_code == 401
    assert anon.get(rel(mine_link)).status_code == 200
    assert anon.get(f"/api/conversations/{d['other']['conv']['id']}", headers=h).status_code == 404
    # Widening again is an explicit action too, and takes effect immediately.
    client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": both})
    assert anon.get(rel(att_link)).status_code == 200
    assert client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": []}).status_code == 400

    # Revocation kills every link the token issued.
    assert client.delete(f"/api/tokens/{tok['id']}").status_code == 200
    for link in (att_link, exp_link, mine_link):
        assert anon.get(rel(link)).status_code == 401
    assert client.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": both}).status_code == 404


def test_download_links_never_outlive_the_token(client, anon, worker):
    d = seed_two(client, worker)
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    tok = make_token(client, "short", [d["mine"]["conv"]["id"]], expires_in_days=1)
    fake.advance(days=1, seconds=-60)  # one minute of token life left
    r = anon.post(f"/api/attachments/{d['mine']['att']['id']}/download-url", headers=bearer(tok),
                  json={"ttl_seconds": 3600}).json()
    assert r["url_expires_at"] == tok["expires_at"]
    assert anon.get(rel(r["url"])).status_code == 200
    fake.advance(seconds=61)
    assert anon.get(rel(r["url"])).status_code == 401
    assert anon.get("/api/conversations", headers=bearer(tok)).status_code == 401


def test_legacy_tokens_keep_full_access_and_are_labelled(client, anon, worker):
    d = seed_two(client, worker)
    legacy = make_token(client, "Personal")  # as created before scopes existed
    later = new_conversation(client, "created later")
    ids = {c["id"] for c in anon.get("/api/conversations", headers=bearer(legacy)).json()["items"]}
    assert ids == {d["mine"]["conv"]["id"], d["other"]["conv"]["id"], later["id"]}
    row = next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == legacy["id"])
    assert row["legacy"] is True and row["all_conversations"] is True and row["active"] is True
    # Never silently narrowed: converting a legacy token is refused, the token is unchanged.
    r = client.put(f"/api/tokens/{legacy['id']}/conversations", json={"conversation_ids": [later["id"]]})
    assert r.status_code == 400
    assert len(anon.get("/api/conversations", headers=bearer(legacy)).json()["items"]) == 3
    access = client.get(f"/api/conversations/{later['id']}/token-access").json()
    assert [t["id"] for t in access["legacy"]] == [legacy["id"]] and access["scoped"] == []


def test_mcp_tools_respect_scope(client, anon, worker):
    d = seed_two(client, worker)
    tok = make_token(client, "scoped", [d["mine"]["conv"]["id"]])

    def call(name, args):
        r = mcp_post(anon, {"jsonrpc": "2.0", "id": 3, "method": "tools/call", "params": {"name": name, "arguments": args}},
                     tok["token"])
        assert r.status_code == 200
        return r.json()["result"]

    assert mcp_post(anon, INIT, tok["token"]).status_code == 200
    listed = call("list_conversations", {"include_archived": True})["structuredContent"]
    assert [i["id"] for i in listed["items"]] == [d["mine"]["conv"]["id"]]
    assert call("list_conversations", {"query": "保密的项目"})["structuredContent"]["items"] == []
    other = d["other"]
    for name, args in (("get_conversation", {"conversation_id": other["conv"]["id"]}),
                       ("get_messages", {"conversation_id": other["conv"]["id"]}),
                       ("get_attachment", {"attachment_id": other["att"]["id"]}),
                       ("prepare_conversation_export", {"conversation_id": other["conv"]["id"], "wait_seconds": 0}),
                       ("get_export_status", {"export_id": other["export_id"]})):
        res = call(name, args)
        assert res.get("isError") is True, name
        assert "保密" not in str(res)
    assert call("get_conversation", {"conversation_id": d["mine"]["conv"]["id"]})["structuredContent"]["title"] == "允许的项目"


def test_scope_change_applies_within_an_open_mcp_session(live):
    web = live["web"]
    a = new_conversation(web, "会话甲")
    b = new_conversation(web, "会话乙")
    tok = make_token(web, "scoped", [a["id"], b["id"]])

    async def steps(client):
        before = structured(await client.call_tool("list_conversations", {}))
        assert web.put(f"/api/tokens/{tok['id']}/conversations", json={"conversation_ids": [a["id"]]}).status_code == 200
        after = structured(await client.call_tool("list_conversations", {}))
        denied = await client.call_tool("get_conversation", {"conversation_id": b["id"]})
        assert web.delete(f"/api/tokens/{tok['id']}").status_code == 200
        try:
            await client.call_tool("list_conversations", {})
            revoked = "allowed"
        except Exception as e:  # noqa: BLE001  (the transport raises on HTTP 401)
            revoked = type(e).__name__
        return before, after, denied, revoked

    before, after, denied, revoked = mcp_call(live["url"], tok["token"], steps)
    assert {i["id"] for i in before["items"]} == {a["id"], b["id"]}
    assert [i["id"] for i in after["items"]] == [a["id"]]
    assert denied.is_error
    assert revoked != "allowed"


def test_scoped_token_cli(settings, client, capsys, monkeypatch):
    import json

    from app import cli

    monkeypatch.setattr(cli, "get_settings", lambda: settings)
    c = new_conversation(client, "cli")
    assert cli.main(["create-token", "--name", "x"]) == 2
    assert cli.main(["create-token", "--name", "x", "--conversation", "conv_nope"]) == 2
    capsys.readouterr()
    assert cli.main(["create-token", "--name", "x", "--conversation", c["id"], "--expires-days", "7"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["conversations"] == [c["id"]]
    with TestClient(client.app) as t:
        assert [x["id"] for x in t.get("/api/conversations", headers={"Authorization": f"Bearer {out['token']}"}).json()["items"]] == [c["id"]]
