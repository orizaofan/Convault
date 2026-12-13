"""Initialize the global `core` control-plane schema (fresh install or zero-copy migration from 0029).

Revision ID: c0001
Revises: None
Create Date: 2026-12-01

On an existing single-user database (at legacy revision `0029` in `public`), this migration moves
control-plane and global-ops tables into `core` and moves all 29 personal-workspace tables into
`u_<admin_id>` via metadata-only `ALTER TABLE ... SET SCHEMA` (zero data copy), stamping
`u_<admin_id>.alembic_version` to `t0001`.

On a fresh database, it creates `public.cv_fold()`, `pg_trgm`, and the `core.*` tables directly.
"""

from __future__ import annotations

from alembic import op
from sqlalchemy import text

from app.db import tenant_schema_for
from app.models import new_tenant_key
from app.services.fold_table import FROM, TO

revision = "c0001"
down_revision = None
branch_labels = None
depends_on = None

_CORE_MOVE_TABLES: tuple[str, ...] = (
    "users",
    "web_sessions",
    "login_throttle",
    "jobs",
    "worker_heartbeats",
    "im_connections",
    "chat_bindings",
    "inbound_events",
    "staged_objects",
)

_TENANT_MOVE_TABLES: tuple[str, ...] = (
    "api_tokens",
    "api_token_conversations",
    "download_grants",
    "share_links",
    "invitations",
    "invitation_acceptances",
    "conversations",
    "messages",
    "attachments",
    "attachment_contents",
    "attachment_text_chunks",
    "upload_sessions",
    "idempotency_records",
    "exports",
    "export_items",
    "work_items",
    "work_schedules",
    "work_runs",
    "executor_status",
    "steward_assignments",
    "steward_runs",
    "steward_operations",
    "steward_requests",
    "steward_proposals",
    "steward_memory",
    "steward_memory_revisions",
    "file_transfers",
    "file_transfer_items",
    "tool_traces",
)


def _pg_lit(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def _ensure_public_helpers(conn) -> None:  # noqa: ANN001
    conn.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public")
    exists = conn.execute(text("SELECT to_regprocedure('public.cv_fold(text)') IS NOT NULL")).scalar()
    if not exists:
        op.execute(
            f"CREATE FUNCTION public.cv_fold(t text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE "
            f"AS $fold$ SELECT translate(t, {_pg_lit(FROM)}, {_pg_lit(TO)}) $fold$"
        )


def _create_signup_invitations(conn) -> None:  # noqa: ANN001
    conn.exec_driver_sql("""
        CREATE TABLE core.signup_invitations (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            created_by_user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            note VARCHAR(200),
            max_uses INTEGER NOT NULL DEFAULT 1,
            use_count INTEGER NOT NULL DEFAULT 0,
            default_quota_bytes BIGINT,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ
        )
    """)


def _upgrade_from_legacy_public(conn) -> None:  # noqa: ANN001
    rev = conn.execute(text("SELECT version_num FROM public.alembic_version LIMIT 1")).scalar()
    if rev != "0029":
        raise RuntimeError(
            f"Refusing multi-user migration: legacy public.alembic_version is {rev!r}, expected '0029'. "
            "Run legacy migrations to 0029 first."
        )

    # Drop the single cross-schema FK before separating core.chat_bindings from u_<id>.conversations.
    conn.exec_driver_sql(
        "ALTER TABLE public.chat_bindings DROP CONSTRAINT IF EXISTS chat_bindings_conversation_id_fkey"
    )

    for tbl in _CORE_MOVE_TABLES:
        conn.exec_driver_sql(f"ALTER TABLE public.{tbl} SET SCHEMA core")

    conn.exec_driver_sql("""
        ALTER TABLE core.users
            ADD COLUMN role VARCHAR(20) NOT NULL DEFAULT 'user',
            ADD COLUMN status VARCHAR(20) NOT NULL DEFAULT 'active',
            ADD COLUMN disabled_at TIMESTAMPTZ,
            ADD COLUMN tenant_schema VARCHAR(63),
            ADD COLUMN tenant_key VARCHAR(16),
            ADD COLUMN storage_quota_bytes BIGINT
    """)

    user_ids = [r[0] for r in conn.execute(text("SELECT id FROM core.users ORDER BY id")).all()]
    admin_id: int | None = user_ids[0] if user_ids else None
    used_keys: set[str] = set()
    for idx, uid in enumerate(user_ids):
        tkey = new_tenant_key()
        while tkey in used_keys:
            tkey = new_tenant_key()
        used_keys.add(tkey)
        schema = tenant_schema_for(uid)
        role = "admin" if idx == 0 else "user"
        conn.execute(
            text("UPDATE core.users SET role = :role, tenant_schema = :schema, tenant_key = :tkey WHERE id = :uid"),
            {"role": role, "schema": schema, "tkey": tkey, "uid": uid},
        )

    conn.exec_driver_sql("ALTER TABLE core.users ALTER COLUMN tenant_schema SET NOT NULL")
    conn.exec_driver_sql("ALTER TABLE core.users ALTER COLUMN tenant_key SET NOT NULL")
    conn.exec_driver_sql("ALTER TABLE core.users ADD CONSTRAINT uq_users_tenant_schema UNIQUE (tenant_schema)")
    conn.exec_driver_sql("ALTER TABLE core.users ADD CONSTRAINT uq_users_tenant_key UNIQUE (tenant_key)")

    conn.exec_driver_sql("ALTER TABLE core.jobs ADD COLUMN user_id INTEGER")
    if admin_id is not None:
        conn.execute(text("UPDATE core.jobs SET user_id = :uid WHERE user_id IS NULL"), {"uid": admin_id})
    else:
        conn.exec_driver_sql("DELETE FROM core.jobs WHERE user_id IS NULL")
    conn.exec_driver_sql("ALTER TABLE core.jobs ALTER COLUMN user_id SET NOT NULL")
    conn.exec_driver_sql(
        "ALTER TABLE core.jobs ADD CONSTRAINT fk_jobs_user FOREIGN KEY (user_id) REFERENCES core.users(id) ON DELETE CASCADE"
    )
    conn.exec_driver_sql("CREATE INDEX ix_jobs_claim_user ON core.jobs (status, kind, user_id, run_at)")

    conn.exec_driver_sql(
        "ALTER TABLE core.im_connections ADD COLUMN target_user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE"
    )
    conn.exec_driver_sql(
        "ALTER TABLE core.staged_objects ADD COLUMN user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE"
    )
    if admin_id is not None:
        conn.execute(text("UPDATE core.im_connections SET target_user_id = :uid WHERE target_user_id IS NULL"), {"uid": admin_id})
        conn.execute(text("UPDATE core.staged_objects SET user_id = :uid WHERE user_id IS NULL"), {"uid": admin_id})

    _create_signup_invitations(conn)

    if admin_id is not None:
        admin_schema = tenant_schema_for(admin_id)
        conn.exec_driver_sql(f"CREATE SCHEMA IF NOT EXISTS {admin_schema}")
        for tbl in _TENANT_MOVE_TABLES:
            conn.exec_driver_sql(f"ALTER TABLE public.{tbl} SET SCHEMA {admin_schema}")
        conn.exec_driver_sql(
            f"CREATE TABLE {admin_schema}.alembic_version (version_num VARCHAR(32) NOT NULL PRIMARY KEY)"
        )
        conn.execute(
            text(f"INSERT INTO {admin_schema}.alembic_version (version_num) VALUES ('t0001')")
        )
    else:
        for tbl in reversed(_TENANT_MOVE_TABLES):
            conn.exec_driver_sql(f"DROP TABLE IF EXISTS public.{tbl} CASCADE")

    conn.exec_driver_sql("DROP TABLE IF EXISTS public.alembic_version")


def _install_fresh_core(conn) -> None:  # noqa: ANN001
    conn.exec_driver_sql("""
        CREATE TABLE core.users (
            id SERIAL PRIMARY KEY,
            username VARCHAR(100) NOT NULL UNIQUE,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(20) NOT NULL DEFAULT 'user',
            status VARCHAR(20) NOT NULL DEFAULT 'active',
            disabled_at TIMESTAMPTZ,
            tenant_schema VARCHAR(63) NOT NULL UNIQUE,
            tenant_key VARCHAR(16) NOT NULL UNIQUE,
            storage_quota_bytes BIGINT,
            created_at TIMESTAMPTZ NOT NULL,
            password_changed_at TIMESTAMPTZ NOT NULL
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.web_sessions (
            id VARCHAR(64) NOT NULL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            last_seen_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ,
            user_agent VARCHAR(300)
        )
    """)
    _create_signup_invitations(conn)
    conn.exec_driver_sql("""
        CREATE TABLE core.login_throttle (
            key VARCHAR(100) NOT NULL PRIMARY KEY,
            failures INTEGER NOT NULL DEFAULT 0,
            window_start TIMESTAMPTZ NOT NULL,
            lock_count INTEGER NOT NULL DEFAULT 0,
            locked_until TIMESTAMPTZ,
            last_failure_at TIMESTAMPTZ
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.jobs (
            id BIGSERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            kind VARCHAR(60) NOT NULL,
            payload JSONB NOT NULL,
            status VARCHAR(20) NOT NULL,
            attempts INTEGER NOT NULL,
            max_attempts INTEGER NOT NULL,
            run_at TIMESTAMPTZ NOT NULL,
            locked_by VARCHAR(100),
            locked_until TIMESTAMPTZ,
            last_error TEXT,
            created_at TIMESTAMPTZ NOT NULL,
            finished_at TIMESTAMPTZ
        )
    """)
    conn.exec_driver_sql("CREATE INDEX ix_jobs_claim ON core.jobs (status, run_at)")
    conn.exec_driver_sql("CREATE INDEX ix_jobs_claim_user ON core.jobs (status, kind, user_id, run_at)")
    conn.exec_driver_sql("""
        CREATE TABLE core.worker_heartbeats (
            worker_id VARCHAR(100) NOT NULL PRIMARY KEY,
            started_at TIMESTAMPTZ NOT NULL,
            last_seen_at TIMESTAMPTZ NOT NULL,
            info JSONB
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.im_connections (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            target_user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE,
            provider VARCHAR(40) NOT NULL,
            external_account_id VARCHAR(200) NOT NULL,
            display_name VARCHAR(200) NOT NULL,
            enabled BOOLEAN NOT NULL,
            auto_create_conversations BOOLEAN NOT NULL,
            config JSONB NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            CONSTRAINT uq_im_connection_account UNIQUE (provider, external_account_id)
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.chat_bindings (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            provider VARCHAR(40) NOT NULL,
            connection_id VARCHAR(40) NOT NULL REFERENCES core.im_connections(id) ON DELETE CASCADE,
            external_chat_id VARCHAR(200) NOT NULL,
            external_chat_title VARCHAR(300),
            conversation_id VARCHAR(40) NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            CONSTRAINT uq_chat_binding UNIQUE (connection_id, external_chat_id)
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.inbound_events (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            provider VARCHAR(40) NOT NULL,
            connection_id VARCHAR(40) NOT NULL REFERENCES core.im_connections(id) ON DELETE CASCADE,
            dedupe_key VARCHAR(300) NOT NULL,
            event_type VARCHAR(40) NOT NULL,
            external_chat_id VARCHAR(200),
            external_message_id VARCHAR(200),
            occurred_at TIMESTAMPTZ,
            received_at TIMESTAMPTZ NOT NULL,
            processed_at TIMESTAMPTZ,
            status VARCHAR(20) NOT NULL,
            attempts INTEGER NOT NULL,
            last_error TEXT,
            message_id VARCHAR(40),
            normalized JSONB NOT NULL,
            CONSTRAINT uq_inbound_event UNIQUE (provider, connection_id, dedupe_key)
        )
    """)
    conn.exec_driver_sql("""
        CREATE TABLE core.staged_objects (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE,
            provider VARCHAR(40) NOT NULL,
            connection VARCHAR(100) NOT NULL,
            artifact_kind VARCHAR(20) NOT NULL,
            artifact_id VARCHAR(40) NOT NULL,
            object_name TEXT NOT NULL,
            remote_id TEXT,
            remote_location TEXT,
            remote_version TEXT,
            size_bytes BIGINT NOT NULL,
            sha256 VARCHAR(64) NOT NULL,
            state VARCHAR(20) NOT NULL,
            created_at TIMESTAMPTZ NOT NULL,
            uploaded_at TIMESTAMPTZ,
            expires_at TIMESTAMPTZ NOT NULL,
            delete_requested_at TIMESTAMPTZ,
            delete_reason VARCHAR(40),
            delete_attempts INTEGER NOT NULL,
            next_attempt_at TIMESTAMPTZ,
            last_error TEXT,
            upload_error TEXT,
            deleted_at TIMESTAMPTZ,
            opt_in_confirmed BOOLEAN NOT NULL
        )
    """)
    conn.exec_driver_sql("CREATE INDEX ix_staged_due ON core.staged_objects (state, next_attempt_at)")


def upgrade() -> None:
    conn = op.get_bind()
    conn.exec_driver_sql("CREATE SCHEMA IF NOT EXISTS core")
    _ensure_public_helpers(conn)
    has_legacy = conn.execute(text("SELECT to_regclass('public.users') IS NOT NULL")).scalar()
    if has_legacy:
        _upgrade_from_legacy_public(conn)
    else:
        _install_fresh_core(conn)


def downgrade() -> None:
    raise RuntimeError("c0001 (multi-user schema isolation) cannot be downgraded in place; restore a pre-migration backup")
