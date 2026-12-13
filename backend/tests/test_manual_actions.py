"""Browser retries, including two workers and in-flight outbound delivery."""
import base64
from concurrent.futures import ThreadPoolExecutor
from threading import Event

from fastapi.testclient import TestClient

from app import clock
from app.main import create_app
from app.services import webhooks

from .conftest import ADMIN_PASSWORD, make_token, new_conversation
from .test_steward import claim, configure, finish
from .test_work import EXECUTOR


def test_login_captcha_rotation_and_expiry_across_workers(settings, monkeypatch):
    fake = clock.FakeClock()
    clock.set_clock(fake)
    monkeypatch.setattr("app.security.login_captcha._digits", lambda: "02345")
    path = "/api/auth/login"
    with TestClient(create_app(settings, init_db=False)) as a, TestClient(create_app(settings, init_db=False)) as b:
        bad = {"username": "admin", "password": "bad"}
        good = {**bad, "password": ADMIN_PASSWORD}
        assert not a.post(path + "/captcha", json={"username": "admin"}).json()["captcha"]
        assert a.post(path, json=bad).json().get("captcha") is None
        res = b.post(path, json=bad)
        assert res.status_code == 401 and res.headers["cache-control"] == "no-store"
        challenge = res.json()["captcha"]
        assert base64.b64decode(challenge["png"]).startswith(b"\x89PNG")
        assert set(challenge) == {"png", "id"}
        assert b.post(path + "/captcha", json={"username": "admin"}, headers={"Origin": "https://other.invalid"}).status_code == 403
        with monkeypatch.context() as patch:
            patch.setattr("app.api.routes_core.verify_password", lambda *_: (_ for _ in ()).throw(AssertionError()))
            assert a.post(path, json=good).status_code == 401
            stale = a.post(path + "/captcha", json={"username": "admin"}).json()["captcha"]
            fresh = b.post(path + "/captcha", json={"username": "admin"}).json()["captcha"]
            assert stale["id"] != fresh["id"]
            def attempt(nonce, code="02345"):
                r = a.post(path, json={**good, "captcha_id": nonce, "captcha_answer": code})
                assert r.status_code == 401
                return r.json()["captcha"]["id"]
            nonce = attempt(stale["id"])
            nonce = attempt(nonce, "99999")
            fake.advance(seconds=121)
            nonce = attempt(nonce)
        once = {"captcha_id": nonce, "captcha_answer": "02345"}
        assert a.post(path, json={**bad, **once}).status_code == 401
        retry = b.post(path, json={**good, **once})
        assert retry.status_code == 401
        assert a.post(path, json={**good, **once, "captcha_id": retry.json()["captcha"]["id"]}).status_code == 200
        assert b.post(path, json=good).status_code == 200


def test_login_bucket_supports_long_ipv6_address(settings):
    from app.security.auth import LoginThrottle

    throttle = LoginThrottle(settings)
    address = "2001:0db8:ffff:ffff:ffff:ffff:ffff:ffff"
    key = throttle.keys(address, "a" * 60)[-1]
    assert len(key) <= 100 and key.startswith("ip_user:")
    assert key != throttle.keys(address, "b" * 60)[-1]


def test_manual_wake_reserves_before_delivery(client, settings, monkeypatch):
    settings.webhook_allow_private = True
    token = make_token(client, "Wake", [], permissions=EXECUTOR)
    path = f"/api/tokens/{token['id']}"
    assert client.put(path + "/webhook", json={"url": "http://127.0.0.1:9999/test", "auth_mode": "none"}).is_success
    entered, release = Event(), Event()
    calls = []

    def send(*args, **kwargs):
        calls.append(True)
        entered.set()
        assert release.wait(10)
        return True, 200, None

    monkeypatch.setattr(webhooks, "_send_http", send)
    with ThreadPoolExecutor(2) as pool:
        result = pool.submit(client.post, path + "/wake")
        try:
            assert entered.wait(10)
            assert client.post(path + "/wake").status_code == 429
        finally:
            release.set()
        assert result.result().is_success
    assert len(calls) == 1


def test_steward_only_wakes_once_per_pass(client, anon, monkeypatch):
    ex = make_token(client, "Steward", [], permissions=EXECUTOR)
    assignment = configure(client, ex, [new_conversation(client, "Review")["id"]])
    run = claim(anon, ex, assignment["assignment_id"])
    calls = []
    monkeypatch.setattr(webhooks, "enqueue_wake", lambda *args: calls.append(True))
    assert client.post("/api/steward/run-now").is_success
    assert not calls
    finish(anon, ex, run["run_id"])
    for _ in range(2):
        assert client.post("/api/steward/run-now").json()["due"]
    assert len(calls) == 1


def test_guard_migrations_preserve_existing_tokens(client, migrated_db):
    from alembic import command
    from sqlalchemy import text

    from app import migrations
    from app.db import get_engine

    token = make_token(client, "Keep", [], permissions=EXECUTOR)
    core = migrations._cfg("alembic_core.ini", "alembic_core", migrated_db)
    tenant = migrations._cfg("alembic_tenant.ini", "alembic_tenant", migrated_db, tenant_schema="u_1")

    def check(count):
        with get_engine().connect() as conn:
            assert conn.scalar(text("SELECT name FROM u_1.api_tokens WHERE id=:id"), {"id": token["id"]}) == "Keep"
            assert conn.scalar(text("""
                SELECT count(*) FROM information_schema.columns
                WHERE (table_schema='core' AND table_name='login_throttle' AND column_name IN ('captcha_digest','captcha_until'))
                   OR (table_schema='u_1' AND table_name='api_tokens' AND column_name IN ('manual_wake_until','test_wake_until'))
                   OR (table_schema='u_1' AND table_name='work_schedules' AND column_name='manual_run_until')
            """)) == count

    check(5)
    try:
        command.downgrade(tenant, "t0017_owner_approval")
        command.downgrade(core, "c0016")
        check(0)
    finally:
        migrations.upgrade_core(migrated_db)
        migrations.upgrade_tenant(migrated_db, "u_1")
    check(5)
