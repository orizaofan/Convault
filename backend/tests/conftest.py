"""Test fixtures. Requires a PostgreSQL server; set TEST_DATABASE_URL
(default: the docker dev database on 127.0.0.1:55432)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, text

from alembic import command
from app import clock as clock_mod
from app.config import Settings
from app.db import init_engine
from app.main import create_app
from app.worker import Worker

BACKEND = Path(__file__).resolve().parent.parent
ADMIN_PASSWORD = "test-password-123"
TEST_DB = os.environ.get("TEST_DATABASE_URL", "postgresql+psycopg://convault:devpass@127.0.0.1:55432/convault_test")


def _ensure_database(url: str) -> None:
    base, name = url.rsplit("/", 1)
    eng = create_engine(base + "/postgres", isolation_level="AUTOCOMMIT")
    with eng.connect() as c:
        if not c.scalar(text("SELECT 1 FROM pg_database WHERE datname=:n"), {"n": name}):
            c.execute(text(f'CREATE DATABASE "{name}"'))
    eng.dispose()


@pytest.fixture(scope="session")
def migrated_db() -> str:
    from app import migrations

    _ensure_database(TEST_DB)
    eng = create_engine(TEST_DB)
    with eng.begin() as c:
        extra = [
            r[0]
            for r in c.execute(
                text(
                    "SELECT schema_name FROM information_schema.schemata "
                    "WHERE schema_name = 'core' OR schema_name LIKE 'u_%' OR schema_name LIKE 's_%'"
                )
            )
        ]
        for sc in extra:
            c.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{sc}" CASCADE')
        c.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))
    eng.dispose()
    migrations.upgrade_core(TEST_DB)
    migrations.upgrade_tenant(TEST_DB, "u_1")
    return TEST_DB


@pytest.fixture
def settings(tmp_path: Path, migrated_db: str):
    from app.db import control_session, tenant_context
    from app.security import ensure_admin

    eng = create_engine(migrated_db)
    with eng.begin() as c:
        # Drop any extra tenant schemas created by multi-user or shared-space tests (keep u_1 for fast reuse).
        extra = [
            r[0]
            for r in c.execute(
                text(
                    "SELECT schema_name FROM information_schema.schemata "
                    "WHERE (schema_name LIKE 'u_%' AND schema_name <> 'u_1') OR schema_name LIKE 's_%'"
                )
            )
        ]
        for sc in extra:
            c.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{sc}" CASCADE')
        tables = [
            f'"{r[0]}"."{r[1]}"'
            for r in c.execute(
                text("SELECT schemaname, tablename FROM pg_tables WHERE schemaname IN ('core', 'u_1') AND tablename <> 'alembic_version'")
            )
        ]
        if tables:
            c.execute(text("TRUNCATE " + ", ".join(tables) + " RESTART IDENTITY CASCADE"))
    eng.dispose()
    s = Settings(
        database_url=migrated_db,
        data_dir=tmp_path / "data",
        public_base_url="http://testserver",
        admin_username="admin",
        admin_password=ADMIN_PASSWORD,
        max_upload_bytes=20 * 1024 * 1024,
        staging_cleanup_interval_seconds=0,
        maintenance_interval_seconds=0,
        # Generous for functional tests; dedicated tests check the limits with small values.
        max_active_exports=1000,
        max_live_exports_per_conversation=1000,
        export_min_free_bytes=0,
        upload_min_free_bytes=0,
        im_mock_enabled=True,
        inline_provisioning=True,
    )
    init_engine(s.database_url)
    with control_session() as db:
        admin = ensure_admin(db, s.admin_username, ADMIN_PASSWORD)
        assert admin is not None and admin.id == 1 and admin.tenant_schema == "u_1"
    with tenant_context(1, "u_1"):
        yield s


def provision_user(database_url: str, username: str, password: str, *, role: str = "user") -> dict:
    """Create and provision an additional isolated user (`u_2`, `u_3`, ...) for multi-tenant tests."""
    from app import provisioner
    from app.db import control_session, tenant_schema_for
    from app.models import User, new_tenant_key
    from app.security import hash_password

    with control_session() as db:
        u = User(
            username=username,
            password_hash=hash_password(password),
            role=role,
            status="provisioning",
            tenant_schema="__pending__",
            tenant_key=new_tenant_key(),
        )
        db.add(u)
        db.flush()
        u.tenant_schema = tenant_schema_for(u.id)
        uid, sc, tkey = u.id, u.tenant_schema, u.tenant_key
    provisioner.provision_user_schema(database_url, uid, sc)
    return {"id": uid, "username": username, "schema": sc, "tenant_key": tkey}


@pytest.fixture(autouse=True)
def _reset_clock():
    yield
    clock_mod.set_clock(clock_mod.Clock())


@pytest.fixture
def app(settings: Settings):
    return create_app(settings, init_db=False)


@pytest.fixture
def anon(app) -> TestClient:
    with TestClient(app) as c:
        yield c


def login(c: TestClient, password: str = ADMIN_PASSWORD, username: str = "admin") -> TestClient:
    r = c.post("/api/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200, r.text
    c.headers["X-CSRF-Token"] = c.cookies.get("cv_csrf")
    return c


@pytest.fixture
def client(app) -> TestClient:
    with TestClient(app) as c:
        yield login(c)


@pytest.fixture
def worker(app, settings) -> Worker:
    return Worker(settings, staging=app.state.staging, worker_id="test-worker")


def upload(c: TestClient, conv_id: str, name: str, data: bytes, mime: str = "application/octet-stream") -> dict:
    from urllib.parse import quote

    r = c.post(f"/api/conversations/{conv_id}/uploads?filename={quote(name)}", content=data, headers={"Content-Type": mime})
    assert r.status_code == 201, r.text
    return r.json()


def new_conversation(c: TestClient, title: str) -> dict:
    r = c.post("/api/conversations", json={"title": title})
    assert r.status_code == 201, r.text
    return r.json()


def send(c: TestClient, conv_id: str, text: str = "", attachment_ids: list[str] | None = None) -> dict:
    r = c.post(f"/api/conversations/{conv_id}/messages", json={"text": text, "attachment_ids": attachment_ids or []})
    assert r.status_code in (200, 201), r.text
    return r.json()


def make_token(c: TestClient, name: str = "agent", conversation_ids: list[str] | None = None, **extra) -> dict:
    """A scoped token via the web API, or (no conversation_ids) a legacy all-conversations token
    as it exists from before scopes, created directly in the database."""
    if conversation_ids is not None:
        r = c.post("/api/tokens", json={"name": name, "conversation_ids": conversation_ids, **extra})
        assert r.status_code == 201, r.text
        return r.json()
    from app.db import session_scope
    from app.security import create_api_token

    with session_scope() as db:
        t, raw = create_api_token(db, name, all_conversations=True)
        return {"id": t.id, "token": raw, "name": name}
