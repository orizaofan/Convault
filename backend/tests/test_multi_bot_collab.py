"""End-to-end multi-bot collaboration matrix mirroring the real production roster:

- grok_bot (coordinator: manage_work + recorder, all_but_private)
- codex (executor #1: execute_work + recorder, all_but_private)
- qlin (executor #2: execute_work + recorder, scoped initially to NO conversations to prove task-grant inheritance)
- clerk / 书记员 (steward + organizer + coordinator + executor, all_but_private)
- guest_bot (external participant joining strictly via invitation)
"""

from __future__ import annotations

import hashlib

from .conftest import make_token, new_conversation
from .test_capacity import status as make_exec_status
from .test_invitations import _call
from .test_recorder import tool, upload_file
from .test_security import LIST, mcp_post
from .test_steward import configure as configure_steward

GROK_PERMS = ["read", "export", "create_conversations", "append_messages", "upload_attachments", "manage_work"]
EXEC_PERMS = ["read", "export", "create_conversations", "append_messages", "upload_attachments", "execute_work"]
CLERK_PERMS = [*GROK_PERMS, "execute_work", "organize"]


def _listed(anon, tok) -> set[str]:
    r = mcp_post(anon, LIST, tok["token"])
    assert r.status_code == 200, r.text
    return {t["name"] for t in r.json()["result"]["tools"]}


def test_four_bot_full_lifecycle_handoff_sync_and_revisions(client, anon):
    grok = make_token(client, "grok-coord", [], scope="all_but_private", permissions=GROK_PERMS)
    codex = make_token(client, "codex-exec", [], scope="all_but_private", permissions=EXEC_PERMS)
    # qlin has NO initial conversation access — task assignment must grant it cleanly
    qlin = make_token(client, "qlin-exec", [], permissions=EXEC_PERMS)
    clerk = make_token(client, "书记员-test", [], scope="all_but_private", permissions=CLERK_PERMS)

    # 1. Verify MCP tools/list reflects exact role boundaries across all 4 bots
    grok_tools = _listed(anon, grok)
    codex_tools = _listed(anon, codex)
    clerk_tools = _listed(anon, clerk)
    assert "create_work_item" in grok_tools and "claim_work_item" not in grok_tools
    assert "claim_work_item" in codex_tools and "create_work_item" not in codex_tools
    assert {"create_work_item", "claim_work_item", "organize_conversations", "sync_conversation"} <= clerk_tools

    # 2. Coordinator (grok) creates conversation, uploads spec, and assigns task to codex
    created = tool(
        anon,
        grok,
        "create_conversation",
        title="多Bot协同验收-全链路",
        description="Grok 派单 -> Codex 首轮 -> 问答 -> Qlin 二轮修订",
        idempotency_key="mb-conv-0001",
    )
    assert created.get("saved") is True, created
    cid = created["conversation_id"]

    spec_up, _ = upload_file(anon, grok, cid, "spec.md", b"# Spec\nBuild helper v1\n", "mb-up-spec-0001")
    msg_spec = tool(
        anon,
        grok,
        "append_message",
        conversation_id=cid,
        text="附上需求文档 spec.md",
        attachment_upload_ids=[spec_up],
        idempotency_key="mb-msg-spec-0001",
    )
    assert msg_spec.get("saved") is True, msg_spec
    spec_msg_id = msg_spec["message_id"]
    msgs = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    spec_att_id = msgs[0]["attachments"][0]["id"]

    wi = tool(
        anon,
        grok,
        "create_work_item",
        conversation_id=cid,
        title="实现脚本并迭代两轮",
        instructions="根据 spec.md 实现脚本，有疑问先提问。",
        material_ids=[spec_msg_id, spec_att_id],
        executor="codex-exec",
        idempotency_key="mb-wi-0001",
    )
    assert wi.get("saved") is True, wi
    wid = wi["work_item"]["work_item_id"]

    # qlin still cannot see this conversation before being assigned
    assert "error" in tool(anon, qlin, "get_conversation", conversation_id=cid)

    # 3. Codex reports capacity, polls list_my_work, assesses, claims, syncs incrementally, asks question
    rep = tool(anon, codex, "report_executor_status", status=make_exec_status(["text", "python"], max_concurrent=2, host_slots=2))
    assert rep.get("saved") is True, rep

    mine = tool(anon, codex, "list_my_work")
    assert any(x["work_item_id"] == wid for x in mine["items"]), mine
    assess = tool(anon, codex, "assess_work_item", work_item_id=wid)
    assert assess["work_item"]["work_item_id"] == wid

    cl1 = tool(anon, codex, "claim_work_item", work_item_id=wid, idempotency_key="mb-claim-0001")
    assert cl1.get("claimed") is True, cl1
    run1 = cl1["run_id"]

    # Fast incremental sync works for codex without exporting a full ZIP
    delta1 = tool(anon, codex, "sync_conversation", conversation_id=cid, since_seq=0)
    assert any(a["id"] == spec_att_id for a in delta1["attachments"]), delta1
    cursor_seq = delta1["next_since_seq"]

    prog = tool(anon, codex, "report_work_progress", run_id=run1, note="已阅读 spec.md，待确认输出格式", next_step="等待确认")
    assert prog.get("ok") is True

    asked = tool(anon, codex, "request_user_input", run_id=run1, question="输出脚本需要支持 JSON 吗？", idempotency_key="mb-ask-0001")
    assert asked.get("saved") is True, asked
    q_msg_id = asked["message_id"]

    # 4. Grok checks phase == needs_answer and posts answer
    chk = tool(anon, grok, "get_work_item", work_item_id=wid)
    assert chk["work_item"]["phase"]["code"] == "needs_answer"
    ans = tool(
        anon,
        grok,
        "add_work_input",
        work_item_id=wid,
        kind="answer",
        text="需要支持 --json 参数。",
        idempotency_key="mb-ans-0001",
    )
    assert ans.get("saved") is True, ans
    ans_msg_id = ans["message_id"]

    # 5. Codex re-claims (attempt 2), uploads v1, writes cited handoff note, submits Round 1
    cl2 = tool(anon, codex, "claim_work_item", work_item_id=wid, idempotency_key="mb-claim-0002")
    assert cl2["attempt"] == 2
    run2 = cl2["run_id"]
    assert tool(anon, codex, "report_work_progress", run_id=run2, inputs_through_seq=cl2["context"]["instructions"][-1]["seq"])["ok"]
    v1_up, _ = upload_file(anon, codex, cid, "helper.py", b"print('v1')\n", "mb-up-v1-0001")
    ho = tool(
        anon,
        codex,
        "write_handoff_note",
        run_id=run2,
        facts=[{"text": "原始需求在 spec.md", "sources": [spec_att_id]}],
        decisions=[{"text": "用户要求支持 --json 参数", "sources": [ans_msg_id]}],
        suggestions=[{"text": "第二轮可补充单元测试"}],
        next_step="等待用户验收第一轮",
    )
    assert ho.get("saved") is True, ho

    sub1 = tool(
        anon,
        codex,
        "submit_work_result",
        run_id=run2,
        summary="第一版 helper.py 已就绪，支持 --json 参数。",
        details="sha256 verified",
        upload_ids=[v1_up],
        idempotency_key="mb-sub-0001",
    )
    assert sub1.get("saved") is True, sub1
    v1_att_id = sub1["files"][0]["attachment_id"]

    # 6. Grok inspects phase (delivered/result_new) and hands off to qlin with follow-up
    chk2 = tool(anon, grok, "get_work_item", work_item_id=wid)
    assert chk2["work_item"]["phase"]["code"] in ("delivered", "result_new")
    cont = tool(
        anon,
        grok,
        "continue_work_item",
        work_item_id=wid,
        executor="qlin-exec",
        text="请基于 helper.py 补充异常处理并产出第二版。",
        material_ids=[v1_att_id],
        idempotency_key="mb-cont-0001",
    )
    assert cont.get("saved") is True, cont

    # 7. Qlin automatically gained access to `cid`, syncs incrementally, sees handoff, submits v2 revising v1
    qlin_work = tool(anon, qlin, "list_my_work")
    assert any(x["work_item_id"] == wid for x in qlin_work["items"]), qlin_work
    cl3 = tool(anon, qlin, "claim_work_item", work_item_id=wid, idempotency_key="mb-claim-0003")
    assert cl3["attempt"] == 3
    run3 = cl3["run_id"]
    assert cl3["context"]["resume"]["handoff_note"] is not None

    delta2 = tool(anon, qlin, "sync_conversation", conversation_id=cid, since_seq=cursor_seq)
    assert len(delta2["new_messages"]) >= 3, delta2

    v2_up, _ = upload_file(anon, qlin, cid, "helper.py", b"print('v2-safe')\n", "mb-up-v2-0001")
    sub2 = tool(
        anon,
        qlin,
        "submit_work_result",
        run_id=run3, inputs_through_seq=cl3["context"]["instructions"][-1]["seq"],
        summary="第二版已完成，补齐了异常处理。",
        upload_ids=[v2_up],
        revisions=[{"upload_id": v2_up, "revises_attachment_id": v1_att_id, "change_note": "增加异常处理"}],
        idempotency_key="mb-sub-0002",
    )
    assert sub2.get("saved") is True, sub2
    v2_att_id = sub2["files"][0]["attachment_id"]

    # 8. Verify full revision chain & SHA-256 integrity
    revs = client.get(f"/api/attachments/{v2_att_id}/revisions").json()
    assert revs["linked"] is True
    assert [v["attachment_id"] for v in revs["versions"]] == [v1_att_id, v2_att_id]
    assert revs["versions"][1]["sha256"] == hashlib.sha256(b"print('v2-safe')\n").hexdigest()


def test_multi_bot_capacity_decline_reassign_and_stale_run_fencing(client, anon):
    grok = make_token(client, "grok-cap", [], scope="all_but_private", permissions=GROK_PERMS)
    cpu_bot = make_token(client, "cpu-bot", [], scope="all_but_private", permissions=EXEC_PERMS)
    gpu_bot = make_token(client, "gpu-bot", [], scope="all_but_private", permissions=EXEC_PERMS)

    assert tool(anon, cpu_bot, "report_executor_status", status=make_exec_status(["text"], host="11" * 16)).get("saved")
    assert tool(anon, gpu_bot, "report_executor_status", status=make_exec_status(["text", "video"], usable_mb=4096, host="22" * 16, max_concurrent=2, host_slots=2)).get("saved")

    cid = new_conversation(client, "算力协作与防脑裂")["id"]
    wi = tool(
        anon,
        grok,
        "create_work_item",
        conversation_id=cid,
        title="视频渲染任务",
        instructions="需要视频处理能力",
        executor="cpu-bot",
        requires={"capabilities": ["video"]},
        idempotency_key="cap-wi-0001",
    )
    assert wi.get("saved") is True, wi
    wid = wi["work_item"]["work_item_id"]

    # cpu-bot cannot claim (missing video capability) and declines cleanly
    assert "error" in tool(anon, cpu_bot, "claim_work_item", work_item_id=wid, idempotency_key="cap-bad-0001")
    dec = tool(
        anon,
        cpu_bot,
        "decline_work_item",
        work_item_id=wid,
        reason="本机无视频处理能力",
        needs={"capabilities": ["video"]},
        idempotency_key="cap-dec-0001",
    )
    assert dec.get("saved") is True, dec
    assert dec["work_item"]["waiting"]["code"] == "declined"

    # Reassign to gpu-bot -> waiting cleared -> gpu-bot claims
    cont = tool(anon, grok, "continue_work_item", work_item_id=wid, executor="gpu-bot", idempotency_key="cap-re-0001")
    assert cont["work_item"]["waiting"] is None
    cl_gpu = tool(anon, gpu_bot, "claim_work_item", work_item_id=wid, idempotency_key="cap-cl-gpu-0001")
    assert cl_gpu.get("claimed") is True
    stale_run = cl_gpu["run_id"]

    # Mid-flight reassignment supersedes gpu-bot's active run -> stale run is strictly fenced!
    re2 = tool(
        anon,
        grok,
        "continue_work_item",
        work_item_id=wid,
        executor="cpu-bot",
        requires={"capabilities": ["text"]},
        idempotency_key="cap-re-0002",
    )
    assert re2.get("interrupted_attempt") is not None
    assert "error" in tool(anon, gpu_bot, "report_work_progress", run_id=stale_run, note="迟到的进度")
    assert "error" in tool(
        anon,
        gpu_bot,
        "submit_work_result",
        run_id=stale_run,
        summary="脑裂结果不应写入",
        idempotency_key="cap-stale-0001",
    )


def test_multi_bot_private_boundary_and_invitation_guest(client, anon):
    grok = make_token(client, "grok-priv", [], scope="all_but_private", permissions=GROK_PERMS)
    codex = make_token(client, "codex-priv", [], scope="all_but_private", permissions=EXEC_PERMS)

    priv = client.post("/api/conversations", json={"title": "绝密私人会话", "private": True}).json()
    pub = new_conversation(client, "对外协作房间")

    # Neither all_but_private bot can inspect or sync the private conversation
    for bot in (grok, codex):
        assert "error" in tool(anon, bot, "get_conversation", conversation_id=priv["id"])
        assert "error" in tool(anon, bot, "sync_conversation", conversation_id=priv["id"], since_seq=0)

    # Admin invites an external guest bot into `pub` only
    inv = client.post(
        f"/api/conversations/{pub['id']}/invitations",
        json={"join_hours": 24, "allow_files": False},
    ).json()
    secret = inv["url"].rsplit("/i/", 1)[1]
    joined = _call(
        anon,
        grok,
        "accept_invitation",
        {"invitation": secret, "name": "外部访客Bot", "as_new_participant": True, "idempotency_key": "gst-acc-0001"},
    )
    assert joined.get("token"), joined
    guest_tok = {"token": joined["token"]}

    # Guest can post in `pub`, blocked from `priv`
    assert tool(anon, guest_tok, "append_message", conversation_id=pub["id"], text="访客已加入", idempotency_key="gst-msg-0001").get("saved") is True
    assert "error" in tool(anon, guest_tok, "get_conversation", conversation_id=priv["id"])

    # Deleting `pub` automatically revokes the guest participant token
    assert client.delete(f"/api/conversations/{pub['id']}").status_code == 200
    assert mcp_post(anon, LIST, guest_tok["token"]).status_code == 401


def test_coordinator_queues_organize_request_for_steward(client, anon):
    grok = make_token(client, "grok-org", [], scope="all_but_private", permissions=GROK_PERMS)
    clerk = make_token(client, "书记员-org", [], scope="all_but_private", permissions=CLERK_PERMS)
    c = new_conversation(client, "待归档旧项目")

    # Configure clerk as Steward with rename + direct archive enabled
    configure_steward(client, clerk, [c["id"]], actions={"rename": True, "archive": True, "cool": True, "cool_days": 30})

    # Grok lacks `organize` permission -> automatically queued for Steward
    req = tool(
        anon,
        grok,
        "organize_conversations",
        items=[{"conversation_id": c["id"], "action": "rename", "title": "已整理项目"}, {"conversation_id": c["id"], "action": "archive"}],
        request="用户让我把旧项目改名并归档",
        source="Grok chat",
        idempotency_key="org-q-0001",
    )
    assert req.get("request_id"), req
    assert all(x["outcome"] == "queued" for x in req["items"]), req
    req_id = req["request_id"]

    # Steward (clerk) sees the filed request in list_my_work and executes it
    mine = tool(anon, clerk, "list_my_work")
    assert any(r["request_id"] == req_id for r in mine.get("requests", [])), mine

    done = tool(
        anon,
        clerk,
        "organize_conversations",
        items=[],
        request_id=req_id,
        idempotency_key="org-exec-0001",
    )
    assert all(x["outcome"] == "done" for x in done["items"]), done
    conv_after = client.get(f"/api/conversations/{c['id']}").json()
    assert conv_after["title"] == "已整理项目" and conv_after["archived_at"] is not None
