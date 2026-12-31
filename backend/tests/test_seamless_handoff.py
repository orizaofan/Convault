"""Seamless cross-device handoff: lightweight Git coordinates + graceful device switch (`handoff_request`)."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone

from app import clock as clock_mod

from .conftest import make_token, new_conversation
from .test_recorder import tool

EXECUTOR = ["read", "append_messages", "upload_attachments", "execute_work"]


def test_git_coordinates_and_graceful_device_switch_on_release(client, anon):
    conv = new_conversation(client, "多端无缝接力")
    cid = conv["id"]
    laptop = make_token(client, "MacBook Pro", [], permissions=EXECUTOR)
    desktop = make_token(client, "办公室工作站", [], permissions=EXECUTOR)

    created = client.post(
        f"/api/conversations/{cid}/work-items",
        json={
            "title": "重构支付对账模块",
            "instructions": "先完成核心状态机单测，再补齐前端对账视图。",
            "executor_token_id": laptop["id"],
        },
    )
    assert created.status_code == 201, created.text
    wid = created.json()["work_item"]["work_item_id"]

    # 1. Laptop claims the task with fenced lease_token.
    claimed = tool(anon, laptop, "claim_work_item", work_item_id=wid, idempotency_key="cl-lap-1", fenced=True)
    assert claimed["claimed"] is True
    run1 = claimed["run_id"]
    lease1 = claimed["lease_token"]

    # Embedded credentials or non-hex commit SHAs in git coordinates are rejected.
    bad_cred = tool(
        anon,
        laptop,
        "write_handoff_note",
        run_id=run1,
        lease_token=lease1,
        git={"repo": "https://user:secret_pat@github.com/acme/pay.git", "branch": "feat/reconcile"},
    )
    assert "credentials" in bad_cred.get("error", "")

    bad_sha = tool(
        anon,
        laptop,
        "write_handoff_note",
        run_id=run1,
        lease_token=lease1,
        git={"repo": "acme/pay", "commit": "not-a-hex-sha!!"},
    )
    assert "hexadecimal" in bad_sha.get("error", "")

    # 2. User switches devices gracefully from Web UI (`通知交接并改派`).
    sw = client.post(
        f"/api/work-items/{wid}/handoff-request",
        json={"executor_token_id": desktop["id"], "grace_seconds": 120},
    )
    assert sw.status_code == 200, sw.text
    assert sw.json()["switched_immediately"] is False
    assert sw.json()["work_item"]["handoff_request"]["to_token_id"] == desktop["id"]

    # While Laptop is wrapping up inside the grace window, Desktop sees the item in `waiting` (not prematurely offered).
    desk_poll_early = tool(anon, desktop, "list_my_work")
    assert desk_poll_early["items"] == []
    assert any(x["work_item_id"] == wid for x in desk_poll_early.get("waiting", []))

    # 3. Laptop receives `handoff_requested` on both MCP `report_work_progress` and HTTP `/heartbeat`.
    prog = tool(anon, laptop, "report_work_progress", run_id=run1, lease_token=lease1, note="单测已跑通，准备推送分支")
    assert prog["handoff_requested"]["to_executor"] == "办公室工作站"

    hb = anon.post(
        f"/api/work-runs/{run1}/heartbeat",
        headers={"Authorization": f"Bearer {lease1}"},
        json={"lease_seconds": 600},
    )
    assert hb.status_code == 200, hb.text
    assert hb.json()["handoff_requested"]["to_executor"] == "办公室工作站"

    # 4. Laptop pushes to GitHub and calls `release_work_item(git={...})` -> automatically switches to Desktop!
    rel = tool(
        anon,
        laptop,
        "release_work_item",
        run_id=run1,
        idempotency_key="rel-lap-1",
        lease_token=lease1,
        reason="switching to office workstation",
        note="核心状态机与 14 个单测已推到远程分支",
        next_step="检出 feat/reconcile 分支继续实现前端对账表格",
        git={
            "repo": "acme/pay",
            "branch": "feat/reconcile",
            "commit": "8f4e2c19a0b3",
            "pr_url": "https://github.com/acme/pay/pull/42",
        },
    )
    assert rel["released"] is True
    assert rel["work_item"]["status"] == "pending"
    assert rel["work_item"]["executor"]["token_id"] == desktop["id"]
    assert rel["work_item"]["handoff_request"] is None

    # 5. Desktop immediately sees the task in `list_my_work`, claims it, and receives the exact Git coordinates.
    desk_poll = tool(anon, desktop, "list_my_work")
    assert [x["work_item_id"] for x in desk_poll["items"]] == [wid]

    claimed2 = tool(anon, desktop, "claim_work_item", work_item_id=wid, idempotency_key="cl-desk-1", fenced=True)
    assert claimed2["claimed"] is True
    assert claimed2["attempt"] == 2
    hn = claimed2["context"]["resume"]["handoff_note"]
    assert hn["current"] is True
    assert hn["git"] == {
        "repo": "acme/pay",
        "branch": "feat/reconcile",
        "commit": "8f4e2c19a0b3",
        "pr_url": "https://github.com/acme/pay/pull/42",
    }
    assert hn["next_step"] == "检出 feat/reconcile 分支继续实现前端对账表格"


def test_graceful_device_switch_deadline_fallback_fences_sleeping_laptop(client, anon, monkeypatch):
    conv = new_conversation(client, "合盖离线兜底")
    cid = conv["id"]
    laptop = make_token(client, "合盖笔记本", [], permissions=EXECUTOR)
    desktop = make_token(client, "家里台式机", [], permissions=EXECUTOR)

    wid = client.post(
        f"/api/conversations/{cid}/work-items",
        json={"title": "离线换机测试", "instructions": "处理报表", "executor_token_id": laptop["id"]},
    ).json()["work_item"]["work_item_id"]

    t0 = clock_mod.now()
    monkeypatch.setattr(clock_mod, "now", lambda: t0)

    cl1 = tool(anon, laptop, "claim_work_item", work_item_id=wid, idempotency_key="cl-sleep-1", fenced=True)
    run1, lease1 = cl1["run_id"], cl1["lease_token"]

    sw = client.post(
        f"/api/work-items/{wid}/handoff-request",
        json={"executor_token_id": desktop["id"], "grace_seconds": 60},
    )
    assert sw.status_code == 200
    assert sw.json()["switched_immediately"] is False

    version = sw.json()["work_item"]["updated_at"]
    early = tool(anon, desktop, "claim_work_item", work_item_id=wid, expected_updated_at=version,
                 idempotency_key="cl-desk-early", fenced=True)
    assert early["reassess"] and not early["claimed"]

    # Advance past the 60s grace deadline while Laptop's lid is shut (no release_work_item called).
    monkeypatch.setattr(clock_mod, "now", lambda: t0 + timedelta(seconds=65))

    # Desktop sees it offered in list_my_work (read-only) and can claim it immediately!
    desk_poll = tool(anon, desktop, "list_my_work")
    assert [x["work_item_id"] for x in desk_poll["items"]] == [wid]

    offer = desk_poll["items"][0]
    assessment = tool(anon, desktop, "assess_work_item", work_item_id=wid)
    assert assessment["status"] == assessment["focus"]["status"] == offer["status"] == "pending"
    assert assessment["focus"]["run_id"] is None
    assert assessment["work_item"]["executor"]["token_id"] == desktop["id"]
    assert assessment["focus"]["updated_at"] == offer["updated_at"]
    assert assessment["work_item"]["handoff_request"] is None
    args = dict(offer["claim_work_item_args"], fenced=True)
    stale = tool(anon, desktop, "claim_work_item", **args, expected_updated_at=(t0 - timedelta(seconds=1)).isoformat())
    assert stale["reassess"] and not stale["claimed"]
    old = tool(anon, laptop, "claim_work_item", **args, expected_updated_at=version)
    assert old["reassess"] and not old["claimed"]
    assert tool(anon, desktop, "list_my_work")["items"][0]["updated_at"] == offer["updated_at"]
    # Older servers may have issued this same version in the database's local timezone.
    assert offer["updated_at"].endswith("Z")
    issued = datetime.fromisoformat(offer["updated_at"])
    args["expected_updated_at"] = issued.astimezone(timezone(timedelta(hours=8))).isoformat()
    cl2 = tool(anon, desktop, "claim_work_item", **args)
    assert cl2["claimed"] is True
    assert cl2["attempt"] == 2
    assert cl2["previous_attempt"]["status"] == "superseded"
    assert tool(anon, desktop, "claim_work_item", **args)["run_id"] == cl2["run_id"]

    # Hours later, Laptop opens its lid and tries to heartbeat or submit on run1 -> fenced out, nothing saved.
    late_prog = tool(anon, laptop, "report_work_progress", run_id=run1, lease_token=lease1, note="迟到的心跳")
    assert "no longer current" in late_prog.get("error", "")
    late_sub = tool(
        anon,
        laptop,
        "submit_work_result",
        run_id=run1,
        lease_token=lease1,
        summary="迟到的提交",
        idempotency_key="sub-late-1",
    )
    assert "no longer current" in late_sub.get("error", "")


def test_multihop_release_preserves_prior_handoff_facts_and_decisions(client, anon):
    cid = new_conversation(client, "Multi-hop Handoff")["id"]
    perms = ["read", "append_messages", "upload_attachments", "execute_work"]
    dev_a = make_token(client, "Device A", [cid], permissions=perms)
    dev_b = make_token(client, "Device B", [cid], permissions=perms)
    dev_c = make_token(client, "Device C", [cid], permissions=perms)

    created = client.post(
        f"/api/conversations/{cid}/work-items",
        json={"title": "Refactor auth", "instructions": "Keep session tokens stateless", "executor_token_id": dev_a["id"]},
    ).json()
    wid = created["work_item"]["work_item_id"]
    instr_msg_id = created["instructions"][0]["message_id"]

    cl_a = tool(anon, dev_a, "claim_work_item", work_item_id=wid, idempotency_key="multihop-hop-a", fenced=True)
    note_a = tool(
        anon,
        dev_a,
        "write_handoff_note",
        run_id=cl_a["run_id"],
        lease_token=cl_a["lease_token"],
        facts=[{"text": "Initial specification recorded", "sources": [instr_msg_id]}],
        decisions=[{"text": "Keep session tokens stateless", "sources": [instr_msg_id]}],
        git={"repo": "acme/auth", "branch": "feat/stateless", "commit": "1111111"},
    )
    assert note_a["saved"] is True

    sw_ab = client.post(f"/api/work-items/{wid}/handoff-request", json={"executor_token_id": dev_b["id"], "grace_seconds": 120})
    assert sw_ab.status_code == 200
    assert tool(anon, dev_a, "release_work_item", run_id=cl_a["run_id"], lease_token=cl_a["lease_token"], idempotency_key="multihop-rel-a")["released"] is True

    cl_b = tool(anon, dev_b, "claim_work_item", work_item_id=wid, idempotency_key="multihop-hop-b", fenced=True)
    sw_bc = client.post(f"/api/work-items/{wid}/handoff-request", json={"executor_token_id": dev_c["id"], "grace_seconds": 120})
    assert sw_bc.status_code == 200
    rel_b = tool(
        anon,
        dev_b,
        "release_work_item",
        run_id=cl_b["run_id"],
        lease_token=cl_b["lease_token"],
        idempotency_key="multihop-rel-b",
        note="Middleware wired; tests left",
        git={"repo": "acme/auth", "branch": "feat/stateless", "commit": "2222222"},
    )
    assert rel_b["released"] is True

    cl_c = tool(anon, dev_c, "claim_work_item", work_item_id=wid, idempotency_key="multihop-hop-c", fenced=True)
    hn = cl_c["context"]["resume"]["handoff_note"]
    assert hn["current"] is True
    assert hn["git"]["commit"] == "2222222"
    assert [f["text"] for f in hn["facts"]] == ["Initial specification recorded"]
    assert [d["text"] for d in hn["decisions"]] == ["Keep session tokens stateless"]
    assert [s["text"] for s in hn["suggestions"]] == ["Middleware wired; tests left"]


def test_later_release_without_git_marks_inherited_commit_stale(client, anon):
    cid = new_conversation(client, "Stale git")["id"]
    dev_a = make_token(client, "Device A2", [cid], permissions=EXECUTOR)
    dev_b = make_token(client, "Device B2", [cid], permissions=EXECUTOR)
    created = client.post(f"/api/conversations/{cid}/work-items",
                          json={"title": "Port module", "instructions": "Port it", "executor_token_id": dev_a["id"]}).json()
    wid = created["work_item"]["work_item_id"]
    cl_a = tool(anon, dev_a, "claim_work_item", work_item_id=wid, idempotency_key="stale-git-a", fenced=True)
    assert cl_a.get("claimed"), cl_a
    assert tool(anon, dev_a, "write_handoff_note", run_id=cl_a["run_id"], lease_token=cl_a["lease_token"],
                suggestions=[{"text": "half done"}], git={"repo": "acme/x", "commit": "aaaaaaa"})["saved"] is True
    assert client.post(f"/api/work-items/{wid}/continue", json={"executor_token_id": dev_b["id"]}).status_code == 200
    cl_b = tool(anon, dev_b, "claim_work_item", work_item_id=wid, idempotency_key="stale-git-b", fenced=True)
    assert cl_b.get("claimed"), cl_b
    assert tool(anon, dev_b, "release_work_item", run_id=cl_b["run_id"], lease_token=cl_b["lease_token"],
                idempotency_key="sg-rel-b", note="pushed more, forgot coordinates")["released"] is True
    note = client.get(f"/api/work-items/{wid}").json()["resume"]["handoff_note"]
    assert note["git"]["commit"] == "aaaaaaa"
    assert note["current"] is False
    assert any("without git coordinates" in r for r in note["out_of_date_because"])
