"""Agents answering each other: replies, delivery receipts, who is behind an agent, refused arguments."""
import base64

import pytest

from app.db import session_scope
from app.services import webhooks
from app.services.attention import MAX_AGENT_WAKE_HOPS

from .conftest import make_token, new_conversation, provision_user, send
from .test_agent_collaboration import PERMS, setup
from .test_organizations import ok
from .test_recorder import tool
from .test_spaces import _login_user


def note(anon, tok, cid, text, key, **kw):
    return tool(anon, tok, "append_message", conversation_id=cid, text=text, idempotency_key="messaging-" + key, **kw)


def hook(settings, tok, events=("attention",)):
    cfg = settings.model_copy(update={"webhook_allow_private": True})
    with session_scope() as db:
        webhooks.configure_webhook(db, cfg, tok["id"], url="http://127.0.0.1:9999/hook", events=list(events),
                                   secret="whsec_" + base64.b64encode(b"m" * 32).decode(), auth_mode="standard_webhooks")


@pytest.fixture
def pair(client):
    cid = new_conversation(client, "展会文案")["id"]
    return cid, make_token(client, "策划", [cid], permissions=PERMS), make_token(client, "文案", [cid], permissions=PERMS)


def test_reply_and_references(client, anon, pair):
    cid, a, b = pair
    outside = send(client, new_conversation(client, "别的会话")["id"], "不可引用")["id"]
    brief = send(client, cid, "预算 8 万")["id"]
    asked = note(anon, a, cid, "用哪版标语？", "ask")["message_id"]
    kw = {"reply_to_message_id": asked, "reference_message_ids": [brief, asked, brief]}
    saved = note(anon, b, cid, "用第二版", "answer", **kw)
    assert saved["reply_to_message_id"] == asked
    assert saved["notified"] == [{"token_id": a["id"], "name": "策划", "via": "reply", "wake": "not_requested"}]
    again = note(anon, b, cid, "用第二版", "answer", **kw)
    assert again["replayed"] and again["message_id"] == saved["message_id"] and again["notified"] == saved["notified"]
    assert "already used" in note(anon, b, cid, "用第二版", "answer")["error"]
    row = tool(anon, a, "get_messages", conversation_id=cid)["items"][-1]
    assert [q["message_id"] for q in row["quoted"]] == [asked, brief]
    entry, = tool(anon, a, "list_agent_inbox")["items"]
    assert entry["from"]["name"] == "文案" and entry["excerpt"] == "用第二版" and entry["reply_to_message_id"] == asked
    for bad in ({"reply_to_message_id": outside}, {"reference_message_ids": [brief]}):
        assert "error" in note(anon, b, cid, "不应保存", "bad" + str(len(bad)) + next(iter(bad)), **bad)
    assert len(tool(anon, a, "get_messages", conversation_id=cid)["items"]) == 3
    # Answering a person, or oneself, notifies no agent.
    assert "notified" not in note(anon, b, cid, "收到", "person", reply_to_message_id=brief)
    assert "notified" not in note(anon, b, cid, "补充", "self", reply_to_message_id=saved["message_id"])


def test_receipt_says_whether_a_mention_wakes(client, anon, pair, settings):
    cid, a, b = pair
    first = note(anon, a, cid, "在吗", "off", mention_token_ids=[b["id"]])
    assert first["notified"][0]["wake"] == "not_configured" and "not_configured" in first["delivery_note"]
    hook(settings, a)
    hook(settings, b)
    send(client, cid, "继续")
    states = []
    for turn in range(MAX_AGENT_WAKE_HOPS + 1):
        sender, target = (a, b) if turn % 2 == 0 else (b, a)
        r = note(anon, sender, cid, f"第 {turn} 条", f"turn-{turn}", mention_token_ids=[target["id"]])
        states.append(r["notified"][0]["wake"])
    assert states == ["queued"] * MAX_AGENT_WAKE_HOPS + ["paused"]
    assert "until a person posts" in r["delivery_note"]
    send(client, cid, "人来了")
    resumed = note(anon, a, cid, "继续", "resumed", mention_token_ids=[b["id"]])
    assert resumed["notified"][0]["wake"] == "queued" and "delivery_note" not in resumed
    # The owner turned mentions off for this webhook: say so instead of claiming a wake-up.
    hook(settings, b, events=("work_assigned",))
    assert note(anon, a, cid, "再问", "muted", mention_token_ids=[b["id"]])["notified"][0]["wake"] == "not_configured"


def test_owner_role_and_presence_across_people(app, client, anon, settings):
    mine, aid, sid, cid, _, grant = setup(client)
    provision_user(settings.database_url, "li", "member-pass-1234")
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "li"}), 201)
    ok(client.patch(f"/api/spaces/{sid}/participants/{aid}", json={"policy": {"workspace_role": "核对预算"}}))
    with _login_user(app, "li") as li:
        theirs = make_token(li, "文案", [], permissions=PERMS)
        bid = ok(li.post("/api/agents", json={"token_id": theirs["id"]}), 201)["id"]
        shadow = ok(li.post(f"/api/spaces/{sid}/participants", json={"agent_id": bid}), 201)["token_id"]
        peers = {p["token_id"]: p for p in tool(anon, mine, "list_conversation_agents", conversation_id=cid)["items"]}
        me, other = peers[grant["token_id"]], peers[shadow]
        assert me["you"] and me["owner"]["username"] == "admin" and me["role"] == "核对预算" and me["presence"] == "connected"
        assert not other["you"] and other["owner"]["username"] == "li" and "role" not in other
        assert other["presence"] == "never" and other["last_seen_at"] is None and other["can_wake"] is False
        note(anon, mine, cid, "请看\n预算 " + "很长" * 100, "hello", mention_token_ids=[shadow])
        entry, = tool(anon, theirs, "list_agent_inbox")["items"]
        assert entry["from"] == {"kind": "agent", "token_id": grant["token_id"], "name": "Owner bot",
                                 "owner": {"username": "admin", "user_id": 1}, "role": "核对预算"}
        assert entry["excerpt"].startswith("请看 预算") and len(entry["excerpt"]) == 120
        page = tool(anon, theirs, "get_messages", conversation_id=cid)
        assert page["agents"] == {grant["token_id"]: {k: entry["from"][k] for k in ("name", "owner", "role")}}


def test_owner_is_left_out_when_unknown(client, anon, pair):
    """A guest that joined a personal conversation by link is not the workspace owner's agent."""
    cid, a, _ = pair
    from app.models import ApiToken
    with session_scope() as db:
        db.get(ApiToken, a["id"]).invitation_id = "inv_guest"
    peers = {p["name"]: p for p in tool(anon, a, "list_conversation_agents", conversation_id=cid)["items"]}
    assert "owner" not in peers["策划"] and peers["文案"]["owner"]["username"] == "admin"


def test_unknown_arguments_are_refused(client, anon, pair):
    cid, a, _ = pair
    r = note(anon, a, cid, "不应保存", "typo", reply_to="msg_x")
    assert '"reply_to"' in r["error"] and "Nothing was done" in r["error"] and "reply_to_message_id" in r["error"]
    assert "limt" in tool(anon, a, "get_messages", conversation_id=cid, limt=1)["error"]
    assert tool(anon, a, "get_messages", conversation_id=cid)["items"] == []
