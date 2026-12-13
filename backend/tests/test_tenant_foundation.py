"""Phase 0 multi-user schema foundation tests:
1. ContextVar + after_begin fail-closed isolation & survival across mid-session db.commit()
2. End-to-end physical isolation between two provisioned users (`u_1` and `u_2`)
3. Exact schema parity between legacy `0001..0029 -> c0001` migrated `u_1` and fresh `t0001` `u_2`
4. Static guard ensuring raw SQL `text(...)` always qualifies `core.*` tables
"""

from __future__ import annotations

import ast
import re
from pathlib import Path

import pytest
from alembic import command
from alembic.config import Config
from fastapi.testclient import TestClient
from sqlalchemy import create_engine, select, text
from sqlalchemy.exc import ProgrammingError

from app import migrations, provisioner
from app.db import control_session, session_scope, tenant_context
from app.models import CORE_TABLE_NAMES, Conversation, User
from app.security import hash_password

from .conftest import ADMIN_PASSWORD, BACKEND, TEST_DB, _ensure_database, login, new_conversation, provision_user


def test_tenant_context_fail_closed_and_survives_mid_session_commit(settings):
    # Without an active tenant context, querying any tenant table MUST fail closed.
    with control_session() as db:
        with pytest.raises(ProgrammingError):
            db.scalars(select(Conversation)).all()

    # Inside a tenant context, `after_begin` must re-apply `SET LOCAL search_path` even after `db.commit()`.
    with tenant_context(1, "u_1"):
        with session_scope() as db:
            c = Conversation(title="提交前")
            db.add(c)
            db.commit()  # ends transaction 1 -> new transaction starts below
            got = db.get(Conversation, c.id)
            assert got is not None and got.title == "提交前"


def test_two_tenants_physically_isolated_over_http(app, client, settings):
    bob = provision_user(settings.database_url, "bob", "bob-password-123")
    assert bob["schema"] == "u_2"

    c_admin = new_conversation(client, "管理员机密方案")

    with TestClient(app) as bob_client:
        r = bob_client.post("/api/auth/login", json={"username": "bob", "password": "bob-password-123"})
        assert r.status_code == 200, r.text
        bob_client.headers["X-CSRF-Token"] = bob_client.cookies.get("cv_csrf")

        # Bob cannot list, search, or fetch Admin's conversation.
        assert bob_client.get("/api/conversations").json()["items"] == []
        assert bob_client.get(f"/api/conversations/{c_admin['id']}").status_code == 404
        assert bob_client.get("/api/search", params={"q": "机密方案"}).json()["items"] == []

        c_bob = new_conversation(bob_client, "Bob 的私人记录")
        assert [x["id"] for x in bob_client.get("/api/conversations").json()["items"]] == [c_bob["id"]]

    # Admin cannot see Bob's conversation either.
    assert [x["id"] for x in client.get("/api/conversations").json()["items"]] == [c_admin["id"]]
    assert client.get(f"/api/conversations/{c_bob['id']}").status_code == 404
    assert client.get("/api/search", params={"q": "私人记录"}).json()["items"] == []


def _schema_signature(conn, schema: str) -> dict:
    def norm(s: str | None) -> str | None:
        if s is None:
            return None
        return re.sub(rf"\b{re.escape(schema)}\.", "<SCHEMA>.", s)

    tables = sorted(
        r[0]
        for r in conn.execute(
            text("SELECT tablename FROM pg_tables WHERE schemaname = :sc AND tablename <> 'alembic_version'"),
            {"sc": schema},
        )
    )
    columns = sorted(
        (r[0], r[1], r[2], r[3], r[4], norm(r[5]), norm(r[6]))
        for r in conn.execute(
            text("""
                SELECT table_name, column_name, data_type, character_maximum_length,
                       is_nullable, column_default, generation_expression
                FROM information_schema.columns
                WHERE table_schema = :sc AND table_name <> 'alembic_version'
            """),
            {"sc": schema},
        )
    )
    indexes = sorted(
        (r[0], r[1], norm(r[2]))
        for r in conn.execute(
            text("""
                SELECT tablename, indexname, indexdef
                FROM pg_indexes
                WHERE schemaname = :sc AND tablename <> 'alembic_version'
            """),
            {"sc": schema},
        )
    )
    constraints = sorted(
        (r[0], r[1], r[2], norm(r[3]))
        for r in conn.execute(
            text("""
                SELECT cls.relname, con.conname, con.contype, pg_get_constraintdef(con.oid)
                FROM pg_constraint con
                JOIN pg_class cls ON cls.oid = con.conrelid
                JOIN pg_namespace nsp ON nsp.oid = cls.relnamespace
                WHERE nsp.nspname = :sc AND cls.relname <> 'alembic_version'
            """),
            {"sc": schema},
        )
    )
    return {"tables": tables, "columns": columns, "indexes": indexes, "constraints": constraints}


def test_legacy_0029_upgrade_parity_with_fresh_t0001():
    """Verify that migrating a legacy 0001..0029 DB (`u_1`) produces the EXACT same schema as
    provisioning a fresh user (`u_2`) via `alembic_tenant` (`t0001`)."""
    base, name = TEST_DB.rsplit("/", 1)
    parity_url = f"{base}/{name}_parity"
    _ensure_database(parity_url)
    eng = create_engine(parity_url)
    try:
        with eng.begin() as c:
            for sc in [r[0] for r in c.execute(text(
                "SELECT schema_name FROM information_schema.schemata WHERE schema_name = 'core' OR schema_name LIKE 'u_%'"
            ))]:
                c.exec_driver_sql(f'DROP SCHEMA IF EXISTS "{sc}" CASCADE')
            c.execute(text("DROP SCHEMA public CASCADE; CREATE SCHEMA public;"))

        # 1. Run legacy 0001..0029 in `public`, seed one admin user + one conversation.
        legacy_cfg = Config(str(BACKEND / "alembic.ini"))
        legacy_cfg.set_main_option("script_location", str(BACKEND / "alembic"))
        legacy_cfg.attributes["database_url"] = parity_url
        command.upgrade(legacy_cfg, "head")

        with eng.begin() as c:
            c.execute(
                text("INSERT INTO public.users (username, password_hash, created_at, password_changed_at) "
                     "VALUES ('legacy_admin', :pw, now(), now())"),
                {"pw": hash_password(ADMIN_PASSWORD)},
            )
            c.execute(
                text("INSERT INTO public.conversations (id, title, created_at, updated_at, last_seq, "
                     "message_count, attachment_count, attachment_bytes, created_via) "
                     "VALUES ('conv_legacy_1', '历史会话', now(), now(), 0, 0, 0, 0, 'web')"),
            )

        # 2. Run new dual-chain upgrade_all(): zero-copy move into core + u_1.
        schemas = migrations.upgrade_all(parity_url)
        assert schemas == ["u_1"]

        # 3. Provision a brand-new user u_2 via t0001_tenant_baseline.
        with eng.begin() as c:
            uid2 = c.execute(
                text("INSERT INTO core.users (username, password_hash, role, status, tenant_schema, tenant_key, "
                     "created_at, password_changed_at) VALUES ('fresh_user', :pw, 'user', 'provisioning', 'u_2', "
                     "'freshkey', now(), now()) RETURNING id"),
                {"pw": hash_password("pw-1234567890")},
            ).scalar()
            assert uid2 == 2
        provisioner.provision_user_schema(parity_url, 2, "u_2")

        # 4. Assert legacy data survived in u_1, public has zero tables, and u_1 == u_2 structurally.
        with eng.connect() as c:
            assert c.execute(text("SELECT title FROM u_1.conversations WHERE id = 'conv_legacy_1'")).scalar() == "历史会话"
            pub_tables = [r[0] for r in c.execute(text("SELECT tablename FROM pg_tables WHERE schemaname = 'public'"))]
            assert pub_tables == [], f"public schema must contain zero tables after migration: {pub_tables}"
            sig_u1 = _schema_signature(c, "u_1")
            sig_u2 = _schema_signature(c, "u_2")
            assert sig_u1["tables"] == sig_u2["tables"]
            assert sig_u1["columns"] == sig_u2["columns"]
            assert sig_u1["indexes"] == sig_u2["indexes"]
            assert sig_u1["constraints"] == sig_u2["constraints"]
    finally:
        eng.dispose()


def test_raw_sql_text_qualifies_core_tables():
    """Static guard: raw SQL `text(...)` in backend/app must reference core tables as `core.<table>`."""
    core_pat = re.compile(
        r"\b(?:FROM|JOIN|INTO|UPDATE)\s+(?!core\.)(" + "|".join(re.escape(t) for t in CORE_TABLE_NAMES) + r")\b",
        re.IGNORECASE,
    )
    app_dir = BACKEND / "app"
    violations: list[str] = []
    for path in sorted(app_dir.rglob("*.py")):
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call):
                fn = node.func
                name = fn.id if isinstance(fn, ast.Name) else (fn.attr if isinstance(fn, ast.Attribute) else "")
                if name in ("text", "exec_driver_sql") and node.args and isinstance(node.args[0], ast.Constant) and isinstance(node.args[0].value, str):
                    m = core_pat.search(node.args[0].value)
                    if m:
                        violations.append(f"{path.relative_to(BACKEND)}:{node.lineno}: unqualified core table {m.group(1)!r}")
    assert violations == [], "Unqualified core table(s) in raw SQL:\n" + "\n".join(violations)


def test_legacy_owner_survives_role_changes_and_never_falls_back(settings):
    from app import clock
    from app.tenant import legacy_tenant, resolve_tenant_for_secret

    provision_user(settings.database_url, "new-admin", "password-12345", role="admin")
    with control_session() as db:
        original = db.get(User, 1)
        original.role = "user"
        db.flush()
        legacy = resolve_tenant_for_secret(db, "cvt_" + "a" * 25)
        assert legacy and legacy.user_id == original.id
        original.disabled_at = clock.now()
        db.flush()
        assert legacy_tenant(db) is None
        db.delete(original)
        db.flush()
        assert legacy_tenant(db) is None
