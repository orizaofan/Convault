"""Browser task creation can be safely retried after the successful response is lost."""

from concurrent.futures import ThreadPoolExecutor
from threading import Barrier

from alembic import command
from alembic.script import ScriptDirectory
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from app import clock, migrations
from app.db import session_scope
from app.models import WebWriteReceipt
from app.services.recorder import sweep_uploads

from .conftest import login, new_conversation, provision_user, upload


def test_web_work_retry_checks_request_and_survives_deleted_instruction(client):
    cid = new_conversation(client, "Retry")["id"]
    path = f"/api/conversations/{cid}/work-items"
    files = [upload(client, cid, name, name.encode()) for name in ("first.txt", "second.txt")]
    body = {"title": "Review", "instructions": "Read the file", "client_message_id": "browser-draft-revision",
            "attachment_ids": [files[0]["id"]]}

    def post(payload):
        response = client.post(path, json=payload)
        assert response.status_code == 201, response.text
        return response.json()

    original = post(body)
    assert not original["replayed"]
    wid = original["work_item"]["work_item_id"]
    replay = post(body)
    assert replay["replayed"] and replay["work_item"]["work_item_id"] == wid
    for change in ({"attachment_ids": [files[1]["id"]]}, {"instructions": "Other text"}):
        conflict = client.post(path, json={**body, **change})
        assert conflict.status_code == 409, conflict.text
    [instruction] = client.get(f"/api/conversations/{cid}/messages").json()["items"]
    assert [att["id"] for att in instruction["attachments"]] == [files[0]["id"]]
    [material] = replay["materials"]
    assert material["sha256"] == files[0]["sha256"]
    assert client.delete("/api/messages/" + instruction["id"]).status_code == 200

    replay = post(body)
    assert replay["replayed"] and replay["work_item"]["work_item_id"] == wid
    assert client.get(f"/api/conversations/{cid}/messages").json()["items"] == []
    assert [w["work_item_id"] for w in client.get(path).json()["items"]] == [wid]


def test_concurrent_web_work_creation_and_legacy_client(client, app):
    cid = new_conversation(client, "Concurrent")["id"]
    path = f"/api/conversations/{cid}/work-items"
    legacy = {"title": "Review", "instructions": "Hello"}
    body = {**legacy, "client_message_id": "same-revision"}
    barrier = Barrier(2)
    cookies = dict(client.cookies)
    csrf = client.headers["X-CSRF-Token"]

    def retry():
        with TestClient(app, base_url=str(client.base_url)) as session:
            session.cookies.update(cookies)
            session.headers["X-CSRF-Token"] = csrf
            barrier.wait(timeout=10)
            response = session.post(path, json=body)
            assert response.status_code == 201, response.text
            return response.json()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = [pool.submit(retry) for _ in range(2)]
        one, two = [result.result(timeout=20) for result in results]
    assert sorted((one["replayed"], two["replayed"])) == [False, True]
    assert one["work_item"]["work_item_id"] == two["work_item"]["work_item_id"]
    assert len(client.get(f"/api/conversations/{cid}/messages").json()["items"]) == 1

    # No retry key retains the original independent-create behavior.
    older = [client.post(path, json=legacy) for _ in range(2)]
    assert all(response.status_code == 201 for response in older)
    assert len({response.json()["work_item"]["work_item_id"] for response in older}) == 2


def test_rejected_work_creation_releases_retry_key(client):
    cid = new_conversation(client, "Rollback")["id"]
    path = f"/api/conversations/{cid}/work-items"
    body = {"title": "Review", "instructions": "Hello", "client_message_id": "failed-validation"}
    rejected = client.post(path, json={**body, "attachment_ids": ["att_missing"]})
    assert rejected.status_code == 400
    accepted = client.post(path, json=body)
    assert accepted.status_code == 201 and not accepted.json()["replayed"], accepted.text


def test_work_receipts_upgrade_existing_tenants_and_provision_new_tenant(client, app, migrated_db):
    provision_user(migrated_db, "existing", "test-password-existing")
    cid = new_conversation(client, "Before upgrade")["id"]
    for schema in ("u_1", "u_2"):
        cfg = migrations._cfg("alembic_tenant.ini", "alembic_tenant", migrated_db, tenant_schema=schema)
        command.downgrade(cfg, "t0001")
    assert migrations.upgrade_all(migrated_db) == ["u_1", "u_2"]
    provision_user(migrated_db, "new-owner", "test-password-new")
    assert migrations.upgrade_all(migrated_db) == ["u_1", "u_2", "u_3"]

    same_key = {"client_message_id": "same-key-in-two-tenants", "instructions": "Compute", "title": "Original"}
    first = client.post(f"/api/conversations/{cid}/work-items", json=same_key)
    assert first.status_code == 201
    with TestClient(app, base_url=str(client.base_url)) as other:
        login(other, "test-password-new", "new-owner")
        cid3 = new_conversation(other, "Separate workspace")["id"]
        second = other.post(f"/api/conversations/{cid3}/work-items", json={**same_key, "title": "Other"})
        assert second.status_code == 201
        assert first.json()["work_item"]["work_item_id"] != second.json()["work_item"]["work_item_id"]

    head = ScriptDirectory.from_config(cfg).get_current_head()
    eng = create_engine(migrated_db)
    try:
        with eng.connect() as conn:
            for schema, expected_receipts in (("u_1", 1), ("u_2", 0), ("u_3", 1)):
                assert conn.scalar(text(f"SELECT version_num FROM {schema}.alembic_version")) == head
                assert conn.scalar(text(f"SELECT count(*) FROM {schema}.web_write_receipts")) == expected_receipts
    finally:
        eng.dispose()


def test_receipt_lives_as_long_as_the_browser_draft(client, settings, worker):
    cid = new_conversation(client, "Lost response")["id"]
    body = {"client_message_id": "long-offline-retry", "instructions": "Read", "title": "Review"}
    response = client.post(f"/api/conversations/{cid}/work-items", json=body)
    assert response.status_code == 201
    wid = response.json()["work_item"]["work_item_id"]
    fake = clock.FakeClock()
    clock.set_clock(fake)
    fake.advance(days=29)
    sweep_uploads(settings, worker.store)
    with session_scope() as db:
        assert db.get(WebWriteReceipt, body["client_message_id"]).result_id == wid
    fake.advance(days=2)
    sweep_uploads(settings, worker.store)
    with session_scope() as db:
        assert db.get(WebWriteReceipt, body["client_message_id"]) is None
