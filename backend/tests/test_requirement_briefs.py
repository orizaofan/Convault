"""Tests for multi-message Requirement Briefs (`services/requirements.py` & `routes_requirements.py`):
  * Steward / Project Executor MCP draft synthesis (`submit_requirement_brief_draft`),
  * Multi-collaborator confirmation & evidence fingerprint mismatch protection,
  * Auto-lock, auto-pin, anti-tamper protection (requiring explicit `bump_version` -> `v2`),
  * 1-click task dispatch linkage (`dispatched_work_item_ids`).
"""

from __future__ import annotations


def _csrf(c) -> dict[str, str]:
    tok = c.cookies.get("cv_csrf") or ""
    return {"X-CSRF-Token": tok}


def test_shared_space_multi_message_brief_synthesis_confirm_bump_and_dispatch(app, client, settings, anon):
    """End-to-end flow in a Shared Project Space with 2 human collaborators + 1 project executor agent."""
    from .conftest import ADMIN_PASSWORD, provision_user
    from fastapi.testclient import TestClient

    # Login admin (user 1) and provision teammate bob (user 2)
    r = client.post("/api/auth/login", json={"username": "admin", "password": ADMIN_PASSWORD})
    assert r.status_code == 200
    bob_info = provision_user(settings.database_url, "bob", "bob-strong-pass-123")

    # Create a shared project space and add bob as a writable member
    sp = client.post("/api/spaces", json={"name": "研发协作空间", "description": ""}, headers=_csrf(client))
    assert sp.status_code in (200, 201)
    space_id = sp.json()["id"]
    space_hdr = {**_csrf(client), "X-Convault-Space": str(space_id)}

    add_m = client.post(
        f"/api/spaces/{space_id}/members",
        json={"username": "bob", "role": "member"},
        headers=space_hdr,
    )
    assert add_m.status_code in (200, 201)

    # Create a project agent token (executor) and a conversation with 3 back-and-forth messages
    tok_res = client.post(
        "/api/tokens",
        json={"name": "Project Steward Bot", "expires_in_days": 30},
        headers=space_hdr,
    )
    assert tok_res.status_code == 201
    agent_token_id = tok_res.json()["id"]
    raw_agent_token = tok_res.json()["token"]

    conv_res = client.post("/api/conversations", json={"title": "导出架构讨论"}, headers=space_hdr)
    assert conv_res.status_code == 201
    cid = conv_res.json()["id"]

    m1 = client.post(
        f"/api/conversations/{cid}/messages",
        json={"text": "初版想法：导出直接写本地目录并同步成 PDF", "client_message_id": "m1"},
        headers=space_hdr,
    ).json()
    m2 = client.post(
        f"/api/conversations/{cid}/messages",
        json={"text": "调整：PDF 不要了，持久化统一默认走 MinIO，并支持 Range 分片下载", "client_message_id": "m2"},
        headers=space_hdr,
    ).json()
    m3 = client.post(
        f"/api/conversations/{cid}/messages",
        json={"text": "另外初始化向导里允许切换外部 S3 或本地磁盘", "client_message_id": "m3"},
        headers=space_hdr,
    ).json()

    # Check candidates endpoint lists our Project Steward Bot and both human members
    cands = client.get(f"/api/conversations/{cid}/requirement-briefs/candidates", headers=space_hdr)
    assert cands.status_code == 200
    cdata = cands.json()
    assert any(s["token_id"] == agent_token_id for s in cdata["summarizers"])
    assert {h["name"] for h in cdata["human_reviewers"]} == {"admin", "bob"}

    # Step 1: Admin requests agent synthesis of [m1, m2, m3] with bob + admin as confirmers
    brief_res = client.post(
        f"/api/conversations/{cid}/requirement-briefs",
        json={
            "client_message_id": "brief-create-1",
            "source_message_ids": [m1["id"], m2["id"], m3["id"]],
            "summarizer_token_id": agent_token_id,
            "hint": "以最新讨论的 MinIO 为准，剔除作废的 PDF 导出",
            "reviewers": [
                {"kind": "user", "user_id": 1},
                {"kind": "user", "user_id": bob_info["id"]},
            ],
            "auto_pin": True,
            "auto_publish": False,
        },
        headers=space_hdr,
    )
    assert brief_res.status_code == 201
    brief_msg = brief_res.json()
    assert brief_msg["requirement_brief"]["status"] == "drafting"

    # Exercise the real MCP route and token scope instead of constructing an invalid Principal.
    from .test_recorder import tool
    pending = tool(anon, tok_res.json(), "list_my_work")
    assert brief_msg["id"] in str(pending)
    draft_out = tool(anon, tok_res.json(), "submit_requirement_brief_draft",
        message_id=brief_msg["id"],
        request_id=brief_msg["requirement_brief"]["summarizer"]["request_id"],
        title="持久化存储接入 MinIO 要求单",
        objective="支持 MinIO，并兼容外部 S3 与本地磁盘。",
        requirements=["实现 MinioBlobStore 并支持 HTTP Range 与 HEAD", "支持切换外部 S3 或本地磁盘"],
        exclusions=["已作废：不生成 PDF 同步导出"],
        deliverables=["通过存储层单元测试与部署向导测试"])
    assert draft_out.get("status") == "draft", draft_out

    # Step 3: Admin publishes the draft to collaborators
    pub_res = client.put(
        f"/api/messages/{brief_msg['id']}/requirement-brief",
        json={"publish": True, "bump_version": False},
        headers=space_hdr,
    )
    assert pub_res.status_code == 200
    pub_msg = pub_res.json()
    assert pub_msg["requirement_brief"]["status"] == "pending_confirmation"
    ev_v1 = pub_msg["requirement_brief"]["evidence"]
    assert ev_v1 and len(ev_v1) == 64

    # Free-text edit via /api/messages/{id} is refused (anti-tamper)
    tamper = client.patch(
        f"/api/messages/{brief_msg['id']}",
        json={"text": "偷偷篡改", "base_revision": pub_msg["text_revision"]},
        headers=space_hdr,
    )
    assert tamper.status_code == 400

    # In-place update without bump_version is also refused once published
    in_place = client.put(
        f"/api/messages/{brief_msg['id']}/requirement-brief",
        json={"title": "偷偷改标题", "publish": True, "bump_version": False},
        headers=space_hdr,
    )
    assert in_place.status_code == 400

    # Step 4: Bob logs in and requests an adjustment first, then confirms v2
    with TestClient(app) as bob_client:
        assert bob_client.post("/api/auth/login", json={"username": "bob", "password": "bob-strong-pass-123"}).status_code == 200
        bob_hdr = {**_csrf(bob_client), "X-Convault-Space": str(space_id)}

        # Stale evidence is rejected
        stale_try = bob_client.post(
            f"/api/messages/{brief_msg['id']}/requirement-brief/respond",
            json={"decision": "confirmed", "expected_evidence": "0" * 64},
            headers=bob_hdr,
        )
        assert stale_try.status_code == 400

        # Bob requests a change on v1
        chg = bob_client.post(
            f"/api/messages/{brief_msg['id']}/requirement-brief/respond",
            json={
                "decision": "changes_requested",
                "expected_evidence": ev_v1,
                "note": "请补充 backup.sh / restore.sh 跨存储恢复支持",
            },
            headers=bob_hdr,
        )
        assert chg.status_code == 200
        assert chg.json()["requirement_brief"]["status"] == "changes_requested"

        # Admin upgrades to v2 incorporating Bob's feedback
        v2_res = client.put(
            f"/api/messages/{brief_msg['id']}/requirement-brief",
            json={
                "requirements": [
                    "实现 MinioBlobStore 并支持 HTTP Range 与 HEAD",
                    "setup.sh 部署向导默认优选内置 MinIO，支持切换外部 S3 或本地磁盘",
                    "backup.sh 与 restore.sh 支持 MinIO 与本地跨存储备份恢复",
                ],
                "publish": True,
                "bump_version": True,
            },
            headers=space_hdr,
        )
        assert v2_res.status_code == 200
        v2_msg = v2_res.json()
        assert v2_msg["requirement_brief"]["version"] == 2
        assert v2_msg["requirement_brief"]["status"] == "pending_confirmation"
        assert len(v2_msg["requirement_brief"]["history"]) == 1
        ev_v2 = v2_msg["requirement_brief"]["evidence"]
        assert ev_v2 != ev_v1

        # Admin confirms v2 -> still pending_confirmation (1/2)
        c1 = client.post(
            f"/api/messages/{brief_msg['id']}/requirement-brief/respond",
            json={"decision": "confirmed", "expected_evidence": ev_v2},
            headers=space_hdr,
        )
        assert c1.status_code == 200
        assert c1.json()["requirement_brief"]["status"] == "pending_confirmation"

        # Bob confirms v2 -> all 2/2 confirmed -> transitions to `locked` and auto-pins!
        c2 = bob_client.post(
            f"/api/messages/{brief_msg['id']}/requirement-brief/respond",
            json={"decision": "confirmed", "expected_evidence": ev_v2},
            headers=bob_hdr,
        )
        assert c2.status_code == 200
        locked_msg = c2.json()
        assert locked_msg["requirement_brief"]["status"] == "locked"
        assert locked_msg["pinned"] is True

    # Step 5: Dispatch a WorkItem citing the locked Requirement Brief message -> auto-records link on brief card!
    w_res = client.post(
        f"/api/conversations/{cid}/work-items",
        json={
            "client_message_id": "dispatch-from-brief-1",
            "title": "持久化存储接入 MinIO (v2)",
            "instructions": "严格按已锁定的要求单执行",
            "material_ids": [brief_msg["id"]],
            "requirement_evidence": {brief_msg["id"]: ev_v2},
            "executor_token_id": agent_token_id,
        },
        headers=space_hdr,
    )
    assert w_res.status_code == 201
    wid = w_res.json()["work_item"]["work_item_id"]

    msgs = client.get(f"/api/conversations/{cid}/messages", headers=space_hdr).json()["items"]
    refreshed_brief = next(x for x in msgs if x["id"] == brief_msg["id"])["requirement_brief"]
    assert wid in refreshed_brief["dispatched_work_item_ids"]
