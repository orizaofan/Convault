"""Editing an existing token's permissions (web admin only): same secret, scope and authorship; the very
next request is authorized with the new permissions; removals stop uploads, downloads and task work."""

from __future__ import annotations

import hashlib

from app import clock as clock_mod

from .conftest import make_token, new_conversation
from .test_recorder import RECORDER, put, tool, upload_file
from .test_work import EXECUTOR


def edit(client, tok_id: str, perms: list[str], base: list[str]):
    return client.put(f"/api/tokens/{tok_id}/permissions", json={"permissions": perms, "base_permissions": base})


def token_row(client, tok_id: str) -> dict:
    return next(t for t in client.get("/api/tokens").json()["items"] if t["id"] == tok_id)


def test_grant_and_remove_manage_work_on_the_same_token(client, anon):
    rec = make_token(client, "录入 Bot", [], permissions=RECORDER)
    c = tool(anon, rec, "create_conversation", title="交接", idempotency_key="perm-conv-01")["conversation_id"]
    other = new_conversation(client, "无关会话")["id"]
    data = b"existing file bytes\n"
    uid, _ = upload_file(anon, rec, c, "原件.txt", data, "perm-up-0001")
    note = tool(anon, rec, "append_message", conversation_id=c, text="已保存的笔记", attachment_upload_ids=[uid],
                idempotency_key="perm-msg-001")
    ex = make_token(client, "执行端", [], permissions=EXECUTOR)
    before = token_row(client, rec["id"])

    # 1. It can record, but not manage tasks.
    args = dict(conversation_id=c, title="继续交接", instructions="处理已保存的文件", material_ids=[note["message_id"]],
                executor=ex["id"])
    assert "manage_work" in tool(anon, rec, "create_work_item", idempotency_key="perm-wi-001", **args)["error"]

    # 2. The admin adds manage_work; secret, identity, expiry and scope are unchanged.
    r = edit(client, rec["id"], [*RECORDER, "manage_work"], RECORDER)
    assert r.status_code == 200 and r.json()["added"] == ["manage_work"] and r.json()["removed"] == [], r.text
    after = token_row(client, rec["id"])
    for k in ("id", "name", "prefix", "expires_at", "conversations", "created_at", "active"):
        assert after[k] == before[k], k

    # 3. The same raw token works at once, with the stored note and file as materials (no re-upload).
    w = tool(anon, rec, "create_work_item", idempotency_key="perm-wi-002", **args)
    f = next(m for m in w["materials"] if m["type"] == "attachment")
    assert w["saved"] and f["sha256"] == hashlib.sha256(data).hexdigest()
    wid = w["work_item"]["work_item_id"]
    # 5. The conversation restriction still applies.
    assert "not found" in tool(anon, rec, "create_work_item", idempotency_key="perm-wi-003",
                               **{**args, "conversation_id": other, "material_ids": []})["error"]

    # 4. Removing it denies the next task operation; recording still works.
    assert edit(client, rec["id"], RECORDER, [*RECORDER, "manage_work"]).json()["removed"] == ["manage_work"]
    assert "manage_work" in tool(anon, rec, "add_work_input", work_item_id=wid, kind="decision", text="x",
                                 idempotency_key="perm-in-0001")["error"]
    assert tool(anon, rec, "append_message", conversation_id=c, text="仍可记录", idempotency_key="perm-msg-002")["saved"]
    # 6. Existing messages and files stay reachable for the token, and authorship is unchanged.
    got = tool(anon, rec, "get_attachment", attachment_id=note["attachments"][0]["attachment_id"])
    assert got["sha256"] == hashlib.sha256(data).hexdigest()
    m = client.get(f"/api/conversations/{c}/messages").json()["items"][0]
    assert m["source"]["token_id"] == rec["id"]


def test_editor_guards(client, anon):
    c = new_conversation(client, "守卫")
    tok = make_token(client, "t", [c["id"]], permissions=["read", "export"])
    # A stale editor (base differs) is refused with the current list.
    r = edit(client, tok["id"], ["read"], ["read", "export", "manage_work"])
    assert r.status_code == 409 and r.json()["detail"]["current"] == ["read", "export"]
    # The usual rules apply.
    assert edit(client, tok["id"], ["manage_work"], ["read", "export"]).status_code == 400
    assert edit(client, tok["id"], ["upload_attachments", "read"], ["read", "export"]).status_code == 400
    # Tokens cannot edit tokens (not even themselves).
    r = anon.put(f"/api/tokens/{tok['id']}/permissions", json={"permissions": ["read", "export", "manage_work"],
                 "base_permissions": ["read", "export"]}, headers={"Authorization": f"Bearer {tok['token']}"})
    assert r.status_code in (401, 403)
    # Legacy all-conversation tokens stay read/export only.
    legacy = make_token(client, "legacy")
    assert edit(client, legacy["id"], ["read", "export", "manage_work"], ["read", "export"]).status_code == 400
    # Revoked and expired tokens cannot be edited (and so never come back).
    client.delete(f"/api/tokens/{tok['id']}")
    assert edit(client, tok["id"], ["read"], ["read", "export"]).status_code == 400
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    old = make_token(client, "old", [c["id"]], permissions=["read", "export"], expires_in_days=1)
    fake.advance(days=2)
    assert edit(client, old["id"], ["read"], ["read", "export"]).status_code == 400
    assert token_row(client, old["id"])["active"] is False


def test_removals_stop_uploads_downloads_and_running_work(client, anon):
    intake = make_token(client, "intake", [], permissions=[*RECORDER, "manage_work"])
    ex = make_token(client, "executor", [], permissions=EXECUTOR)
    c = tool(anon, intake, "create_conversation", title="撤权", idempotency_key="rm-conv-001")["conversation_id"]
    w = tool(anon, intake, "create_work_item", conversation_id=c, title="t", instructions="i", executor=ex["id"],
             idempotency_key="rm-wi-0001")
    run = tool(anon, ex, "claim_work_item", work_item_id=w["work_item"]["work_item_id"], idempotency_key="rm-cl-0001")["run_id"]
    # An upload in progress cannot continue once upload_attachments is removed.
    b = tool(anon, ex, "begin_attachment_upload", conversation_id=c, filename="out.txt", size_bytes=4,
             idempotency_key="rm-up-00001")
    edit(client, ex["id"], ["read", "append_messages", "execute_work"], EXECUTOR)
    assert put(anon, ex, b["upload_id"], b"data").status_code == 403
    # The running attempt cannot update state once execute_work is removed.
    edit(client, ex["id"], ["read", "append_messages"], ["read", "append_messages", "execute_work"])
    assert "execute_work" in tool(anon, ex, "report_work_progress", run_id=run)["error"]
    assert "execute_work" in tool(anon, ex, "submit_work_result", run_id=run, summary="x", idempotency_key="rm-res-001")["error"]
    # Export download links stop working once export is removed.
    e = tool(anon, intake, "prepare_conversation_export", conversation_id=c, wait_seconds=0)
    edit(client, intake["id"], [*RECORDER[:1], *RECORDER[2:], "manage_work"], [*RECORDER, "manage_work"])  # drop export
    assert "export" in tool(anon, intake, "get_export_status", export_id=e["export_id"])["error"]


def test_assignment_bound_applies_after_editing(client, anon):
    c = new_conversation(client, "编辑后委派")["id"]
    intake = make_token(client, "intake", [c], permissions=[*RECORDER, "manage_work"])
    writer_ex = make_token(client, "writer executor", [], permissions=EXECUTOR)
    # Narrowed to read + manage_work: it may no longer hand the conversation to a writing executor.
    edit(client, intake["id"], ["read", "manage_work"], [*RECORDER, "manage_work"])
    res = tool(anon, intake, "create_work_item", conversation_id=c, title="t", instructions="i",
               executor=writer_ex["id"], idempotency_key="bound-wi-01")
    assert "cannot give it access" in res["error"]
    assert token_row(client, writer_ex["id"])["conversations"] == []


def test_grant_and_remove_organize_on_an_existing_token(client, anon):
    """整理会话 is added to an existing token in place (same secret, scope and other permissions); it
    archives and restores at once, and removing it refuses the next call. The Steward's automatic
    cooling never stands in for it."""
    from .test_organize import org
    from .test_steward import configure
    from .test_work import INTAKE

    c = new_conversation(client, "可整理")
    other = new_conversation(client, "范围外")
    tok = make_token(client, "Grok", [c["id"]], permissions=INTAKE)
    before = token_row(client, tok["id"])
    # Without organize, and with only automatic cooling enabled for the Steward, nothing archives.
    ex = make_token(client, "管家执行端", [], permissions=EXECUTOR)
    configure(client, ex, [c["id"]], paused=True, actions={"cool": True, "cool_days": 30})
    refused = org(anon, tok, [{"conversation_id": c["id"], "action": "archive"}])
    assert refused["status"] == "refused" and "整理会话" in refused["items"][0]["message"]
    assert not client.get(f"/api/conversations/{c['id']}").json()["archived"]
    # A page from before a deployment cannot save (it may not list every permission).
    client.app.state.ui_build = "/assets/index-new.js"
    try:
        r = client.put(f"/api/tokens/{tok['id']}/permissions", headers={"X-Convault-UI": "/assets/index-old.js"},
                       json={"permissions": [*INTAKE, "organize"], "base_permissions": INTAKE})
        assert r.status_code == 409 and r.json()["detail"]["code"] == "page_outdated"
        assert token_row(client, tok["id"])["permissions"] == before["permissions"]
        assert client.get("/api/tokens").headers["X-Convault-UI"] == "/assets/index-new.js"
        r = client.put(f"/api/tokens/{tok['id']}/permissions", headers={"X-Convault-UI": "/assets/index-new.js"},
                       json={"permissions": [*INTAKE, "organize"], "base_permissions": INTAKE})
        assert r.status_code == 200 and r.json()["added"] == ["organize"], r.text
    finally:
        client.app.state.ui_build = None
    after = token_row(client, tok["id"])
    for k in ("id", "name", "prefix", "expires_at", "conversations", "created_at", "active"):
        assert after[k] == before[k], k
    assert set(after["permissions"]) == {*INTAKE, "organize"}
    # The same raw token archives and restores at once; out of scope stays refused.
    assert org(anon, tok, [{"conversation_id": c["id"], "action": "archive"}])["status"] == "done"
    assert client.get(f"/api/conversations/{c['id']}").json()["archived"]
    assert org(anon, tok, [{"conversation_id": c["id"], "action": "unarchive"}])["status"] == "done"
    assert not client.get(f"/api/conversations/{c['id']}").json()["archived"]
    assert org(anon, tok, [{"conversation_id": other["id"], "action": "archive"}])["status"] == "refused"
    # Removing it refuses the next call; everything else stays.
    assert edit(client, tok["id"], INTAKE, after["permissions"]).json()["removed"] == ["organize"]
    assert org(anon, tok, [{"conversation_id": c["id"], "action": "archive"}])["status"] == "refused"
    assert not client.get(f"/api/conversations/{c['id']}").json()["archived"]
    assert token_row(client, tok["id"])["permissions"] == before["permissions"]
