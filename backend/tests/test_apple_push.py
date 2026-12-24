"""Isolated personal alerts. No live database, account, Apple credential or network."""
import json
import uuid
from contextlib import nullcontext
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import ANY, Mock

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event, select
from sqlalchemy.orm import Session
from sqlalchemy.pool import StaticPool

from app import clock
from app.api import routes_work
from app.config import Settings
from app.db import tenant_context
from app.messaging import apple_push as push
from app.models import IOSPushDevice, User, WebSession, WorkItem, Conversation
from app.security.auth import Principal, require_user

PATH = "/api/ios/device"
TOKEN = "ab" * 32
BINDING = str(uuid.uuid4()).upper()
BODY = dict(token=TOKEN, binding=BINDING, topic="test.app", environment="development")


@pytest.fixture
def phone(tmp_path, monkeypatch):
    key = tmp_path / "test.p8"
    key.write_bytes(ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    cfg = Settings(data_dir=tmp_path, apns_key_file=key, apns_topic="test.app",
                   apns_team_id="TEST", apns_key_id="TEST", apns_environment="development")
    engine = create_engine("sqlite://", poolclass=StaticPool, connect_args={"check_same_thread": False},
                           execution_options={"schema_translate_map": {"core": None}})
    # Ignore the production PostgreSQL search_path hook only on this throwaway SQLite engine.
    @event.listens_for(engine, "before_cursor_execute", retval=True)
    def sqlite_path(conn, cursor, statement, parameters, context, many):
        if statement.startswith("SET LOCAL search_path TO "):
            return "SELECT 1", ()
        return statement, parameters

    for table in [User, WebSession, IOSPushDevice]:
        table.__table__.create(engine)
    with Session(engine) as db, tenant_context(1):
        db.add(User(id=1, username="sample", password_hash="unused", tenant_schema="u_1"))
        for sid in ("login", "other"):
            db.add(WebSession(id=sid, user_id=1, expires_at=clock.now() + timedelta(days=1)))
        db.flush()
        principal = Principal("user", user_id=1, session_id="login")
        app = FastAPI()
        app.state.settings = cfg
        app.include_router(routes_work.router)
        app.dependency_overrides[require_user] = lambda: principal
        for mod in (routes_work, push):
            monkeypatch.setattr(mod, "session_scope", lambda: nullcontext(db))
        work = WorkItem(id="work_1", conversation_id="conv_1", status="waiting_for_user", title="secret task",
                        waiting={"question_id": "message", "expires_at": (clock.now() + timedelta(hours=1)).isoformat()})
        room = Conversation(id="conv_1", title="secret room")
        original = db.get
        def get(cls, ident, **kwargs):
            if cls in (Conversation, WorkItem):
                return work if cls is WorkItem else room
            return original(cls, ident, **kwargs)
        monkeypatch.setattr(db, "get", get)
        jobs = []
        def enqueue(session, kind, payload):
            assert session is db and kind == push.JOB_KIND
            jobs.append(payload)
        monkeypatch.setattr(push.jobs, "enqueue", enqueue)
        transport = Mock()
        transport.handle_request.return_value = push.httpx2.Response(200)
        transport_factory = Mock(return_value=transport)
        monkeypatch.setattr(push.httpx2, "HTTPTransport", transport_factory)
        delivery = push.Delivery(cfg)
        yield SimpleNamespace(cfg=cfg, delivery=delivery, db=db, user=principal, client=TestClient(app), work=work, room=room,
                              jobs=jobs, transport=transport, factory=transport_factory)
        delivery.close()
    engine.dispose()


def issue(p):
    assert p.client.put(PATH, json=BODY).status_code == 200
    push.queue(p.db, p.cfg, p.work, "question", "message")
    return p.jobs[-1]


def test_opt_in_and_scope(phone):
    p = phone
    for changes in [dict(token="foo"), dict(binding="a"), dict(topic="other"), dict(environment="production")]:
        assert p.client.put(PATH, json=BODY | changes).status_code == 400
    p.user.space_id = 1
    assert p.client.put(PATH, json=BODY).status_code == 403
    p.user.space_id = None
    p.user.user_id = 2
    assert p.client.put(PATH, json=BODY).status_code == 401
    p.user.user_id = 1
    p.cfg.apns_key_file = None
    assert p.client.put(PATH, json=BODY).status_code == 503
    push.queue(p.db, p.cfg, p.work, "question", "message")
    assert not p.jobs


def test_registered_delivery(phone):
    p = phone
    job = issue(p)
    assert p.client.put(PATH, json=BODY).status_code == 200
    row = p.db.scalars(select(IOSPushDevice)).one()
    assert TOKEN not in row.token_box and row.id == job["device"]
    p.delivery.deliver(job)
    p.factory.assert_called_once_with(http1=False, http2=True, trust_env=False, limits=ANY)
    request = p.transport.handle_request.call_args.args[0]
    assert str(request.url) == "https://api.sandbox.push.apple.com/3/device/" + TOKEN
    assert request.headers["apns-topic"] == "test.app" and request.headers["apns-push-type"] == "alert"
    assert request.headers["authorization"].startswith("bearer ")
    assert json.loads(request.content) == {"aps": {"alert": {"title": "Convault", "body": "有任务等你回答。"},
                                          "thread-id": "cv.tasks"}, "screen": "tasks", "binding": BINDING}
    assert all(text not in str(job) for text in (TOKEN, "secret", BINDING, "login"))


def test_revoke_replace_and_logout(phone):
    p = phone
    old = issue(p)
    p.user.session_id = "other"
    new = issue(p)
    assert new["device"] != old["device"]
    p.delivery.deliver(old)
    p.db.get(WebSession, "other").revoked_at = clock.now()
    p.delivery.deliver(new)
    assert p.client.delete(PATH).status_code == 401
    p.user.session_id = "login"
    again = issue(p)
    assert p.client.delete(PATH).status_code == 200
    p.delivery.deliver(again)
    assert not p.factory.called


def test_skip_stale_or_hidden(phone):
    p = phone
    job = issue(p)
    with tenant_context(2):
        p.delivery.deliver(job)
    with tenant_context(None, space_id=2):
        push.queue(p.db, p.cfg, p.work, "question", "message")
        p.delivery.deliver(job)
    assert len(p.jobs) == 1
    p.delivery.deliver(job | {"expires": 0})
    p.delivery.deliver(job | {"event": "old"})
    p.room.archived_at = clock.now()
    p.delivery.deliver(job)
    p.room.archived_at = None
    p.work.status = "pending"
    p.delivery.deliver(job)
    push.queue(p.db, p.cfg, p.work, "approval", p.work.id)
    assert p.jobs == [job]
    p.delivery.deliver(job | {"kind": "approval", "event": p.work.id})  # unsupported old job
    for status in ("completed", "failed"):
        p.work.status = status
        p.work.latest_result_message_id = "message"
        p.work.result_seen_id = None
        assert push._current(p.work, job | {"kind": status})
        p.work.result_seen_id = "message"
        p.delivery.deliver(job | {"kind": status})
    assert not p.factory.called


def test_retry_then_invalid_token(phone):
    p = phone
    job = issue(p)
    p.transport.handle_request.side_effect = [ValueError(TOKEN), push.httpx2.Response(503), push.httpx2.Response(410)]
    for _ in range(2):
        with pytest.raises(RuntimeError, match="^APNs delivery failed$"):
            p.delivery.deliver(job)
    p.delivery.deliver(job)
    assert p.db.scalar(select(IOSPushDevice)) is None
    p.delivery.deliver(job)
    p.factory.assert_called_once()
    assert p.transport.handle_request.call_count == 3


def test_worker_reuses_transport_without_reusing_requests(phone):
    p = phone
    issue(p)
    for status in ("completed", "failed"):
        p.work.status = status
        p.work.latest_result_message_id = status + "-event"
        push.queue(p.db, p.cfg, p.work, status, p.work.latest_result_message_id)
        p.delivery.deliver(p.jobs[-1])
    p.factory.assert_called_once()
    requests = [call.args[0] for call in p.transport.handle_request.call_args_list]
    assert len(requests) == 2 and requests[0].headers["apns-id"] != requests[1].headers["apns-id"]
    assert [json.loads(r.content)["aps"]["alert"]["body"] for r in requests] == [
        push.ALERTS["completed"], push.ALERTS["failed"]]
    p.transport.close.assert_not_called()
    p.delivery.close()
    p.delivery.close()
    p.transport.close.assert_called_once()
