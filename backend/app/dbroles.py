"""Create/refresh least-privilege database roles across `core` and every tenant schema `u_<id>`.

Run by the `migrate` service with owner credentials:  python -m app.dbroles
Also called per newly provisioned tenant schema by `app.provisioner`.

1. `APP_DB_USER` (app and main worker): data access only (SELECT/INSERT/UPDATE/DELETE, sequences)
   on `core` and every `u_<id>` tenant schema — NO DDL, NO CREATE ON DATABASE, NO superuser.
   `alembic_version` tables remain read-only.
2. `INDEXER_DB_USER` (content-index worker): strictly limited to `core.alembic_version` (SELECT),
   `core.worker_heartbeats` (SELECT/INSERT/UPDATE), `core.jobs` (SELECT + status/lease column
   UPDATE only — cannot insert jobs or alter kind/payload), and each tenant's content-index tables
   (`alembic_version`, `conversations(id, deleted_at)`, `attachments`, `attachment_contents`,
   `attachment_text_chunks`).
"""

from __future__ import annotations

import os
import sys

import psycopg
from psycopg import sql
from sqlalchemy.engine import make_url

from .db import validate_tenant_schema


def _upsert_role(c: psycopg.Connection, role: str, password: str) -> sql.Identifier:
    ident = sql.Identifier(role)
    exists = c.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (role,)).fetchone()
    verb = sql.SQL("ALTER") if exists else sql.SQL("CREATE")
    c.execute(sql.SQL("{} ROLE {} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD {}")
              .format(verb, ident, sql.Literal(password)))
    return ident


def _list_tenant_schemas(c: psycopg.Connection) -> list[str]:
    out: list[str] = []
    users_exists = c.execute("SELECT to_regclass('core.users') IS NOT NULL").fetchone()
    if users_exists and users_exists[0]:
        rows = c.execute(
            "SELECT tenant_schema FROM core.users WHERE status IN ('active', 'provisioning') ORDER BY id"
        ).fetchall()
        for (schema,) in rows:
            validate_tenant_schema(schema)
            if c.execute("SELECT 1 FROM information_schema.schemata WHERE schema_name = %s", (schema,)).fetchone():
                out.append(schema)
    spaces_exists = c.execute("SELECT to_regclass('core.spaces') IS NOT NULL").fetchone()
    if spaces_exists and spaces_exists[0]:
        rows = c.execute(
            "SELECT tenant_schema FROM core.spaces WHERE status IN ('active', 'provisioning', 'deleting') ORDER BY id"
        ).fetchall()
        for (schema,) in rows:
            validate_tenant_schema(schema)
            if c.execute("SELECT 1 FROM information_schema.schemata WHERE schema_name = %s", (schema,)).fetchone():
                out.append(schema)
    return out


def grant_app_on_schema(c: psycopg.Connection, schema: str, role: str) -> None:
    validate_tenant_schema(schema)
    sc = sql.Identifier(schema)
    ident = sql.Identifier(role)
    for stmt in (
        "GRANT USAGE ON SCHEMA {sc} TO {role}",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA {sc} TO {role}",
        "REVOKE INSERT, UPDATE, DELETE ON {sc}.alembic_version FROM {role}",
        "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA {sc} TO {role}",
    ):
        c.execute(sql.SQL(stmt).format(sc=sc, role=ident))


def grant_indexer_on_schema(c: psycopg.Connection, schema: str, role: str) -> None:
    validate_tenant_schema(schema)
    sc = sql.Identifier(schema)
    ident = sql.Identifier(role)
    for stmt in (
        "GRANT USAGE ON SCHEMA {sc} TO {role}",
        "REVOKE ALL ON ALL TABLES IN SCHEMA {sc} FROM {role}",
        "REVOKE ALL ON ALL SEQUENCES IN SCHEMA {sc} FROM {role}",
        "GRANT SELECT ON {sc}.alembic_version TO {role}",
        "GRANT SELECT (id, deleted_at) ON {sc}.conversations TO {role}",
        "GRANT SELECT ON {sc}.attachments TO {role}",
        # PostgreSQL requires UPDATE on at least one column for SELECT ... FOR SHARE OF attachments.
        "GRANT UPDATE (reported_mime) ON {sc}.attachments TO {role}",
        "GRANT SELECT, UPDATE ON {sc}.attachment_contents TO {role}",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON {sc}.attachment_text_chunks TO {role}",
        "GRANT USAGE, SELECT ON SEQUENCE {sc}.attachment_text_chunks_id_seq TO {role}",
    ):
        c.execute(sql.SQL(stmt).format(sc=sc, role=ident))


def grant_roles_for_tenant(database_url: str, schema: str) -> None:
    """Grant APP_DB_USER and INDEXER_DB_USER permissions on one newly provisioned tenant schema."""
    validate_tenant_schema(schema)
    owner_url = make_url(database_url)
    app_role = os.environ.get("APP_DB_USER", "")
    indexer_role = os.environ.get("INDEXER_DB_USER", "")
    conninfo = owner_url.set(drivername="postgresql").render_as_string(hide_password=False)
    with psycopg.connect(conninfo, autocommit=True) as c:
        if app_role and app_role != owner_url.username:
            if c.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (app_role,)).fetchone():
                grant_app_on_schema(c, schema, app_role)
        if indexer_role and indexer_role not in (owner_url.username, app_role):
            if c.execute("SELECT 1 FROM pg_roles WHERE rolname = %s", (indexer_role,)).fetchone():
                grant_indexer_on_schema(c, schema, indexer_role)


def _configure_app_role(c: psycopg.Connection, owner_url, role: str, password: str, schemas: list[str]) -> int:  # noqa: ANN001
    if not role or role == owner_url.username:
        print("dbroles: APP_DB_USER not set (or equals the owner); runtime uses the owner role")
        return 0
    if len(password) < 24 or password.strip().lower().startswith("change-me"):
        print("dbroles: APP_DB_PASSWORD must be at least 24 characters and not use a 'change-me' placeholder", file=sys.stderr)
        return 2
    ident = _upsert_role(c, role, password)
    db = sql.Identifier(owner_url.database)
    owner = sql.Identifier(owner_url.username)
    for stmt in (
        "REVOKE ALL ON DATABASE {db} FROM PUBLIC",
        "GRANT CONNECT, TEMPORARY ON DATABASE {db} TO {role}",
        "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
        "GRANT USAGE ON SCHEMA public TO {role}",
        "GRANT USAGE ON SCHEMA core TO {role}",
        "GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA core TO {role}",
        "REVOKE INSERT, UPDATE, DELETE ON core.alembic_version FROM {role}",
        "GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA core TO {role}",
        "ALTER DEFAULT PRIVILEGES FOR ROLE {owner} IN SCHEMA core GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO {role}",
        "ALTER DEFAULT PRIVILEGES FOR ROLE {owner} IN SCHEMA core GRANT USAGE, SELECT ON SEQUENCES TO {role}",
    ):
        c.execute(sql.SQL(stmt).format(db=db, role=ident, owner=owner))
    for sc in schemas:
        grant_app_on_schema(c, sc, role)
    print(f"dbroles: runtime role {role} is up to date (data access only, {len(schemas)} tenant schema(s))")
    return 0


def _configure_indexer_role(c: psycopg.Connection, owner_url, role: str, password: str, app_role: str, schemas: list[str]) -> int:  # noqa: ANN001
    if not role or role in (owner_url.username, app_role):
        print("dbroles: INDEXER_DB_USER not set (or matches owner/app role); indexer uses the fallback role")
        return 0
    if len(password) < 24 or password.strip().lower().startswith("change-me"):
        print("dbroles: INDEXER_DB_PASSWORD must be at least 24 characters and not use a 'change-me' placeholder", file=sys.stderr)
        return 2
    ident = _upsert_role(c, role, password)
    db = sql.Identifier(owner_url.database)
    for stmt in (
        "REVOKE ALL ON DATABASE {db} FROM PUBLIC",
        "GRANT CONNECT, TEMPORARY ON DATABASE {db} TO {role}",
        "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
        "GRANT USAGE ON SCHEMA public TO {role}",
        "GRANT USAGE ON SCHEMA core TO {role}",
        "REVOKE ALL ON ALL TABLES IN SCHEMA core FROM {role}",
        "REVOKE ALL ON ALL SEQUENCES IN SCHEMA core FROM {role}",
        "GRANT SELECT ON core.alembic_version TO {role}",
        # Minimal columns needed by schema_guard, jobs.claim, and indexer periodic reconcile (no username/password_hash).
        "GRANT SELECT (id, tenant_schema, status, disabled_at) ON core.users TO {role}",
        "GRANT SELECT, INSERT, UPDATE ON core.worker_heartbeats TO {role}",
        "GRANT SELECT ON core.jobs TO {role}",
        "GRANT UPDATE (status, attempts, locked_by, locked_until, run_at, finished_at, last_error) ON core.jobs TO {role}",
    ):
        c.execute(sql.SQL(stmt).format(db=db, role=ident))
    spaces_exists = c.execute("SELECT to_regclass('core.spaces') IS NOT NULL").fetchone()
    if spaces_exists and spaces_exists[0]:
        c.execute(sql.SQL("GRANT SELECT (id, tenant_schema, status, archived_at) ON core.spaces TO {role}").format(role=ident))
    for sc in schemas:
        grant_indexer_on_schema(c, sc, role)
    print(f"dbroles: indexer role {role} is up to date (content-index tables only, {len(schemas)} tenant schema(s))")
    return 0


def main() -> int:
    owner_url = make_url(os.environ["DATABASE_URL"])
    app_role = os.environ.get("APP_DB_USER", "")
    app_password = os.environ.get("APP_DB_PASSWORD", "")
    indexer_role = os.environ.get("INDEXER_DB_USER", "")
    indexer_password = os.environ.get("INDEXER_DB_PASSWORD", "")
    conninfo = owner_url.set(drivername="postgresql").render_as_string(hide_password=False)
    with psycopg.connect(conninfo, autocommit=True) as c:
        schemas = _list_tenant_schemas(c)
        rc = _configure_app_role(c, owner_url, app_role, app_password, schemas)
        if rc != 0:
            return rc
        rc = _configure_indexer_role(c, owner_url, indexer_role, indexer_password, app_role, schemas)
        if rc != 0:
            return rc
    return 0


if __name__ == "__main__":
    sys.exit(main())
