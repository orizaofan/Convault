"""End-to-end tests for conversation-scoped external message ingest streams (`cvk_…`)."""

from __future__ import annotations

import hashlib


def test_kafka_style_wecom_ingest_lifecycle_and_dedupe(client, anon):
    conv = client.post("/api/conversations", json={"title": "企微客户群归档"}).json()
    cid = conv["id"]

    # 1. Mint a conversation-scoped ingest key; raw token is shown once and omitted on listing.
    created = client.post(
        f"/api/conversations/{cid}/ingest-streams",
        json={"name": "企微会话存档同步", "default_provider": "wecom"},
    )
    assert created.status_code == 201, created.text
    stream = created.json()
    raw_key = stream["token"]
    assert raw_key.startswith("cvk_")
    listed = client.get(f"/api/conversations/{cid}/ingest-streams").json()
    assert listed["can_manage"] is True
    assert len(listed["items"]) == 1
    assert "token" not in listed["items"][0]

    headers = {"Authorization": f"Bearer {raw_key}"}

    # 2. Consumer reads initial checkpoint state.
    st0 = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers)
    assert st0.status_code == 200, st0.text
    assert st0.json()["cursor"] is None
    assert st0.json()["ingested_messages"] == 0

    # 3. Single-request binary upload with SHA-256 verification + idempotent retry before message bind.
    pdf_bytes = b"%PDF-1.4\n%wecom contract fixture\n" + b"A" * 4096
    pdf_sha = hashlib.sha256(pdf_bytes).hexdigest()
    up1 = anon.post(
        f"/api/conversations/{cid}/ingest/files",
        params={"filename": "采购合同.pdf", "sha256": pdf_sha, "idempotency_key": "wc_1001:0"},
        content=pdf_bytes,
        headers={**headers, "Content-Type": "application/pdf"},
    )
    assert up1.status_code == 201, up1.text
    att1_id = up1.json()["attachment_id"]
    assert up1.json()["replayed"] is False

    replay_up = anon.post(
        f"/api/conversations/{cid}/ingest/files",
        params={"filename": "采购合同.pdf", "sha256": pdf_sha, "idempotency_key": "wc_1001:0"},
        content=pdf_bytes,
        headers=headers,
    )
    assert replay_up.status_code == 200
    assert replay_up.json()["attachment_id"] == att1_id
    assert replay_up.json()["replayed"] is True

    # 4. Batch commit messages + reply chain + cursor checkpoint in one atomic call.
    b1 = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "provider": "wecom",
            "external_chat_id": "wr_cust_01",
            "cursor": "1002",
            "expected_cursor_version": st0.json()["cursor_version"],
            "messages": [
                {
                    "external_message_id": "wc_1001",
                    "sent_at": "2026-12-06T15:00:00+08:00",
                    "sender": {"id": "zhangsan", "name": "张三"},
                    "text": "请查收最新采购合同",
                    "attachment_ids": [att1_id],
                },
                {
                    "external_message_id": "wc_1002",
                    "sent_at": "2026-12-06T15:02:00+08:00",
                    "sender": {"id": "lisi", "name": "李四"},
                    "text": "收到，法务今天审完",
                    "reply_to_external_id": "wc_1001",
                },
            ],
        },
    )
    assert b1.status_code == 200, b1.text
    assert b1.json()["inserted"] == 2
    assert b1.json()["skipped"] == 0
    assert b1.json()["cursor"] == "1002"

    # 5. Local SHA-256 blob clone for repeated file forwarding (distinct storage_key for safe deletion).
    reused = anon.post(
        f"/api/conversations/{cid}/ingest/files/reuse",
        headers=headers,
        json={"sha256": pdf_sha, "size_bytes": len(pdf_bytes), "filename": "采购合同-转发副本.pdf"},
    )
    assert reused.status_code == 201, reused.text
    att2_id = reused.json()["attachment_id"]
    assert att2_id != att1_id

    # 6. Overlapping replay batch: wc_1002 is skipped idempotently while wc_1003 inserts and cursor advances.
    b2 = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "provider": "wecom",
            "external_chat_id": "wr_cust_01",
            "cursor": "1003",
            "expected_cursor_version": b1.json()["cursor_version"],
            "messages": [
                {
                    "external_message_id": "wc_1002",
                    "sender": {"id": "lisi", "name": "李四"},
                    "text": "收到，法务今天审完",
                },
                {
                    "external_message_id": "wc_1003",
                    "sender": {"id": "wangwu", "name": "王五"},
                    "text": "我也备份一份合同",
                    "attachment_ids": [att2_id],
                    "reply_to_external_id": "wc_1002",
                },
            ],
        },
    )
    assert b2.status_code == 200, b2.text
    assert b2.json()["inserted"] == 1
    assert b2.json()["skipped"] == 1
    assert b2.json()["cursor"] == "1003"

    # 7. Heartbeat cursor advance when a consumer batch filtered out all non-message events.
    b3 = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={"cursor": "1050", "expected_cursor_version": b2.json()["cursor_version"], "messages": []},
    )
    assert b3.status_code == 200
    assert b3.json()["cursor"] == "1050"

    msgs = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert len(msgs) == 3
    assert msgs[0]["source"]["kind"] == "im"
    assert msgs[0]["source"]["provider"] == "wecom"
    assert msgs[0]["source"]["sender"]["display_name"] == "张三"
    assert msgs[1]["reply_to"]["message_id"] == msgs[0]["id"]
    assert msgs[2]["reply_to"]["message_id"] == msgs[1]["id"]

    # Deleting message #1 must not break attachment download on message #3 (independent storage_key).
    assert client.delete(f"/api/messages/{msgs[0]['id']}").status_code == 200
    dl = client.get(f"/api/attachments/{att2_id}/content")
    assert dl.status_code == 200
    assert dl.content == pdf_bytes


def test_ingest_key_fencing_chunked_upload_and_revocation(client, anon):
    c1 = client.post("/api/conversations", json={"title": "目标会话"}).json()["id"]
    c2 = client.post("/api/conversations", json={"title": "其他会话"}).json()["id"]

    st = client.post(f"/api/conversations/{c1}/ingest-streams", json={"name": "日志流"}).json()
    headers = {"Authorization": f"Bearer {st['token']}"}

    # Strict fencing: cvk_ cannot read messages, list conversations, or write to another conversation.
    assert anon.get("/api/conversations", headers=headers).status_code == 401
    assert anon.get(f"/api/conversations/{c1}/messages", headers=headers).status_code == 401
    assert anon.get(f"/api/conversations/{c2}/ingest/state", headers=headers).status_code == 403
    assert anon.post(
        f"/api/conversations/{c2}/ingest/messages",
        headers=headers,
        json={"cursor": "1", "messages": [{"external_message_id": "m1", "text": "cross-conv"}]},
    ).status_code == 403

    # Cannot hijack a web-uploaded staged attachment belonging to the human user.
    web_up = client.post(
        f"/api/conversations/{c1}/upload-sessions",
        json={"filename": "human.txt", "size_bytes": 5},
    ).json()
    client.put(
        f"/api/upload-sessions/{web_up['upload_id']}/chunks/0",
        content=b"hello",
        headers={"Content-Type": "application/octet-stream"},
    )
    web_att_id = client.post(f"/api/upload-sessions/{web_up['upload_id']}/complete").json()["attachment_id"]
    hijack = anon.post(
        f"/api/conversations/{c1}/ingest/messages",
        headers=headers,
        json={"messages": [{"external_message_id": "m_hijack", "text": "steal", "attachment_ids": [web_att_id]}]},
    )
    assert hijack.status_code == 403

    # Chunked upload session via cvk_ works end-to-end.
    payload = b"chunk-one-" + b"chunk-two!"
    sha = hashlib.sha256(payload).hexdigest()
    sess = anon.post(
        f"/api/conversations/{c1}/ingest/upload-sessions",
        headers=headers,
        json={"filename": "video.bin", "size_bytes": len(payload), "sha256": sha},
    )
    assert sess.status_code == 201, sess.text
    uid = sess.json()["upload_id"]
    r_c1 = anon.put(
        f"/api/conversations/{c1}/ingest/upload-sessions/{uid}/chunks/0",
        headers={**headers, "Content-Type": "application/octet-stream"},
        content=payload[:10],
    )
    assert r_c1.status_code == 200
    r_c2 = anon.put(
        f"/api/conversations/{c1}/ingest/upload-sessions/{uid}/chunks/10",
        headers={**headers, "Content-Type": "application/octet-stream"},
        content=payload[10:],
    )
    assert r_c2.status_code == 200
    done = anon.post(f"/api/conversations/{c1}/ingest/upload-sessions/{uid}/complete", headers=headers)
    assert done.status_code == 200, done.text
    chunked_att_id = done.json()["attachment_id"]

    ok_msg = anon.post(
        f"/api/conversations/{c1}/ingest/messages",
        headers=headers,
        json={"cursor": "9", "expected_cursor_version": 0, "messages": [{"external_message_id": "m_vid", "attachment_ids": [chunked_att_id]}]},
    )
    assert ok_msg.status_code == 200
    assert ok_msg.json()["inserted"] == 1

    # Revoking the ingest stream immediately blocks all further sink operations.
    rev = client.delete(f"/api/conversations/{c1}/ingest-streams/{st['id']}")
    assert rev.status_code == 200
    assert rev.json()["state"] == "revoked"
    assert anon.get(f"/api/conversations/{c1}/ingest/state", headers=headers).status_code == 401
    assert anon.post(
        f"/api/conversations/{c1}/ingest/messages",
        headers=headers,
        json={"cursor": "10", "messages": []},
    ).status_code == 401


def test_ingest_single_chat_binding_and_anti_flood_rate_limit(client, anon):
    cid = client.post("/api/conversations", json={"title": "企微精选沉淀"}).json()["id"]
    st = client.post(
        f"/api/conversations/{cid}/ingest-streams",
        json={"name": "研发群精选 Bot", "default_provider": "wecom"},
    ).json()
    headers = {"Authorization": f"Bearer {st['token']}"}

    # First external_chat_id locks the stream to that single group chat.
    first = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "external_chat_id": "wr_dev_core",
            "cursor": "100",
            "expected_cursor_version": 0,
            "messages": [{"external_message_id": "m_1", "text": "架构决议：代码走 GitHub，上下文走 Convault"}],
        },
    )
    assert first.status_code == 200, first.text
    assert first.json()["bound_chat_id"] == "wr_dev_core"

    # Attempting to dump another external group through the same stream is rejected with HTTP 409.
    mixed = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "external_chat_id": "wr_random_watercooler",
            "cursor": "101",
            "expected_cursor_version": first.json()["cursor_version"],
            "messages": [{"external_message_id": "m_other_1", "text": "别的群闲聊"}],
        },
    )
    assert mixed.status_code == 409

    # Up to 25 new IM messages/minute succeed (1 already inserted + 24 more = 25).
    fill = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "external_chat_id": "wr_dev_core",
            "cursor": "125",
            "expected_cursor_version": first.json()["cursor_version"],
            "messages": [{"external_message_id": f"m_{i}", "text": f"精选纪要 #{i}"} for i in range(2, 26)],
        },
    )
    assert fill.status_code == 200, fill.text
    assert fill.json()["inserted"] == 24

    # Unfiltered flood (> 25 new messages/min) is rejected with HTTP 429 + Retry-After.
    flood = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "external_chat_id": "wr_dev_core",
            "cursor": "126",
            "expected_cursor_version": fill.json()["cursor_version"],
            "messages": [{"external_message_id": "m_26", "text": "未筛选灌水"}],
        },
    )
    assert flood.status_code == 429
    assert flood.headers.get("Retry-After") == "60"

    # Replaying an already-ingested message or advancing cursor on filtered-out noise still works during cooldown!
    replay_and_cursor = anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={
            "external_chat_id": "wr_dev_core",
            "cursor": "180",
            "expected_cursor_version": fill.json()["cursor_version"],
            "messages": [{"external_message_id": "m_25", "text": "精选纪要 #25"}],
        },
    )
    assert replay_and_cursor.status_code == 200
    assert replay_and_cursor.json()["inserted"] == 0
    assert replay_and_cursor.json()["skipped"] == 1
    assert replay_and_cursor.json()["cursor"] == "180"
