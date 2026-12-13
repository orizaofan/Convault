"""Regression coverage for source identity, checkpoint concurrency and upload ownership."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

import pytest
from alembic import command
from sqlalchemy import text
from sqlalchemy.exc import IntegrityError

from app import migrations
from app.db import session_scope
from app.services import conversation_ingest as ingest
from app.services.conversations import NotFound


def setup_stream(client):
    cid = client.post("/api/conversations", json={"title": "Ingest integrity"}).json()["id"]
    response = client.post(f"/api/conversations/{cid}/ingest-streams", json={"name": "sync"})
    assert response.status_code == 201, response.text
    stream = response.json()
    return cid, stream, {"Authorization": f"Bearer {stream['token']}"}


def send(anon, cid, headers, messages, **kwargs):
    return anon.post(
        f"/api/conversations/{cid}/ingest/messages",
        headers=headers,
        json={"messages": messages, **kwargs},
    )


@pytest.mark.parametrize("dimension", ["external_chat_id", "provider"])
def test_replies_and_dedupe_respect_source_boundaries(client, anon, dimension):
    cid, stream, headers = setup_stream(client)
    sources = ("chat-a", "chat-b") if dimension == "external_chat_id" else ("wecom", "feishu")
    parents = []
    for source in sources:
        if dimension == "external_chat_id" and parents:
            # Pre-binding releases could store several chats in one stream. Simulate
            # that legacy history, then let the new policy bind this stream to chat B.
            with session_scope() as db:
                db.execute(text("UPDATE conversation_ingest_streams SET bound_chat_id=NULL WHERE id=:id"),
                           {"id": stream["id"]})
        body = [{"external_message_id": "same-id", "text": source}]
        result = send(anon, cid, headers, body, **{dimension: source})
        assert result.status_code == 200, result.text
        assert result.json()["inserted"] == 1
        parents.append(result.json()["results"][0]["message_id"])
        replay = send(anon, cid, headers, body, **{dimension: source})
        assert replay.status_code == 200, replay.text
        assert replay.json()["skipped"] == 1
    assert parents[0] != parents[1]
    reply = send(anon, cid, headers, [{
        "external_message_id": "reply", "text": "reply", "reply_to_external_id": "same-id",
    }], **{dimension: sources[1]})
    assert reply.status_code == 200, reply.text
    messages = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert len(messages) == 3
    assert messages[-1]["reply_to_message_id"] == parents[1]


def test_legacy_message_identity_is_still_deduplicated(client, anon):
    cid, stream, headers = setup_stream(client)
    body = [{"external_message_id": "legacy", "text": "already imported"}]
    first = send(anon, cid, headers, body, provider="wecom", external_chat_id="chat")
    assert first.status_code == 200, first.text
    mid = first.json()["results"][0]["message_id"]
    old_client_id = "ing:" + ingest.sha256_hex(f"{stream['id']}\x00chat\x00legacy")[:48]
    with session_scope() as db:
        db.execute(text("UPDATE messages SET client_message_id=:key WHERE id=:id"), {"key": old_client_id, "id": mid})
    retry = send(anon, cid, headers, body, provider="wecom", external_chat_id="chat")
    assert retry.status_code == 200, retry.text
    assert retry.json()["skipped"] == 1
    other = send(anon, cid, headers, body, provider="feishu", external_chat_id="chat")
    assert other.status_code == 200, other.text
    assert other.json()["inserted"] == 1


@pytest.mark.parametrize("empty", [False, True])
def test_delayed_retry_cannot_rewind_checkpoint(client, anon, empty):
    cid, _, headers = setup_stream(client)
    old_messages = [] if empty else [{"external_message_id": "a", "text": "a"}]
    first = send(anon, cid, headers, old_messages, cursor="offset-a", expected_cursor_version=0)
    assert first.status_code == 200, first.text
    second = send(anon, cid, headers, [{"external_message_id": "b", "text": "b"}],
                  cursor="offset-b", expected_cursor_version=first.json()["cursor_version"])
    assert second.status_code == 200, second.text
    retry = send(anon, cid, headers, old_messages, cursor="offset-a", expected_cursor_version=0)
    assert retry.status_code == 409, retry.text
    state = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers).json()
    assert state["cursor"] == "offset-b"
    assert state["cursor_version"] == 2


def test_stale_writer_is_atomic_and_can_resume(client, anon):
    cid, _, headers = setup_stream(client)
    first = send(anon, cid, headers, [{"external_message_id": "a", "text": "a"}],
                 cursor="100", expected_cursor_version=0)
    assert first.status_code == 200, first.text
    batch = [{"external_message_id": "b", "text": "b"}]
    stale = send(anon, cid, headers, batch, cursor="200", expected_cursor_version=0)
    assert stale.status_code == 409, stale.text
    assert len(client.get(f"/api/conversations/{cid}/messages").json()["items"]) == 1
    state = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers).json()
    resumed = send(anon, cid, headers, batch, cursor="200", expected_cursor_version=state["cursor_version"])
    assert resumed.status_code == 200, resumed.text
    assert resumed.json()["inserted"] == 1
    assert resumed.json()["cursor_version"] == 2


def test_concurrent_checkpoint_writers_have_one_winner(client, anon):
    cid, _, headers = setup_stream(client)
    barrier = Barrier(2)

    def commit(label):
        barrier.wait(timeout=10)
        return send(anon, cid, headers, [{"external_message_id": label, "text": label}],
                    cursor=label, expected_cursor_version=0)

    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(commit, ["writer-a", "writer-b"]))
    assert sorted(r.status_code for r in responses) == [200, 409]
    winner = next(r.json() for r in responses if r.status_code == 200)
    state = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers).json()
    assert state["cursor_version"] == 1
    assert state["cursor"] == winner["cursor"]
    messages = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert len(messages) == 1
    assert messages[0]["id"] == winner["results"][0]["message_id"]


def test_cursor_requires_version_and_invalid_batch_does_not_advance(client, anon):
    cid, _, headers = setup_stream(client)
    missing = send(anon, cid, headers, [], cursor="100")
    assert missing.status_code == 400, missing.text
    assert "expected_cursor_version" in missing.text
    invalid = send(anon, cid, headers, [
        {"external_message_id": "a", "text": "a"},
        {"external_message_id": " ", "text": "invalid"},
    ], cursor="100", expected_cursor_version=0)
    assert invalid.status_code == 400, invalid.text
    state = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers).json()
    assert state["cursor"] is None
    assert state["cursor_version"] == 0
    assert client.get(f"/api/conversations/{cid}/messages").json()["items"] == []


@pytest.mark.parametrize(("error", "status"), [
    (PermissionError("ingest token expired or revoked"), 401),
    (ingest.ArchivedConflict("target conversation is archived"), 409),
    (NotFound("conversation removed"), 404),
])
def test_upload_commit_rejection_cleans_partial(client, anon, settings, monkeypatch, error, status):
    cid, _, headers = setup_stream(client)
    original = ingest.verify_ingest_bearer
    calls = 0

    def reject_before_commit(db, raw, conversation_id):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise error
        return original(db, raw, conversation_id)

    monkeypatch.setattr(ingest, "verify_ingest_bearer", reject_before_commit)
    result = anon.post(f"/api/conversations/{cid}/ingest/files", headers=headers,
                       params={"filename": "partial.bin"}, content=b"x" * 8192)
    assert result.status_code == status, result.text
    assert not list(settings.tmp_dir.glob("upload-*.part"))
    with session_scope() as db:
        assert db.scalar(text("SELECT count(*) FROM attachments")) == 0


def test_upload_owner_constraint_rejects_zero_or_multiple_owners(client, anon):
    cid, stream, headers = setup_stream(client)
    response = anon.post(f"/api/conversations/{cid}/ingest/upload-sessions", headers=headers,
                         json={"filename": "owned.bin", "size_bytes": 1})
    assert response.status_code == 201, response.text
    uid = response.json()["upload_id"]
    for assignment in ("ingest_stream_id=NULL", "user_id=1"):
        with pytest.raises(IntegrityError), session_scope() as db:
            db.execute(text(f"UPDATE upload_sessions SET {assignment} WHERE id=:id"), {"id": uid})
    with session_scope() as db:
        assert db.scalar(text("SELECT ingest_stream_id FROM upload_sessions WHERE id=:id"), {"id": uid}) == stream["id"]


def test_migration_preserves_existing_web_upload_and_stream(client, anon, settings):
    cid, stream, headers = setup_stream(client)
    web = client.post(f"/api/conversations/{cid}/upload-sessions",
                      json={"filename": "existing.bin", "size_bytes": 1})
    assert web.status_code == 201, web.text
    cfg = migrations._cfg("alembic_tenant.ini", "alembic_tenant", settings.database_url, tenant_schema="u_1")
    command.downgrade(cfg, "t0013_conversation_ingest")
    command.upgrade(cfg, "head")
    state = anon.get(f"/api/conversations/{cid}/ingest/state", headers=headers)
    assert state.status_code == 200, state.text
    assert state.json()["stream_id"] == stream["id"]
    assert state.json()["cursor_version"] == 0
    uid = web.json()["upload_id"]
    uploaded = client.put(f"/api/upload-sessions/{uid}/chunks/0", content=b"a",
                          headers={"Content-Type": "application/octet-stream"})
    assert uploaded.status_code == 200, uploaded.text
    assert client.post(f"/api/upload-sessions/{uid}/complete").status_code == 200


def test_rotated_key_does_not_duplicate_history_or_review_content(client, anon):
    cid, _, headers = setup_stream(client)
    body = [{"external_message_id": "m1", "text": "token cvk_" + "x" * 30 + " pasted by a colleague"}]
    first = send(anon, cid, headers, body, provider="wecom", external_chat_id="room")
    # Text that merely looks like a key is the upstream bot's business, not a reason to reject the batch.
    assert first.status_code == 200, first.text
    assert first.json()["inserted"] == 1
    rotated = client.post(f"/api/conversations/{cid}/ingest-streams", json={"name": "sync (rotated)"})
    assert rotated.status_code == 201, rotated.text
    new_headers = {"Authorization": f"Bearer {rotated.json()['token']}"}
    replay = send(anon, cid, new_headers, body, provider="wecom", external_chat_id="room")
    assert replay.status_code == 200, replay.text
    assert replay.json()["skipped"] == 1 and replay.json()["inserted"] == 0
    own = send(anon, cid, new_headers, [{"external_message_id": "m2", "text": rotated.json()["token"]}],
               provider="wecom", external_chat_id="room")
    assert own.status_code == 400, own.text
    assert len(client.get(f"/api/conversations/{cid}/messages").json()["items"]) == 1
