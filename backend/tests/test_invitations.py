"""Collaboration invitations (2026-11-11): synthetic data only.

Opening never accepts; acceptance is single-use by default, retry-safe and race-safe; invitation expiry
(joining) and participant access expiry are separate; participants read, reply and upload in exactly one
conversation; private conversations need the explicit grant acceptance creates; removing a participant
blocks every later request and link but keeps the history; an existing token joins only if its powers fit.
"""

from __future__ import annotations

import threading

from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.models import ApiToken, Invitation, InvitationAcceptance

from . import samples
from .conftest import make_token, new_conversation, send, upload
from .test_recorder import RECORDER, tool, upload_file
from .test_scopes import bearer, rel
from .test_work import INTAKE


def _call(anon, t, toolname, args):
    from .test_security import mcp_post

    r = mcp_post(anon, {"jsonrpc": "2.0", "id": 9, "method": "tools/call", "params": {"name": toolname, "arguments": args}}, t["token"])
    res = r.json()["result"]
    if res.get("isError"):
        return {"error": " ".join(x.get("text", "") for x in res["content"])}
    return res["structuredContent"]


def invite(client, cid, **body):
    r = client.post(f"/api/conversations/{cid}/invitations", json=body)
    assert r.status_code == 201, r.text
    return r.json()


def accept(anon, url, key, name="Claude (self-reported)"):
    return anon.post("/api/invitations/accept", json={"invitation": url, "name": name, "idempotency_key": key})


def tok(r) -> dict:
    assert r.status_code == 201, r.text
    return {"token": r.json()["token"], "id": None}


def seeded(client, worker=None, title="邀请测试"):
    c = new_conversation(client, title)
    a = upload(client, c["id"], "brief.png", samples.png())
    send(client, c["id"], "背景：请评审这份方案", [a["id"]])
    return c, a


def test_opening_does_not_accept_and_share_links_cannot_write(client, anon):
    c, _ = seeded(client)
    inv = invite(client, c["id"])
    path = rel(inv["url"])
    for headers in ({"Accept": "text/html"}, {"Accept": "application/json"}, {"User-Agent": "Slackbot-LinkExpanding 1.0"}):
        r = anon.get(path, headers=headers)
        assert r.status_code == 200 and r.headers["cache-control"] == "no-store"
    page = anon.get(path, headers={"Accept": "text/html", "Accept-Language": "en-US"}).text
    assert "does not accept the invitation" in page and "邀请测试" in page and "entire conversation" in page
    assert "accept_invitation" in page and "/api/invitations/accept" in page
    zh = anon.get(path + "?lang=zh", headers={"Accept": "text/html"})
    assert "打开这个页面不会接受邀请" in zh.text and zh.cookies.get("cv_guest_lang") == "zh"
    with session_scope() as db:
        assert db.query(Invitation).one().use_count == 0 and db.query(InvitationAcceptance).count() == 0
    j = anon.get(path, headers={"Accept": "application/json"}).json()
    assert j["state"] == "open" and j["uses_left"] == 1 and j["permissions"] == ["read", "append_messages", "upload_attachments"]
    # A read-only share link is not a credential: it cannot call the API or MCP.
    share = client.post(f"/api/conversations/{c['id']}/share-links", json={"hours": 1}).json()
    secret = share["url"].rsplit("/", 1)[1]
    assert anon.get(f"/api/conversations/{c['id']}", headers={"Authorization": f"Bearer {secret}"}).status_code == 401
    assert tool(anon, {"token": secret}, "append_message", conversation_id=c["id"], text="x", idempotency_key="sh-key-0001")["error"]


def test_participant_reads_replies_uploads_only_here(client, anon, worker):
    c, a = seeded(client)
    other, oa = seeded(client, title="别的会话")
    inv = invite(client, c["id"], access_days=7)
    r = accept(anon, inv["url"], "acc-key-0001")
    p = tok(r)
    body = r.json()
    assert body["conversation_id"] == c["id"] and body["permissions"] == ["read", "append_messages", "upload_attachments"]
    assert "token" in body and "get_messages" in body["next"]
    msgs = tool(anon, p, "get_messages", conversation_id=c["id"], after_seq=0)
    assert [m["text"] for m in msgs["items"]] == ["背景：请评审这份方案"]
    last = msgs["items"][-1]["seq"]
    data = b"%PDF-1.4 synthetic review notes\n"
    uid, _ = upload_file(anon, p, c["id"], "review.pdf", data, "inv-up-0001")
    reply = tool(anon, p, "append_message", conversation_id=c["id"], text="评审意见见附件", attachment_upload_ids=[uid],
                 idempotency_key="inv-msg-0001")
    assert reply.get("saved"), reply
    stored = client.get(f"/api/conversations/{c['id']}/messages").json()["items"][-1]
    assert stored["text"] == "评审意见见附件" and stored["attachments"][0]["original_name"] == "review.pdf"
    assert stored["source"]["kind"] == "agent"
    # New messages since the last read, including the owner's.
    send(client, c["id"], "谢谢，再看第二节")
    new = tool(anon, p, "get_messages", conversation_id=c["id"], after_seq=last)
    assert [m["text"] for m in new["items"]] == ["评审意见见附件", "谢谢，再看第二节"]
    # Nothing else: other conversations, their attachments, search, listing, creating.
    h = bearer(p)
    assert anon.get(f"/api/conversations/{other['id']}", headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{oa['id']}", headers=h).status_code == 404
    assert anon.get(f"/api/attachments/{a['id']}", headers=h).status_code == 200
    assert {x["id"] for x in anon.get("/api/conversations", headers=h).json()["items"]} == {c["id"]}
    assert not [i for i in tool(anon, p, "search_content", query="别的会话")["items"]]
    assert "error" in tool(anon, p, "create_conversation", title="x", idempotency_key="inv-conv-0001")
    assert "error" in tool(anon, p, "append_message", conversation_id=other["id"], text="x", idempotency_key="inv-msg-0002")


def test_retry_concurrency_single_use_and_limits(client, anon, app):
    c, _ = seeded(client)
    inv = invite(client, c["id"])
    first = accept(anon, inv["url"], "same-key-0001")
    again = accept(anon, inv["url"], "same-key-0001")  # a retry: the same credential, no new participant
    assert again.status_code == 201 and again.json()["token"] == first.json()["token"] and again.json()["replayed"]
    other = accept(anon, inv["url"], "other-key-0001")  # an unrelated caller: used up, no credential
    assert other.status_code == 410 and "token" not in other.text
    with session_scope() as db:
        assert db.query(InvitationAcceptance).count() == 1 and db.get(Invitation, inv["id"]).use_count == 1
    # Concurrent acceptance of a two-use invitation: exactly two participants.
    inv2 = invite(client, c["id"], max_uses=2)
    codes = []

    def go(i):
        with TestClient(app) as tc:
            codes.append(accept(tc, inv2["url"], f"race-key-{i:04d}").status_code)

    threads = [threading.Thread(target=go, args=(i,)) for i in range(6)]
    [t.start() for t in threads]
    [t.join() for t in threads]
    assert sorted(codes) == [201, 201, 410, 410, 410, 410], codes
    with session_scope() as db:
        assert db.query(InvitationAcceptance).filter_by(invitation_id=inv2["id"]).count() == 2
    for bad in ({"join_hours": 2}, {"access_days": 3}, {"max_uses": 6}):
        assert client.post(f"/api/conversations/{c['id']}/invitations", json=bad).status_code == 400
    assert accept(anon, inv["url"], "short").status_code == 400
    assert accept(anon, "https://example.invalid/i/cvi_notreal_notreal_notreal", "nokey-0001").status_code == 404


def test_expiry_revocation_and_independent_access_period(client, anon):
    c, _ = seeded(client)
    revoked = invite(client, c["id"])
    assert client.delete(f"/api/invitations/{revoked['id']}").json()["state"] == "revoked"
    assert accept(anon, revoked["url"], "rev-key-0001").status_code == 410
    inv = invite(client, c["id"], join_hours=1, access_days=1)
    late = invite(client, c["id"], join_hours=1)
    p = tok(accept(anon, inv["url"], "exp-key-0001"))
    fake = clock_mod.FakeClock(clock_mod.now())
    clock_mod.set_clock(fake)
    fake.advance(hours=2)  # the invitation's join window is over ...
    assert accept(anon, late["url"], "exp-key-0002").status_code == 410
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(p)).status_code == 200  # ... access is not
    fake.advance(days=1)  # the participant's own access period ends
    assert anon.get(f"/api/conversations/{c['id']}", headers=bearer(p)).status_code == 401


def test_private_conversation_and_removal_keep_history(client, anon, worker):
    c, a = seeded(client)
    client.put(f"/api/conversations/{c['id']}/private", json={"private": True})
    inv = invite(client, c["id"])
    p = tok(accept(anon, inv["url"], "prv-key-0001", name="Grok"))
    h = bearer(p)
    assert anon.get(f"/api/conversations/{c['id']}", headers=h).status_code == 200  # the explicit grant
    tool(anon, p, "append_message", conversation_id=c["id"], text="我来补充", idempotency_key="prv-msg-0001")
    link = anon.post(f"/api/attachments/{a['id']}/download-url", headers=h).json()["url"]
    assert anon.get(rel(link)).status_code == 200
    part = client.get(f"/api/conversations/{c['id']}/invitations").json()["items"][0]["participants"][0]
    assert part["name"] == "Grok" and part["has_access"] and part["posted"] == 1 and part["access_until"]
    removed = client.delete(f"/api/invitation-participants/{part['id']}").json()
    assert removed["has_access"] is False and removed["removed_at"]
    assert anon.get(f"/api/conversations/{c['id']}", headers=h).status_code == 401
    assert anon.get(rel(link)).status_code == 401
    assert "error" in tool(anon, p, "append_message", conversation_id=c["id"], text="x", idempotency_key="prv-msg-0002")
    msgs = client.get(f"/api/conversations/{c['id']}/messages").json()["items"]
    assert msgs[-1]["text"] == "我来补充" and msgs[-1]["source"]["token_id"]  # authorship kept


def test_existing_mcp_token_joins_only_if_its_powers_fit(client, anon):
    c, _ = seeded(client)
    other = new_conversation(client, "无关")
    rec = make_token(client, "已连接的记录员", [other["id"]], permissions=RECORDER)
    inv = invite(client, c["id"], max_uses=3, access_days=7)
    url = inv["url"]
    r = _call(anon, rec, "accept_invitation", {"invitation": url, "name": "Claude"})
    assert r["via"] == "mcp" and "token" not in r
    assert tool(anon, rec, "get_conversation", conversation_id=c["id"])["id"] == c["id"]
    again = tool(anon, rec, "accept_invitation", invitation=url)
    assert again["replayed"]
    with session_scope() as db:
        t = db.get(ApiToken, rec["id"])
        assert sorted(t.scopes) == sorted(RECORDER) and db.get(Invitation, inv["id"]).use_count == 1  # nothing elevated
    intake = make_token(client, "接收端", [other["id"]], permissions=INTAKE)
    refused = tool(anon, intake, "accept_invitation", invitation=url)
    assert "cannot join as itself" in refused["error"] and "manage_work" in refused["error"]
    assert tool(anon, intake, "get_conversation", conversation_id=c["id"])["error"]
    fresh = tool(anon, intake, "accept_invitation", invitation=url, as_new_participant=True, idempotency_key="mcp-new-0001")
    assert fresh["token"] and fresh["via"] == "http"
    assert anon.get(f"/api/conversations/{c['id']}", headers={"Authorization": f"Bearer {fresh['token']}"}).status_code == 200
    # Removing the existing token's participation withdraws only the grant this acceptance created.
    part = next(x for x in client.get(f"/api/conversations/{c['id']}/invitations").json()["items"][0]["participants"] if x["via"] == "mcp")
    client.delete(f"/api/invitation-participants/{part['id']}")
    assert tool(anon, rec, "get_conversation", conversation_id=c["id"])["error"]
    assert tool(anon, rec, "get_conversation", conversation_id=other["id"])["id"] == other["id"]


def test_owner_only_and_secrets_out_of_logs(client, anon):
    from app.logging_setup import redact

    c, _ = seeded(client)
    t = make_token(client, "t", [c["id"]], permissions=RECORDER)
    inv = invite(client, c["id"])
    for method, path in [("POST", f"/api/conversations/{c['id']}/invitations"), ("GET", f"/api/conversations/{c['id']}/invitations"),
                         ("DELETE", f"/api/invitations/{inv['id']}")]:
        assert anon.request(method, path, json={}).status_code in (401, 403)
        assert anon.request(method, path, json={}, headers=bearer(t)).status_code in (401, 403)
    secret = inv["url"].rsplit("/", 1)[1]
    assert secret not in redact(f'GET /i/{secret} HTTP/1.1') and "cvi_[redacted]" in redact(f"/i/{secret}")
    assert "url" not in client.get(f"/api/conversations/{c['id']}/invitations").json()["items"][0]


def test_two_participants_see_each_other_and_a_fresh_session_resumes(client, anon):
    c, _ = seeded(client)
    inv = invite(client, c["id"], max_uses=2)
    a = tok(accept(anon, inv["url"], "two-key-0001", name="A"))
    b = tok(accept(anon, inv["url"], "two-key-0002", name="B"))
    tool(anon, a, "append_message", conversation_id=c["id"], text="A 的看法", idempotency_key="two-msg-0001")
    seen = tool(anon, b, "get_messages", conversation_id=c["id"], after_seq=1)
    assert [m["text"] for m in seen["items"]] == ["A 的看法"]
    tool(anon, b, "append_message", conversation_id=c["id"], text="B 回应 A", idempotency_key="two-msg-0002")
    # A new session of A (nothing remembered locally) rebuilds the discussion from Convault's records.
    fresh = tool(anon, a, "get_messages", conversation_id=c["id"], after_seq=0)
    assert [m["text"] for m in fresh["items"]][-2:] == ["A 的看法", "B 回应 A"]
    parts = client.get(f"/api/conversations/{c['id']}/invitations").json()["items"][0]["participants"]
    assert {(p["name"], p["posted"]) for p in parts} == {("A", 1), ("B", 1)}


def test_invitation_blocks_upload_elevation_and_extra_secret_chars(client, anon):
    from .test_work import EXECUTOR

    c, _ = seeded(client)
    other = new_conversation(client, "无关会话")
    rec = make_token(client, "记录员", [other["id"]], permissions=RECORDER)
    ex = make_token(client, "执行器", [other["id"]], permissions=EXECUTOR)

    # Invitation with allow_files=False must refuse an existing token holding upload_attachments.
    no_files_inv = invite(client, c["id"], allow_files=False, max_uses=3)
    refused = tool(anon, rec, "accept_invitation", invitation=no_files_inv["url"])
    assert "cannot join as itself" in refused["error"] and "upload_attachments" in refused["error"]
    assert tool(anon, rec, "get_conversation", conversation_id=c["id"])["error"]

    # Executor token holding execute_work must also be refused from joining as itself.
    files_inv = invite(client, c["id"], allow_files=True, max_uses=2)
    refused_ex = tool(anon, ex, "accept_invitation", invitation=files_inv["url"])
    assert "cannot join as itself" in refused_ex["error"] and "execute_work" in refused_ex["error"]

    # GET /i/{secret} must reject any surrounding/injected characters around a valid secret.
    secret = files_inv["url"].rsplit("/", 1)[1]
    assert anon.get(f"/i/{secret}%27%3Bid%23", headers={"Accept": "text/html"}).status_code == 404
    assert anon.get(f"/i/prefix-{secret}", headers={"Accept": "application/json"}).status_code == 404
