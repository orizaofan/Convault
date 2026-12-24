"""Tool Trace (MCP auto-capture, webhook traces, agent step reports, privacy redaction,
retention & deletion) and @agent quick-assign with staged attachments."""

from __future__ import annotations

import base64
import json
from datetime import timedelta

from sqlalchemy import select

from app import clock as clock_mod
from app.db import session_scope
from app.models import ToolTrace
from app.services import traces as trace_svc

from .conftest import make_token, new_conversation, send, upload
from .test_recorder import tool
from .test_webhooks import _start_receiver
from .test_work import EXECUTOR


def test_mcp_calls_auto_recorded_with_zero_secret_leak(client, anon):
    conv = new_conversation(client, "Trace 隐私校验")
    secret_body = "绝密正文-TRACE-SECRET-BODY-77441"
    send(client, conv["id"], secret_body)
    tok = make_token(client, "TraceBot", [conv["id"]], permissions=EXECUTOR)

    # 1. Successful read tool
    r1 = tool(anon, tok, "get_messages", conversation_id=conv["id"], limit=10)
    assert "error" not in r1 and r1.get("items"), r1

    # 2. Successful noise / polling tool
    r2 = tool(anon, tok, "list_my_work")
    assert "error" not in r2, r2

    # 3. Failing permission-denied tool (not in EXECUTOR permissions)
    r3 = tool(anon, tok, "create_conversation", title="不应成功")
    assert "error" in r3, r3

    # Default global query hides polling noise (list_my_work) but keeps errors & non-noise calls
    res_default = client.get(f"/api/ops/traces?token_id={tok['id']}&hide_noise=true")
    assert res_default.status_code == 200, res_default.text
    assert secret_body not in res_default.text, "message body leaked into tool traces!"
    data_default = res_default.json()
    names_default = [x["tool_name"] for x in data_default["items"]]
    assert "get_messages" in names_default
    assert "create_conversation" in names_default
    assert "list_my_work" not in names_default
    assert data_default["stats"]["total_24h"] >= 3
    assert data_default["stats"]["errors_24h"] >= 1
    assert data_default["stats"]["active_tokens_24h"] >= 1

    # With hide_noise=false, polling tool is visible
    res_all = client.get(f"/api/ops/traces?token_id={tok['id']}&hide_noise=false")
    assert res_all.status_code == 200
    assert "list_my_work" in [x["tool_name"] for x in res_all.json()["items"]]

    # With only_errors=true, only failed call returns
    res_err = client.get(f"/api/ops/traces?token_id={tok['id']}&only_errors=true")
    assert res_err.status_code == 200
    err_items = res_err.json()["items"]
    assert len(err_items) == 1
    assert err_items[0]["tool_name"] == "create_conversation"
    assert err_items[0]["ok"] is False
    assert err_items[0]["error_code"] is not None


def test_unified_task_timeline_webhook_mcp_agent_steps_and_quick_assign_attachments(client, anon, settings, worker):
    settings.webhook_allow_private = True
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    srv, hook_url, received = _start_receiver()
    try:
        conv = new_conversation(client, "QuickAssign 与轨迹")
        tok = make_token(client, "书记员Trace", [conv["id"]], permissions=EXECUTOR)
        whsec = "whsec_" + base64.b64encode(b"trace-signing-key-32-bytes-long!").decode("ascii")
        w = client.put(f"/api/tokens/{tok['id']}/webhook", json={
            "url": hook_url,
            "auth_mode": "standard_webhooks",
            "secret": whsec,
            "events": ["work_assigned", "work_answered"],
        })
        assert w.status_code == 200, w.text

        # Stage an attachment via web upload (simulating @agent quick-assign with file attached)
        up = upload(client, conv["id"], "report.txt", b"quarterly figures 2026", "text/plain")
        att_id = up["id"]

        # Create task with attachment_ids (what @智能体 quick-assign sends)
        secret_instruction = "核对附件里的数字并输出摘要-SECRET-INSTR-5512"
        cr = client.post(f"/api/conversations/{conv['id']}/work-items", json={
            "title": "核对附件数字",
            "instructions": secret_instruction,
            "executor_token_id": tok["id"],
            "attachment_ids": [att_id],
        })
        assert cr.status_code in (200, 201), cr.text
        wi_id = cr.json()["work_item"]["work_item_id"]

        # Verify attachment was bound to the task's instruction message & listed in materials
        ov = client.get(f"/api/work-items/{wi_id}").json()
        mat_ids = [m["attachment_id"] for m in ov["materials"] if m["type"] == "attachment"]
        assert att_id in mat_ids, ov["materials"]

        # Run worker so wake_agent webhook fires & records a webhook trace row
        assert worker.drain() >= 1
        assert len(received) == 1

        # Delivery to the webhook and pickup by the executor are separate events.
        phase = client.get(f"/api/work-items/{wi_id}").json()["work_item"]["phase"]
        assert phase["code"] == "waiting_claim" and phase["wake_receipt"]["ok"]
        listed = client.get(f"/api/conversations/{conv['id']}/work-items").json()["items"][0]
        home = client.get("/api/work-items/continue").json()
        card = next(w for section in home["sections"] for w in section["items"] if w["work_item_id"] == wi_id)
        assert listed["phase"]["wake_receipt"] == card["phase"]["wake_receipt"] == phase["wake_receipt"]

        # Executor claims task, reports an internal tool step, and delivers result
        claimed = tool(anon, tok, "claim_work_item", work_item_id=wi_id, idempotency_key="tr-claim-001")
        assert "error" not in claimed, claimed
        run_id = claimed["run_id"]

        prog = tool(
            anon,
            tok,
            "report_work_progress",
            run_id=run_id,
            note="正在跑测试",
            tool_name="pytest",
            step_status="ok",
            step_detail="14 passed in 0.8s",
        )
        assert "error" not in prog, prog

        delivered = tool(
            anon,
            tok,
            "submit_work_result",
            run_id=run_id,
            summary="核对完成，无异常",
            idempotency_key="tr-submit-001",
            outcome="completed",
        )
        assert "error" not in delivered, delivered

        # Fetch per-task trace timeline: oldest-to-newest unified view
        tr_res = client.get(f"/api/work-items/{wi_id}/traces")
        assert tr_res.status_code == 200, tr_res.text
        assert secret_instruction not in tr_res.text, "instruction text leaked into trace!"
        items = tr_res.json()["items"]
        pairs = [(x["source"], x["tool_name"]) for x in items]
        assert ("webhook", "webhook:work_assigned") in pairs, pairs
        assert ("mcp", "claim_work_item") in pairs, pairs
        assert ("agent", "pytest") in pairs, pairs
        assert ("mcp", "report_work_progress") in pairs, pairs
        assert ("mcp", "submit_work_result") in pairs, pairs
        path = f"/api/work-items/{wi_id}/traces?limit=2"
        assert client.get(path).json()["items"] == items[:2]
        assert client.get(path + "&latest=true").json()["items"] == items[-2:]

        agent_step = next(x for x in items if x["source"] == "agent" and x["tool_name"] == "pytest")
        assert agent_step["summary"].get("detail") == "14 passed in 0.8s"
        assert agent_step["summary"].get("step_status") == "ok"
        assert agent_step["run_id"] == run_id

        # Check executors endpoint reports has_webhook=True
        ex_res = client.get(f"/api/conversations/{conv['id']}/executors")
        assert ex_res.status_code == 200
        ex = next(x for x in ex_res.json()["executors"] if x["token_id"] == tok["id"])
        assert ex["has_webhook"] is True
    finally:
        srv.shutdown()


def test_trace_retention_and_conversation_deletion(client, anon):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    conv = new_conversation(client, "Trace 清理")
    tok = make_token(client, "CleanBot", [conv["id"]], permissions=EXECUTOR)

    # Record an old trace
    tool(anon, tok, "get_messages", conversation_id=conv["id"], limit=5)

    # Advance 15 days and record a fresh trace
    fake.advance(days=15)
    tool(anon, tok, "get_messages", conversation_id=conv["id"], limit=5)

    with session_scope() as db:
        removed = trace_svc.prune_old(db, days=14)
        assert removed >= 1
        remaining = list(db.scalars(select(ToolTrace).where(ToolTrace.conversation_id == conv["id"])))
        assert len(remaining) == 1

    # Deleting the conversation purges remaining traces for that conversation
    d = client.delete(f"/api/conversations/{conv['id']}")
    assert d.status_code in (200, 204), d.text
    with session_scope() as db:
        left = list(db.scalars(select(ToolTrace).where(ToolTrace.conversation_id == conv["id"])))
        assert left == []


def test_message_reply_to_quotes_and_continue_with_attachments(client, anon):
    conv1 = new_conversation(client, "引用消息测试")
    conv2 = new_conversation(client, "另一个会话")
    m1 = send(client, conv1["id"], "第一条上下文消息-ALPHA")
    m2 = send(client, conv1["id"], "第二条补充数据-BETA")
    other = send(client, conv2["id"], "跨会话消息")

    # 1. Cross-conversation reply_to_message_id is rejected
    bad = client.post(
        f"/api/conversations/{conv1['id']}/messages",
        json={"text": "非法跨会话引用", "reply_to_message_id": other["id"]},
    )
    assert bad.status_code == 400, bad.text

    # 2. Same-conversation ordinary reply stores reply_to_message_id and returns preview
    rep = client.post(
        f"/api/conversations/{conv1['id']}/messages",
        json={"text": "收到，马上核对", "reply_to_message_id": m1["id"]},
    )
    assert rep.status_code == 201, rep.text
    rep_data = rep.json()
    assert rep_data["reply_to_message_id"] == m1["id"]
    assert rep_data["reply_to"]["seq"] == m1["seq"]
    assert "ALPHA" in rep_data["reply_to"]["excerpt"]
    assert rep_data["reply_to"]["deleted"] is False

    # 3. MCP get_messages also sees reply_to_message_id and reply_to preview
    tok = make_token(client, "QuoteBot", [conv1["id"]], permissions=EXECUTOR)
    mcp_msgs = tool(anon, tok, "get_messages", conversation_id=conv1["id"], limit=20)
    got_rep = next(x for x in mcp_msgs["items"] if x["id"] == rep_data["id"])
    assert got_rep["reply_to_message_id"] == m1["id"]
    assert got_rep["reply_to"]["seq"] == m1["seq"]

    # 4. Batch quote m1 + m2 into a task -> instruction message includes both in `quoted`
    wi = client.post(
        f"/api/conversations/{conv1['id']}/work-items",
        json={
            "title": "批量引用处理",
            "instructions": "请汇总这两条消息",
            "executor_token_id": tok["id"],
            "material_ids": [m1["id"], m2["id"]],
        },
    )
    assert wi.status_code == 201, wi.text
    wi_id = wi.json()["work_item"]["work_item_id"]

    msgs = client.get(f"/api/conversations/{conv1['id']}/messages?limit=50").json()["items"]
    instr = next(x for x in msgs if (x.get("work") or {}).get("work_item_id") == wi_id)
    q_ids = [q["message_id"] for q in instr.get("quoted", [])]
    assert q_ids == [m1["id"], m2["id"]], instr

    # 5. Claim + submit result, then continue with quoted message + staged attachment
    cl = tool(anon, tok, "claim_work_item", work_item_id=wi_id, idempotency_key="q-claim-001")
    assert "error" not in cl, cl
    sub = tool(anon, tok, "submit_work_result", run_id=cl["run_id"], summary="初版完成", idempotency_key="q-submit-001")
    assert "error" not in sub, sub
    up = upload(client, conv1["id"], "extra.txt", b"extra context", "text/plain")
    cont = client.post(
        f"/api/work-items/{wi_id}/continue",
        json={
            "text": "补充这份附件继续完善",
            "material_ids": [m2["id"]],
            "attachment_ids": [up["id"]],
            "executor_token_id": tok["id"],
        },
    )
    assert cont.status_code == 200, cont.text
    ov = client.get(f"/api/work-items/{wi_id}").json()
    att_mats = [m["attachment_id"] for m in ov["materials"] if m["type"] == "attachment"]
    assert up["id"] in att_mats

    # 6. Deleting original message degrades reply_to cleanly with zero leaked text
    del_r = client.delete(f"/api/messages/{m1['id']}")
    assert del_r.status_code in (200, 204), del_r.text
    msgs_after = client.get(f"/api/conversations/{conv1['id']}/messages?limit=50").json()["items"]
    rep_after = next(x for x in msgs_after if x["id"] == rep_data["id"])
    assert rep_after["reply_to"]["deleted"] is True
    assert "ALPHA" not in json.dumps(rep_after, ensure_ascii=False)


def test_audit_fixes_continue_in_progress_guard_and_step_detail_redaction(client, anon):
    conv = new_conversation(client, "审查回归校验")
    tok = make_token(client, "AuditBot", [conv["id"]], permissions=EXECUTOR)
    wi = client.post(
        f"/api/conversations/{conv['id']}/work-items",
        json={"title": "进行中保护", "instructions": "开始执行", "executor_token_id": tok["id"]},
    ).json()["work_item"]
    wi_id = wi["work_item_id"]

    cl = tool(anon, tok, "claim_work_item", work_item_id=wi_id, idempotency_key="audit-cl-1")
    run_id = cl["run_id"]

    # 1. P0 guard: continue_item while in_progress with SAME executor must be rejected (no state corruption)
    bad_cont = client.post(
        f"/api/work-items/{wi_id}/continue",
        json={"text": "不应打断自己", "executor_token_id": tok["id"]},
    )
    assert bad_cont.status_code == 400, bad_cont.text
    ov = client.get(f"/api/work-items/{wi_id}").json()
    assert ov["work_item"]["status"] == "in_progress"
    assert ov["current_run"]["run_id"] == run_id and ov["current_run"]["status"] == "active"

    # 2. P1 guard: agent step_detail with secrets must be redacted even when step_status="ok"
    leaked_bearer = "Bearer super-secret-jwt-token-99999"
    leaked_cvk = "cvk_ABCDEF1234567890SECRET"
    leaked_dl = "/dl/secretCapabilityToken12345"
    tool(
        anon,
        tok,
        "report_work_progress",
        run_id=run_id,
        tool_name="curl_api",
        step_status="ok",
        step_detail=f"fetched {leaked_dl} with {leaked_bearer} and {leaked_cvk}",
    )
    traces_res = client.get(f"/api/work-items/{wi_id}/traces")
    assert traces_res.status_code == 200
    assert "super-secret-jwt-token-99999" not in traces_res.text
    assert "ABCDEF1234567890SECRET" not in traces_res.text
    assert "secretCapabilityToken12345" not in traces_res.text
    step = next(x for x in traces_res.json()["items"] if x["source"] == "agent" and x["tool_name"] == "curl_api")
    assert "[redacted]" in step["summary"]["detail"]


def test_trace_download_filters_metadata_and_retention(client, anon):
    import csv
    import io

    endpoint = "/api/ops/traces/export"
    assert anon.get(endpoint).status_code == 401
    assert client.get(endpoint, params={"format": "pdf"}).status_code == 422
    with session_scope() as db:
        now = clock_mod.now()
        db.add_all(ToolTrace(source="mcp", tool_name="get_messages", token_id="tok_A", created_at=now)
                   for _ in range(210))
        db.add(ToolTrace(source="mcp", tool_name="expired", created_at=now - timedelta(days=15)))
        trace_svc.record_in_session(db, source="mcp", tool_name="list_my_work", token_id="tok_A")
        trace_svc.record_in_session(db, source="mcp", tool_name="list_my_work", token_id="tok_B",
                                    summary={"risk_signals": [{"summary": "private-marker"}]})
        failed = trace_svc.record_in_session(
            db, source="agent", tool_name='=SUM(1,2)', token_id="tok_A", token_name="private-marker",
            ok=False, error_code="agent_step", error_message="private-marker", duration_ms=19,
            summary={"filename": "private-marker", "detail": "private-marker"})
        failed_id = failed.id
    assert client.get("/api/ops/traces?tool_name=expired").json()["items"] == []
    response = client.get(endpoint, params={"format": "jsonl"})
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert "attachment;" in response.headers["content-disposition"]
    assert response.headers["content-type"].startswith("application/x-ndjson")
    rows = [json.loads(line) for line in response.text.splitlines()]
    assert len(rows) == 212 and rows[0]["id"] == failed_id and rows[0]["duration_ms"] == 19
    assert rows[0]["ok"] is False and rows[0]["error_code"] == "agent_step"
    assert "private-marker" not in response.text and "expired" not in response.text
    assert [r["token_id"] for r in rows if r["tool_name"] == "list_my_work"] == ["tok_B"]
    params = {"tool_name": "list_my_work", "hide_noise": False, "token_id": "tok_A"}
    poll = client.get(endpoint, params={**params, "format": "jsonl"}).json()
    assert poll["token_id"] == "tok_A" and poll["tool_name"] == "list_my_work"
    result = client.get(endpoint, params={"only_errors": True})
    assert result.headers["content-type"].startswith("text/csv")
    assert "private-marker" not in result.text
    records = list(csv.DictReader(io.StringIO(result.content.decode("utf-8-sig"))))
    assert len(records) == 1 and records[0]["tool_name"] == "'=SUM(1,2)"


def test_trace_download_only_for_current_workspace_managers(app, settings, client):
    from app.db import space_session
    from .conftest import provision_user
    from .test_spaces import _login_user

    sid = client.post("/api/spaces", json={"name": "Trace test"}).json()["id"]
    endpoint = "/api/ops/traces/export?format=jsonl"
    target = f"{endpoint}&space_id={sid}"
    with session_scope() as db:
        trace_svc.record_in_session(db, source="mcp", tool_name="only_personal")
    with space_session(sid) as db:
        trace_svc.record_in_session(db, source="webhook", tool_name="only_shared")
    assert client.get(endpoint).json()["tool_name"] == "only_personal"
    assert client.get(target).json()["tool_name"] == "only_shared"
    for role in ("admin", "member"):
        name = "trace" + role
        provision_user(settings.database_url, name, "member-pass-1234")
        assert client.post(f"/api/spaces/{sid}/members", json={"username": name, "role": role}).status_code == 201
        with _login_user(app, name) as user:
            assert user.get(endpoint).content == b""
            result = user.get(target)
            if role == "admin":
                assert result.json()["tool_name"] == "only_shared"
            else:
                assert result.status_code == 403
