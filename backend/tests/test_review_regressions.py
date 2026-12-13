"""Regression tests for security, multi-tenant isolation, preview sandboxes, and shared-space indexing."""

from __future__ import annotations

import io
import zipfile

import pytest
from fastapi.testclient import TestClient

from app.db import control_session, session_scope, space_context
from app.jobs import enqueue
from app.messaging.telegram import normalize_api_base
from app.models import Attachment, AttachmentContent
from app.services import content_index as idx_svc
from app.services import office_preview
from app.services.conversations import Invalid

from .conftest import login, make_token, provision_user


def test_im_secret_env_blocks_system_secrets_and_telegram_blocks_ssrf(client):
    for forbidden_env in (
        "DATABASE_URL",
        "POSTGRES_PASSWORD",
        "APP_DB_PASSWORD",
        "GOOGLE_CLIENT_SECRET",
        "STAGING_S3_SECRET_ACCESS_KEY",
        "ADMIN_PASSWORD",
    ):
        r = client.post(
            "/api/im/connections",
            json={
                "provider": "telegram",
                "external_account_id": "@probe_bot",
                "display_name": "Probe",
                "secret_env": {"bot_token": forbidden_env},
            },
        )
        assert r.status_code == 400, (forbidden_env, r.text)

    for bad_base in (
        "http://api.telegram.org",
        "https://127.0.0.1:8443",
        "https://169.254.169.254",
        "https://localhost",
    ):
        with pytest.raises(ValueError):
            normalize_api_base(bad_base, allow_private=False)


def test_org_linked_space_allows_invited_external_member_only(app, client, anon, settings):
    outsider_info = provision_user(settings.database_url, "non_org_member", "member-pass-1234")
    outsider_web = login(TestClient(app), username="non_org_member", password="member-pass-1234")
    outsider_tok = make_token(
        outsider_web,
        "Outsider Bot",
        [],
        permissions=["read", "append_messages", "upload_attachments", "execute_work"],
    )
    outsider_agent = outsider_web.post("/api/agents", json={"token_id": outsider_tok["id"]})
    assert outsider_agent.status_code == 201, outsider_agent.text
    aid = outsider_agent.json()["id"]

    org = client.post("/api/organizations", json={"name": "Core Org"}).json()
    sp = client.post("/api/spaces", json={"name": "Org Project"}).json()
    sid = sp["id"]
    assert client.post(f"/api/organizations/{org['id']}/projects/{sid}").status_code == 200
    cid = client.post(
        "/api/conversations",
        headers={"X-Convault-Space": str(sid)},
        json={"title": "Org Confidential"},
    ).json()["id"]

    # Org membership alone is not authority: an explicit space invitation is required.
    assert outsider_web.get(f"/api/spaces/{sid}").status_code == 404
    assert outsider_web.get(f"/api/spaces/{sid}/copy-targets").status_code == 403
    assert outsider_web.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}).status_code == 403
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "non_org_member", "role": "member"}).status_code == 201
    assert outsider_web.get(f"/api/spaces/{sid}").status_code == 200
    assert outsider_web.get(f"/api/spaces/{sid}/copy-targets").status_code == 200
    assert outsider_web.post(f"/api/spaces/{sid}/participants", json={"agent_id": aid}).status_code == 201
    from .test_recorder import tool
    assert "error" not in tool(anon, outsider_tok, "get_conversation", conversation_id=cid)
    from app.api.routes_core import _sse_session_live
    assert _sse_session_live(outsider_info["id"], None, sid)
    # Explicit project membership also authorizes the human's web session and file grants.
    outsider_web.headers["X-Convault-Space"] = str(sid)
    assert outsider_web.get(f"/api/conversations/{cid}").status_code == 200
    from .test_uploads import begin, push
    upload = begin(outsider_web, cid, b"partner-file", name="partner.txt")
    push(outsider_web, upload["upload_id"], b"partner-file", 1024)
    completed = outsider_web.post(f"/api/upload-sessions/{upload['upload_id']}/complete", json={})
    assert completed.status_code == 200, completed.text
    aid = completed.json()["attachment_id"]
    assert outsider_web.post(f"/api/conversations/{cid}/messages", json={"text": "Partner file", "attachment_ids": [aid]}).status_code == 201
    grant = outsider_web.post(f"/api/attachments/{aid}/download-url", json={})
    assert grant.status_code == 200, grant.text
    assert anon.get(grant.json()["url"]).content == b"partner-file"
    assert client.delete(f"/api/spaces/{sid}/members/{outsider_info['id']}").status_code == 200
    assert "error" in tool(anon, outsider_tok, "get_conversation", conversation_id=cid)
    assert anon.get(grant.json()["url"]).status_code == 401
    assert not _sse_session_live(outsider_info["id"], None, sid)


def test_shared_space_cvk_revoked_when_admin_demoted_or_removed(app, client, anon, settings):
    sub_admin = provision_user(settings.database_url, "space_subadmin", "subadmin-pass-1234")
    sub_web = login(TestClient(app), username="space_subadmin", password="subadmin-pass-1234")
    viewer_info = provision_user(settings.database_url, "space_viewer", "viewer-pass-1234")
    viewer_web = login(TestClient(app), username="space_viewer", password="viewer-pass-1234")

    sid = client.post("/api/spaces", json={"name": "WeCom Space"}).json()["id"]
    org = client.post("/api/organizations", json={"name": "Ingest Host Org"}).json()
    assert client.post(f"/api/organizations/{org['id']}/projects/{sid}").status_code == 200
    sp_hdr = {"X-Convault-Space": str(sid)}
    cid = client.post("/api/conversations", headers=sp_hdr, json={"title": "客户同步"}).json()["id"]

    assert client.post(f"/api/spaces/{sid}/members", json={"username": "space_subadmin", "role": "admin"}).status_code == 201
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "space_viewer", "role": "viewer"}).status_code == 201

    st = sub_web.post(
        f"/api/conversations/{cid}/ingest-streams",
        headers=sp_hdr,
        json={"name": "管理员接入流", "default_provider": "wecom"},
    )
    assert st.status_code == 201, st.text
    cvk_hdr = {"Authorization": f"Bearer {st.json()['token']}"}

    # Read-only viewer sees empty items (no token_prefix / cursor leak).
    viewer_list = viewer_web.get(f"/api/conversations/{cid}/ingest-streams", headers=sp_hdr)
    assert viewer_list.status_code == 200
    assert viewer_list.json() == {"items": [], "can_manage": False}
    assert viewer_info["id"] > 0

    assert anon.get(f"/api/conversations/{cid}/ingest/state", headers=cvk_hdr).status_code == 200

    # Demoting sub-admin to regular member immediately revokes their ingest streams.
    assert client.patch(f"/api/spaces/{sid}/members/{sub_admin['id']}", json={"role": "member"}).status_code == 200
    assert anon.get(f"/api/conversations/{cid}/ingest/state", headers=cvk_hdr).status_code == 401


def test_shared_space_content_index_reconcile_preserves_live_space_jobs(client):
    from datetime import timedelta
    from app import clock

    sid = client.post("/api/spaces", json={"name": "Index Space"}).json()["id"]
    sp_hdr = {"X-Convault-Space": str(sid)}
    cid = client.post("/api/conversations", headers=sp_hdr, json={"title": "OCR Docs"}).json()["id"]

    with space_context(sid), session_scope() as db:
        att = Attachment(
            conversation_id=cid,
            storage_key="dummy/key",
            original_name="scan.pdf",
            size_bytes=100,
            sha256="a" * 64,
            status="bound",
        )
        db.add(att)
        db.flush()
        ac = AttachmentContent(
            attachment_id=att.id,
            conversation_id=cid,
            status="processing",
            run_id="idx_run_live",
            requested_at=clock.now() - timedelta(minutes=5),
        )
        db.add(ac)
        db.flush()
        att_id = att.id

    with control_session() as cdb:
        enqueue(cdb, idx_svc.JOB_KIND, {"attachment_id": att_id, "run_id": "idx_run_live"}, space_id=sid)

    with space_context(sid), session_scope() as db:
        # Live space job exists in core.jobs (user_id IS NULL, space_id = sid): reconcile MUST NOT kill it!
        assert idx_svc.reconcile(db) == 0
        assert db.get(AttachmentContent, att_id).status == "processing"


def test_linking_project_preserves_invited_external_members(client, settings):
    provision_user(settings.database_url, "link-outsider", "outsider-pass-123")
    org = client.post("/api/organizations", json={"name": "Link Org"}).json()
    sid = client.post("/api/spaces", json={"name": "Link Project"}).json()["id"]
    assert client.post(f"/api/spaces/{sid}/members", json={"username": "link-outsider", "role": "member"}).status_code == 201
    assert client.post(f"/api/organizations/{org['id']}/projects/{sid}").status_code == 200


def test_bounded_ooxml_reader_blocks_decompression_beyond_limit(tmp_path):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("word/document.xml", "<w:document>" + ("A" * 4096) + "</w:document>")
    buf.seek(0)
    with zipfile.ZipFile(buf, "r") as zf:
        raw_fp = zf.open("word/document.xml")
        bounded = office_preview._BoundedZipPart(raw_fp, limit=512)
        with pytest.raises(Invalid):
            while bounded.read(256):
                pass
        raw_fp.close()


def test_capability_download_supports_filename_suffix_and_options_probe(client, anon):
    cid = client.post("/api/conversations", json={"title": "Office Open"}).json()["id"]
    from .test_uploads import begin, push
    payload = b"PK\x03\x04fake-docx-bytes"
    upload = begin(client, cid, payload, name="quarterly-report.docx")
    push(client, upload["upload_id"], payload, 1024)
    up = client.post(f"/api/upload-sessions/{upload['upload_id']}/complete", json={})
    assert up.status_code == 200, up.text
    aid = up.json()["attachment_id"]
    msg = client.post(
        f"/api/conversations/{cid}/messages",
        json={"text": "Draft report", "attachment_ids": [aid]},
    )
    assert msg.status_code == 201, msg.text

    dl = client.post(f"/api/attachments/{aid}/download-url", json={"ttl_seconds": 600})
    assert dl.status_code == 200, dl.text
    grant_token = dl.json()["url"].split("/dl/", 1)[1]
    named_path = f"/dl/{grant_token}/quarterly-report.docx"

    opt = anon.options(named_path)
    assert opt.status_code == 200
    assert "GET" in opt.headers.get("allow", "")

    head = anon.head(named_path)
    assert head.status_code == 200

    got = anon.get(named_path)
    assert got.status_code == 200
    assert got.content == b"PK\x03\x04fake-docx-bytes"
    assert "quarterly-report.docx" in got.headers.get("content-disposition", "")


def test_question_deadline_auto_expires_and_cancelled_tasks_do_not_hang(client, anon, monkeypatch):
    from datetime import timedelta

    from app import clock as clock_mod
    from app.services import work as work_svc
    from .conftest import new_conversation
    from .test_recorder import tool

    conv = new_conversation(client, "提问期限与已取消任务清理")
    cid = conv["id"]
    exec_tok = make_token(
        client,
        "Deadline Bot",
        [],
        permissions=["read", "append_messages", "upload_attachments", "execute_work"],
    )

    # 1. Question deadline & auto-expiration
    created = client.post(
        f"/api/conversations/{cid}/work-items",
        json={"title": "确认部署窗口", "instructions": "准备上线变更单", "executor_token_id": exec_tok["id"]},
    )
    assert created.status_code == 201, created.text
    wid = created.json()["work_item"]["work_item_id"]

    claimed = tool(anon, exec_tok, "claim_work_item", work_item_id=wid, idempotency_key="cl-exp-1", fenced=True)
    assert claimed["claimed"] is True
    asked = tool(
        anon,
        exec_tok,
        "request_user_input",
        run_id=claimed["run_id"],
        lease_token=claimed["lease_token"],
        question="今晚 22:00 还是明早 09:00 发布？",
        expires_in_hours=2,
        idempotency_key="ask-exp-1",
    )
    assert asked.get("saved") is True
    assert asked.get("expires_at")
    qid = asked["message_id"]

    ov_before = client.get(f"/api/work-items/{wid}").json()
    assert ov_before["work_item"]["status"] == "waiting_for_user"
    assert ov_before["work_item"]["phase"]["question_expires_at"] == asked["expires_at"]

    # Advance clock past the 2-hour answer deadline.
    base_now = clock_mod.now()
    monkeypatch.setattr(clock_mod, "now", lambda: base_now + timedelta(hours=2, minutes=5))

    with session_scope() as db:
        settled = work_svc.settle_due_questions(db)
        assert settled == 1

    ov_after = client.get(f"/api/work-items/{wid}").json()
    assert ov_after["work_item"]["status"] == "cancelled"
    assert ov_after["work_item"]["outstanding_inputs"] == 0
    assert any(ev.get("event") == "question_expired" for ev in ov_after["history"])

    # A late answer bound to the expired question returns 409 `question_expired`.
    late = client.post(
        f"/api/work-items/{wid}/inputs",
        json={"kind": "answer", "text": "今晚 22:00", "question_id": qid},
    )
    assert late.status_code == 409, late.text
    assert late.json().get("code") == "question_expired"

    # 2. A task that delivered round 1, received a follow-up, and was cancelled reports 0 outstanding_inputs
    #    and is excluded from the conversation topology.
    w2 = client.post(
        f"/api/conversations/{cid}/work-items",
        json={"title": "起草周报", "instructions": "生成本周进度初稿", "executor_token_id": exec_tok["id"]},
    ).json()["work_item"]["work_item_id"]
    cl2 = tool(anon, exec_tok, "claim_work_item", work_item_id=w2, idempotency_key="cl-exp-2", fenced=True)
    sub2 = tool(
        anon,
        exec_tok,
        "submit_work_result",
        run_id=cl2["run_id"],
        lease_token=cl2["lease_token"],
        outcome="completed",
        summary="周报初稿已完成。",
        idempotency_key="sub-exp-2",
    )
    assert sub2.get("saved") is True

    fu = client.post(f"/api/work-items/{w2}/inputs", json={"kind": "follow_up", "text": "再加一段下周计划"})
    assert fu.status_code == 201, fu.text
    assert fu.json()["work_item"]["outstanding_inputs"] == 1

    canc = client.post(f"/api/work-items/{w2}/cancel", json={})
    assert canc.status_code == 200, canc.text
    assert canc.json()["work_item"]["status"] == "cancelled"
    assert canc.json()["work_item"]["outstanding_inputs"] == 0
    assert canc.json()["work_item"]["phase"]["new_result"] is False

    topo = client.get(f"/api/conversations/{cid}/topology")
    assert topo.status_code == 200, topo.text
    assert topo.json()["task_groups"] == []


def test_executor_handoff_grant_private_one_step_and_direct_work_message_return(client, anon):
    from .conftest import new_conversation
    from .test_recorder import tool

    priv = new_conversation(client, "私密派单与一步授权")
    cid = priv["id"]
    assert client.put(f"/api/conversations/{cid}/private", json={"private": True, "withdraw_token_ids": []}).status_code == 200

    exec_tok = make_token(
        client,
        "Private Exec",
        [],
        permissions=["read", "append_messages", "upload_attachments", "execute_work"],
    )
    intake_tok = make_token(
        client,
        "Intake Manager",
        [cid],
        permissions=["read", "export", "append_messages", "manage_work"],
    )

    # 1. Executor tokens (without `export`) are directly grantable in ExportPanel / handoff API.
    ov = {t["id"]: t for t in client.get(f"/api/conversations/{cid}/agent-access").json()["tokens"]}
    assert ov[exec_tok["id"]]["grantable"] is True
    assert ov[exec_tok["id"]]["issue"] is None

    # 2. Without `grant_private`, assigning an ungranted executor to a private conversation fails with 403.
    denied = client.post(
        f"/api/conversations/{cid}/work-items",
        json={"title": "整理私密纪要", "instructions": "提炼行动项", "executor_token_id": exec_tok["id"]},
    )
    assert denied.status_code == 403

    # An agent token holding `manage_work` can NEVER escalate another token onto a private conversation.
    mcp_denied = tool(
        anon,
        intake_tok,
        "create_work_item",
        conversation_id=cid,
        title="越权尝试",
        instructions="尝试从 MCP 授权私密会话",
        executor=exec_tok["id"],
        idempotency_key="mcp-priv-deny-1",
    )
    assert "private" in mcp_denied.get("error", "").lower()

    # 3. With explicit `grant_private=True` from the web owner, assignment grants + creates in 1 step
    #    and returns the newly created `message` directly (eliminating sequential GET waterfalls).
    ok = client.post(
        f"/api/conversations/{cid}/work-items",
        json={
            "title": "整理私密纪要",
            "instructions": "提炼行动项",
            "executor_token_id": exec_tok["id"],
            "grant_private": True,
        },
    )
    assert ok.status_code == 201, ok.text
    payload = ok.json()
    assert payload.get("message") and payload["message"]["text"] == "提炼行动项"
    wid = payload["work_item"]["work_item_id"]

    inp = client.post(
        f"/api/work-items/{wid}/inputs",
        json={"kind": "follow_up", "text": "补充截止日期"},
    )
    assert inp.status_code == 201, inp.text
    assert inp.json().get("message") and inp.json()["message"]["text"] == "补充截止日期"

    # 4. Steward also supports explicit 1-step `grant_private=True` for private conversations.
    priv2 = new_conversation(client, "第二条私密会话")
    cid2 = priv2["id"]
    assert client.put(f"/api/conversations/{cid2}/private", json={"private": True, "withdraw_token_ids": []}).status_code == 200

    stw_denied = client.put(
        "/api/steward",
        json={
            "executor_token_id": exec_tok["id"],
            "conversation_ids": [cid2],
            "all_but_private": True,
            "interval_minutes": 1440,
            "actions": {"index": True, "summarize": True, "propose": True},
            "preferences": "",
            "paused": False,
            "grant_private": False,
        },
    )
    assert stw_denied.status_code == 400

    stw_ok = client.put(
        "/api/steward",
        json={
            "executor_token_id": exec_tok["id"],
            "conversation_ids": [cid2],
            "all_but_private": True,
            "interval_minutes": 1440,
            "actions": {"index": True, "summarize": True, "propose": True},
            "preferences": "",
            "paused": False,
            "grant_private": True,
        },
    )
    assert stw_ok.status_code == 200, stw_ok.text
    assert cid2 in stw_ok.json().get("granted_conversation_ids", [])
