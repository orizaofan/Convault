"""Tests for External Collaboration Groups (`kind='external_group'`) and owner-managed
bot lease extension keys (`cvx_...`: day / week / month stacking, gap reactivation,
revocation of unused uses, and deterministic duration reclaim + active lease fencing)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from threading import Event

import pytest

from fastapi.testclient import TestClient

from app import clock
from app.logging_setup import redact
from .conftest import login, make_token, new_conversation, provision_user
from .test_organizations import ok
from .test_recorder import tool

PERMS = ["read", "append_messages", "upload_attachments", "execute_work"]


def test_external_group_lease_extension_keys_and_revocation_reclaim(client, app, settings, anon, monkeypatch):
    t0 = datetime(2026, 12, 12, 0, 0, 0, tzinfo=timezone.utc)
    now_box = [t0]
    monkeypatch.setattr(clock, "now", lambda: now_box[0])

    # 1. Alice registers her personal bot (e.g. Grok Bot)
    personal_conv = new_conversation(client, "Alice Personal")
    bot_tok = make_token(client, "Alice-Grok-Bot", [personal_conv["id"]], permissions=PERMS)
    aid = ok(client.post("/api/agents", json={"token_id": bot_tok["id"]}), 201)["id"]

    # 2. Alice creates an External Collaboration Group and a second group
    grp = ok(
        client.post(
            "/api/spaces",
            json={"name": "家庭与朋友 ShareBot 组", "kind": "external_group", "description": "凭 Key 续期使用"},
        ),
        201,
    )
    assert grp["kind"] == "external_group"
    sid = grp["id"]
    headers = {"X-Convault-Space": str(sid)}
    cid = ok(client.post("/api/conversations", json={"title": "周末旅行规划"}, headers=headers), 201)["id"]

    grp2 = ok(client.post("/api/spaces", json={"name": "另一外部组", "kind": "external_group"}), 201)
    sid2 = grp2["id"]
    ok(client.post(f"/api/spaces/{sid2}/participants", json={"agent_id": aid}), 201)

    # Provision friend (member) and viewer
    provision_user(settings.database_url, "friend_bob", "friend-pass-123")
    provision_user(settings.database_url, "viewer_charlie", "viewer-pass-123")
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "friend_bob", "role": "member"}), 201)
    ok(client.post(f"/api/spaces/{sid}/members", json={"username": "viewer_charlie", "role": "viewer"}), 201)

    bob = login(TestClient(app), username="friend_bob", password="friend-pass-123")
    charlie = login(TestClient(app), username="viewer_charlie", password="viewer-pass-123")

    # 3. Alice joins Grok-Bot into the external group in key-activation mode (starts expired at t0)
    joined = ok(
        client.post(
            f"/api/spaces/{sid}/participants",
            json={"agent_id": aid, "require_key_activation": True},
        ),
        201,
    )
    assert joined["expired"] is True
    proj_tid = joined["token_id"]

    # Visible in participants list as expired so members know they can enter a Key
    plist = ok(bob.get(f"/api/spaces/{sid}/participants"))
    assert plist["space_kind"] == "external_group"
    assert len(plist["items"]) == 1
    assert plist["items"][0]["expired"] is True
    assert plist["items"][0]["accepting_work"] is False

    # While expired, MCP access to the external group fails closed (personal space still works!)
    assert "error" not in tool(anon, bot_tok, "get_conversation", conversation_id=personal_conv["id"])
    assert "error" in tool(anon, bot_tok, "get_conversation", conversation_id=cid)
    # Assigning a task to an expired bot is rejected
    assert (
        bob.post(
            f"/api/conversations/{cid}/work-items",
            headers=headers,
            json={"title": "订机票建议", "instructions": "查一下航班", "executor_token_id": proj_tid},
        ).status_code
        >= 400
    )

    # 4. Non-owners cannot mint/list/revoke Alice's keys
    assert bob.get(f"/api/agents/{aid}/extension-keys").status_code == 404
    assert bob.post(f"/api/agents/{aid}/extension-keys", json={"duration_unit": "day", "duration_value": 3}).status_code == 404

    # Alice mints 3 keys:
    # - k_day: +3 days (scoped to sid, 1 use)
    # - k_week: +2 weeks (any group, 2 uses)
    # - k_other: +1 month (scoped to sid2, 1 use)
    k_day = ok(
        client.post(
            f"/api/agents/{aid}/extension-keys",
            json={"duration_unit": "day", "duration_value": 3, "max_uses": 1, "space_id": sid, "note": "3天体验卡"},
        ),
        201,
    )
    k_week = ok(
        client.post(
            f"/api/agents/{aid}/extension-keys",
            json={"duration_unit": "week", "duration_value": 2, "max_uses": 2, "note": "双周通用卡"},
        ),
        201,
    )
    k_other = ok(
        client.post(
            f"/api/agents/{aid}/extension-keys",
            json={"duration_unit": "month", "duration_value": 1, "max_uses": 1, "space_id": sid2},
        ),
        201,
    )
    assert k_day["secret"].startswith("cvx_")
    assert redact(f"Bearer {k_day['secret']}") == "Bearer cvx_[redacted]"
    assert redact(f"Authorization: Bearer {k_day['secret']}") == "Authorization: Bearer [redacted]"
    assert redact(f"redeem={k_day['secret']}") == "redeem=cvx_[redacted]"

    # Viewer cannot redeem keys; key scoped to sid2 cannot be redeemed in sid
    assert charlie.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_day["secret"]}).status_code == 403
    assert charlie.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": "cvx_" + "a" * 32}).status_code == 403
    assert bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_other["secret"]}).status_code == 400

    # 5. Bob redeems k_day (+3 days) at t0 -> reactivates Grok-Bot until t0 + 3d
    r1 = ok(bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_day["secret"]}))
    assert r1["was_expired"] is True
    assert datetime.fromisoformat(r1["expires_at"]) == t0 + timedelta(days=3)
    # Single-use key is now exhausted
    assert bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_day["secret"]}).status_code == 400

    # Grok-Bot can now access the group conversation and accept tasks!
    assert "error" not in tool(anon, bot_tok, "get_conversation", conversation_id=cid)
    wi = ok(
        bob.post(
            f"/api/conversations/{cid}/work-items",
            headers=headers,
            json={"title": "整理行程单", "instructions": "生成三天行程", "executor_token_id": proj_tid},
        ),
        201,
    )["work_item"]
    claimed = tool(anon, bot_tok, "claim_work_item", work_item_id=wi["work_item_id"], idempotency_key="ext-claim-1")
    assert claimed.get("claimed") is True

    # 6. Advance 1 day (t0 + 1d, still 2d left) and redeem k_week (+2 weeks = 14d) -> stacks to t0 + 17d!
    now_box[0] = t0 + timedelta(days=1)
    r2 = ok(bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_week["secret"]}))
    assert r2["was_expired"] is False
    assert datetime.fromisoformat(r2["expires_at"]) == t0 + timedelta(days=17)

    # 7. Alice first revokes ONLY remaining uses of k_week (reclaim_duration=False)
    ok(client.post(f"/api/agents/{aid}/extension-keys/{k_week['key']['id']}/revoke", json={"reclaim_duration": False}))
    # Remaining 2nd use of k_week is rejected, but existing t0 + 17d expiry stays
    assert bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_week["secret"]}).status_code == 400
    cur_p = ok(bob.get(f"/api/spaces/{sid}/participants"))["items"][0]
    assert datetime.fromisoformat(cur_p["expires_at"]) == t0 + timedelta(days=17)

    # 8. Alice now reclaims k_week's duration (reclaim_duration=True) -> drops from t0 + 17d back to t0 + 3d!
    rev_week = ok(
        client.post(f"/api/agents/{aid}/extension-keys/{k_week['key']['id']}/revoke", json={"reclaim_duration": True})
    )
    assert datetime.fromisoformat(rev_week["affected_spaces"][0]["expires_at"]) == t0 + timedelta(days=3)
    assert rev_week["affected_spaces"][0]["expired"] is False

    # 9. Alice also reclaims k_day's duration at t0 + 1d -> drops back to t0 (<= t0 + 1d), immediately expiring & fencing active run!
    rev_day = ok(
        client.post(f"/api/agents/{aid}/extension-keys/{k_day['key']['id']}/revoke", json={"reclaim_duration": True})
    )
    assert rev_day["affected_spaces"][0]["expired"] is True
    assert "error" in tool(anon, bot_tok, "get_conversation", conversation_id=cid)
    # Submitting result on the fenced run in the expired group is rejected, while personal space remains unaffected
    sub = tool(
        anon,
        bot_tok,
        "submit_work_result",
        run_id=claimed["run_id"],
        summary="Late submission",
        idempotency_key="ext-res-1",
    )
    assert "error" in sub
    assert "error" not in tool(anon, bot_tok, "get_conversation", conversation_id=personal_conv["id"])

    # 10. Gap reactivation: 10 days later (t0 + 11d), Alice mints a +1 month (30d) key and Bob redeems it -> t0 + 41d (no gap penalty!)
    now_box[0] = t0 + timedelta(days=11)
    k_month = ok(
        client.post(
            f"/api/agents/{aid}/extension-keys",
            json={"duration_unit": "month", "duration_value": 1, "max_uses": 1, "space_id": sid},
        ),
        201,
    )
    r3 = ok(bob.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": k_month["secret"]}))
    assert r3["was_expired"] is True
    assert datetime.fromisoformat(r3["expires_at"]) == t0 + timedelta(days=41)
    assert "error" not in tool(anon, bot_tok, "get_conversation", conversation_id=cid)


@pytest.fixture
def group_bot(client, monkeypatch):
    now = [datetime(2026, 12, 12, tzinfo=timezone.utc)]
    monkeypatch.setattr(clock, "now", lambda: now[0])
    personal = new_conversation(client, "Personal")
    token = make_token(client, "Group bot", [personal["id"]], permissions=PERMS)
    aid = ok(client.post("/api/agents", json={"token_id": token["id"]}), 201)["id"]
    sid = ok(client.post("/api/spaces", json={"name": "Group", "kind": "external_group"}), 201)["id"]
    return now, token, aid, sid


def _mint(client, aid, days=7):
    return ok(client.post(f"/api/agents/{aid}/extension-keys", json={
        "duration_unit": "day", "duration_value": days,
    }), 201)


def _redeem(client, sid, key):
    return ok(client.post(f"/api/spaces/{sid}/extension-keys/redeem", json={"key": key["secret"]}))


def _reclaim(client, aid, key):
    return ok(client.post(f"/api/agents/{aid}/extension-keys/{key['key']['id']}/revoke",
                          json={"reclaim_duration": True}))


def test_direct_extension_survives_reclaim_without_absorbing_key_time(client, group_bot):
    now, _, aid, sid = group_bot
    url = f"/api/spaces/{sid}/participants"
    ok(client.post(url, json={"agent_id": aid, "require_key_activation": True}), 201)
    first, second = _mint(client, aid), _mint(client, aid, 2)
    _redeem(client, sid, first)
    now[0] += timedelta(days=2)
    ok(client.patch(f"{url}/{aid}", json={"duration_mode": "extend", "duration_unit": "day", "duration_value": 1}))
    _redeem(client, sid, second)
    # Without the first Key, the owner's grant starts at day 2, not day 0.
    for key, days in [(first, 3), (second, 1)]:
        result = _reclaim(client, aid, key)
        assert len(result["affected_spaces"]) == 1
        grant = ok(client.get(url))["items"][0]
        assert datetime.fromisoformat(grant["expires_at"]) == now[0] + timedelta(days=days)
        assert _reclaim(client, aid, key)["affected_spaces"] == []


def test_explicit_unlimited_and_default_are_distinct(client, group_bot):
    now, _, aid, sid = group_bot
    url = f"/api/spaces/{sid}/participants"
    default = ok(client.post(url, json={"agent_id": aid}), 201)
    assert datetime.fromisoformat(default["expires_at"]) == now[0] + timedelta(days=7)
    for conflict in ({"duration_value": 1}, {"require_key_activation": True}):
        assert client.post(url, json={"agent_id": aid, "unlimited": True, **conflict}).status_code == 400
    unlimited = ok(client.post(url, json={"agent_id": aid, "unlimited": True}), 201)
    assert unlimited["expires_at"] is None
    now[0] += timedelta(days=8)
    assert not ok(client.get(url))["items"][0]["expired"]


@pytest.mark.parametrize("mode", ["expire_now", "reclaim", "natural"])
def test_expired_sharing_requires_new_claim(client, anon, group_bot, mode):
    now, token, aid, sid = group_bot
    headers = {"X-Convault-Space": str(sid)}
    url = f"/api/spaces/{sid}/participants"
    cid = ok(client.post("/api/conversations", json={"title": "Group task"}, headers=headers), 201)["id"]
    grant = ok(client.post(url, json={"agent_id": aid, "require_key_activation": True}), 201)
    key = _mint(client, aid, 1)
    _redeem(client, sid, key)
    item = ok(client.post(f"/api/conversations/{cid}/work-items", headers=headers, json={
        "title": "Work", "instructions": "Check", "executor_token_id": grant["token_id"],
    }), 201)["work_item"]

    def claim(request_id):
        return tool(anon, token, "claim_work_item", work_item_id=item["work_item_id"],
                    idempotency_key=request_id, fenced=mode != "reclaim")

    def heartbeat(run):
        return anon.post(f"/api/work-runs/{run['run_id']}/heartbeat", json={},
                         headers={**headers, "Authorization": "Bearer " + run["lease_token"]})

    old = claim("before-expiry")
    assert old["claimed"]
    if mode == "expire_now":
        ok(client.patch(f"{url}/{aid}", json={"duration_mode": "expire_now"}))
    elif mode == "reclaim":
        _reclaim(client, aid, key)
    else:
        now[0] += timedelta(days=2)
    assert heartbeat(old).status_code in (400, 401, 403)
    _redeem(client, sid, _mint(client, aid))
    assert heartbeat(old).status_code in (400, 401, 403)
    assert "error" in claim("before-expiry")
    assert "error" in tool(anon, token, "submit_work_result", run_id=old["run_id"],
                           summary="Late", idempotency_key="stale-result")
    new = claim("after-expiry")
    assert new["claimed"] and new["run_id"] != old["run_id"]
    assert heartbeat(new).status_code == 200


def test_revoke_serializes_with_inflight_redemption(client, group_bot, monkeypatch):
    from sqlalchemy.orm import Session

    from app.models import Agent
    from app.services import extension_keys

    _, _, aid, sid = group_bot
    owner = ok(client.get("/api/auth/me"))["user_id"]
    ok(client.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid, "require_key_activation": True}), 201)
    key = _mint(client, aid)
    validating, revoking, resume = Event(), Event(), Event()
    source, get = extension_keys.source_token, Session.get

    def pause_after_key_lock(*args, **kwargs):
        validating.set()
        assert resume.wait(15)
        return source(*args, **kwargs)

    def signal_agent_lock_attempt(db, entity, ident, **kwargs):
        if entity is Agent and kwargs.get("with_for_update") and validating.is_set():
            revoking.set()
        return get(db, entity, ident, **kwargs)

    monkeypatch.setattr(extension_keys, "source_token", pause_after_key_lock)
    monkeypatch.setattr(Session, "get", signal_agent_lock_attempt)
    with ThreadPoolExecutor(2) as pool:
        redeem = pool.submit(extension_keys.redeem_extension_key, owner, sid, key["secret"])
        try:
            assert validating.wait(10)
            revoke = pool.submit(extension_keys.revoke_extension_key, owner, aid, key["key"]["id"])
            assert revoking.wait(10)
        finally:
            resume.set()
        assert redeem.result(timeout=20)["ok"]
        result = revoke.result(timeout=20)
    assert result["affected_spaces"][0]["expired"]
    assert result["key"]["use_count"] == 1
    assert result["key"]["reclaimed_at"]



def test_unlimited_requires_explicit_limit_and_cannot_mint_scoped_key(client, group_bot):
    now, _, aid, sid = group_bot
    url = f"/api/spaces/{sid}/participants"
    ok(client.post(url, json={"agent_id": aid, "unlimited": True}), 201)
    participant = f"{url}/{aid}"
    for mode in ("extend", "expire_now"):
        assert client.patch(participant, json={"duration_mode": mode}).status_code == 400
    assert client.post(f"/api/agents/{aid}/extension-keys", json={"space_id": sid}).status_code == 400
    assert ok(client.get(url))["items"][0]["expires_at"] is None
    limit = {"duration_mode": "limit", "duration_unit": "day", "duration_value": 7}
    result = ok(client.patch(participant, json=limit))
    assert datetime.fromisoformat(result["expires_at"]) == now[0] + timedelta(days=7)
    assert client.patch(participant, json=limit).status_code == 400
    restored = ok(client.patch(participant, json={"duration_mode": "unlimited"}))
    assert restored["expires_at"] is None


def test_agent_scoped_redemption_and_stale_management_actions(client, group_bot):
    _, _, aid, sid = group_bot
    base = f"/api/spaces/{sid}"
    initial = ok(client.post(f"{base}/participants", json={"agent_id": aid}), 201)
    key = _mint(client, aid, 3)
    path = f"{base}/extension-keys/redeem"
    assert client.post(path, json={"key": key["secret"], "agent_id": "wrong"}).status_code == 400
    redeemed = ok(client.post(path, json={"key": key["secret"], "agent_id": aid}))
    revoke = f"/api/agents/{aid}/extension-keys/{key['key']['id']}/revoke"
    assert client.post(revoke, json={"expected_use_count": 0, "reclaim_duration": False}).status_code == 400
    for mode in ("expire_now", "unlimited"):
        stale = {"duration_mode": mode, "expected_expires_at": initial["expires_at"]}
        assert client.patch(f"{base}/participants/{aid}", json=stale).status_code == 400
    assert ok(client.get(f"{base}/participants"))["items"][0]["expires_at"] == redeemed["expires_at"]
    stopped = ok(client.post(revoke, json={"expected_use_count": 1, "reclaim_duration": False}))
    assert stopped["key"]["active_redemption_count"] == 1
    reclaimed = ok(client.post(revoke, json={"expected_use_count": 1, "reclaim_duration": True}))
    assert datetime.fromisoformat(reclaimed["affected_spaces"][0]["expires_at"]) == datetime.fromisoformat(
        initial["expires_at"]
    )


def test_retry_redemption_returns_one_receipt(client, app, group_bot):
    now, _, aid, sid = group_bot
    ok(client.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}), 201)
    keys = f"/api/agents/{aid}/extension-keys"
    key = ok(client.post(keys, json={"duration_unit": "day", "duration_value": 3, "max_uses": 2}), 201)
    payload = {"key": key["secret"], "agent_id": aid, "request_id": "same-submit-0001"}
    path = f"/api/spaces/{sid}/extension-keys/redeem"
    other = login(TestClient(app))
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda c: ok(c.post(path, json=payload)), [client, other]))
    assert sum(bool(r.get("replayed")) for r in results) == 1
    assert len({r["expires_at"] for r in results}) == 1
    row, = ok(client.get(keys))["items"]
    assert row["use_count"] == len(row["redemptions"]) == 1
    second = ok(client.post(path, json={**payload, "request_id": "second-submit-0002"}))
    assert datetime.fromisoformat(second["expires_at"]) == now[0] + timedelta(days=13)
    assert ok(client.post(path, json=payload))["replayed"]
    _reclaim(client, aid, key)
    assert client.post(path, json=payload).status_code == 400
    assert ok(client.get(keys))["items"][0]["use_count"] == 2


def test_key_history_keeps_old_actions_visible_and_pageable(client, group_bot):
    from app.db import control_session
    from app.models import AgentExtensionKey

    now, _, aid, sid = group_bot
    ok(client.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}), 201)
    url = f"/api/agents/{aid}/extension-keys"
    used, unused = _mint(client, aid), _mint(client, aid)
    _redeem(client, sid, used)
    with control_session() as db:
        source = db.get(AgentExtensionKey, used["key"]["id"])
        for i in range(105):
            db.add(AgentExtensionKey(owner_user_id=source.owner_user_id, agent_id=aid, key_hash=f"fixture-{i}",
                                      key_prefix="fixture", duration_unit="day", duration_value=1, duration_seconds=86400,
                                      max_uses=1, use_count=0, revoked_at=now[0], created_at=now[0]+timedelta(seconds=1)))
    page = ok(client.get(url))
    assert {k["id"] for k in page["items"][:2]} == {used["key"]["id"], unused["key"]["id"]}
    rest = ok(client.get(url, params={"cursor": page["next_cursor"]}))
    assert not rest["next_cursor"]
    assert len({k["id"] for k in page["items"] + rest["items"]}) == 107
    assert _reclaim(client, aid, used)["key"]["active_redemption_count"] == 0
    assert _reclaim(client, aid, unused)["key"]["state"] == "revoked"
