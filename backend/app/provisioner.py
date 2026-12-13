"""Dedicated tenant schema provisioner (runs with DB owner credentials on the internal DB network).

Keeps the internet-facing `app` and `worker` containers strictly DDL-free (`convault_app` has no
CREATE/DROP privileges). When a user registers via a signup invitation, `app` inserts a
`core.users` row with `status = 'provisioning'` and emits `pg_notify('convault_provision', uid)`.
This service wakes up immediately (plus a 5s fallback poll), creates `u_<id>`, runs the tenant
Alembic chain (`alembic_tenant upgrade head`), grants minimal privileges to `convault_app` and
`convault_indexer`, and flips `status = 'active'`.

Run:  python -m app.provisioner
"""

from __future__ import annotations

import logging
import signal
import sys
import threading
import time

import psycopg
from sqlalchemy import create_engine, pool, text

from . import dbroles, logging_setup, migrations
from .config import get_settings
from .db import space_schema_for, tenant_schema_for, validate_tenant_schema

log = logging.getLogger("app.provisioner")
CHANNEL = "convault_provision"


def _psycopg_dsn(sqlalchemy_url: str) -> str:
    if sqlalchemy_url.startswith("postgresql+psycopg://"):
        return "postgresql://" + sqlalchemy_url[len("postgresql+psycopg://"):]
    return sqlalchemy_url


def provision_user_schema(database_url: str, user_id: int, schema: str | None = None) -> str:
    """Create and migrate one user's tenant schema and grant runtime roles (idempotent)."""
    expected = tenant_schema_for(user_id)
    target = validate_tenant_schema(schema or expected)
    if target != expected:
        raise ValueError(f"schema mismatch for user {user_id}: got {target!r}, expected {expected!r}")
    migrations.upgrade_tenant(database_url, target)
    dbroles.grant_roles_for_tenant(database_url, target)
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.begin() as conn:
            conn.execute(
                text("UPDATE core.users SET status = 'active' WHERE id = :uid AND status = 'provisioning'"),
                {"uid": user_id},
            )
    finally:
        eng.dispose()
    log.info("provisioner: tenant schema %s ready for user %s", target, user_id)
    return target


def drop_deleting_user(database_url: str, user_id: int, schema: str) -> None:
    """Drop a user schema only after the data worker has durably recorded cleanup_complete."""
    expected = tenant_schema_for(user_id)
    target = validate_tenant_schema(schema)
    if target != expected:
        raise ValueError(f"schema mismatch for deleting user {user_id}: {target!r}")
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.begin() as conn:
            locked = conn.execute(
                text("SELECT 1 FROM core.users WHERE id = :uid AND status = 'cleanup_complete' FOR UPDATE"),
                {"uid": user_id},
            ).scalar()
            if not locked:
                log.warning("provisioner: skip dropping %s — user %s has not completed cleanup", target, user_id)
                return
            conn.exec_driver_sql(f"DROP SCHEMA IF EXISTS {target} CASCADE")
            conn.execute(text("DELETE FROM core.users WHERE id = :uid AND status = 'cleanup_complete'"), {"uid": user_id})
    finally:
        eng.dispose()
    log.info("provisioner: dropped tenant schema %s and removed user %s", target, user_id)


def provision_space_schema(database_url: str, space_id: int, schema: str | None = None) -> str:
    """Create and migrate one shared space's tenant schema and grant runtime roles (idempotent)."""
    expected = space_schema_for(space_id)
    target = validate_tenant_schema(schema or expected)
    if target != expected:
        raise ValueError(f"schema mismatch for space {space_id}: got {target!r}, expected {expected!r}")
    migrations.upgrade_tenant(database_url, target)
    dbroles.grant_roles_for_tenant(database_url, target)
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.begin() as conn:
            conn.execute(
                text("UPDATE core.spaces SET status = 'active' WHERE id = :sid AND status = 'provisioning'"),
                {"sid": space_id},
            )
    finally:
        eng.dispose()
    log.info("provisioner: space schema %s ready for space %s", target, space_id)
    return target


def drop_deleting_space(database_url: str, space_id: int, schema: str) -> None:
    """Drop only after the data worker has durably recorded cleanup_complete."""
    expected = space_schema_for(space_id)
    target = validate_tenant_schema(schema)
    if target != expected:
        raise ValueError(f"schema mismatch for deleting space {space_id}: {target!r}")
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.begin() as conn:
            locked = conn.execute(
                text("SELECT 1 FROM core.spaces WHERE id = :sid AND status = 'cleanup_complete' FOR UPDATE"),
                {"sid": space_id},
            ).scalar()
            if not locked:
                log.warning("provisioner: skip dropping %s — space %s has not completed cleanup", target, space_id)
                return
            conn.exec_driver_sql(f"DROP SCHEMA IF EXISTS {target} CASCADE")
            conn.execute(text("DELETE FROM core.spaces WHERE id = :sid AND status = 'cleanup_complete'"), {"sid": space_id})
    finally:
        eng.dispose()
    log.info("provisioner: dropped space schema %s and removed space %s", target, space_id)


def provision_pending_once(database_url: str) -> int:
    """Process all pending `provisioning` and `cleanup_complete` users and shared spaces. Returns count processed."""
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.connect() as conn:
            pending_users = conn.execute(
                text("SELECT id, tenant_schema, status FROM core.users WHERE status IN ('provisioning', 'cleanup_complete') ORDER BY id")
            ).all()
            spaces_exists = conn.execute(text("SELECT to_regclass('core.spaces') IS NOT NULL")).scalar()
            pending_spaces = (
                conn.execute(
                    text("SELECT id, tenant_schema, status FROM core.spaces WHERE status IN ('provisioning', 'cleanup_complete') ORDER BY id")
                ).all()
                if spaces_exists
                else []
            )
    finally:
        eng.dispose()

    done = 0
    for uid, schema, status in pending_users:
        try:
            if status == "provisioning":
                provision_user_schema(database_url, uid, schema)
            elif status == "cleanup_complete":
                drop_deleting_user(database_url, uid, schema)
            done += 1
        except Exception:  # noqa: BLE001
            log.exception("provisioner: failed to handle user %s (%s, %s)", uid, schema, status)
    for sid, schema, status in pending_spaces:
        try:
            if status == "provisioning":
                provision_space_schema(database_url, sid, schema)
            elif status == "cleanup_complete":
                drop_deleting_space(database_url, sid, schema)
            done += 1
        except Exception:  # noqa: BLE001
            log.exception("provisioner: failed to handle space %s (%s, %s)", sid, schema, status)
    return done


def run_forever(database_url: str, stop: threading.Event | None = None) -> None:
    stop = stop or threading.Event()
    dsn = _psycopg_dsn(database_url)
    log.info("provisioner started (listening on %s)", CHANNEL)
    while not stop.is_set():
        try:
            provision_pending_once(database_url)
            with psycopg.connect(dsn, autocommit=True, connect_timeout=5) as conn:
                conn.execute(f"LISTEN {CHANNEL}")
                while not stop.is_set():
                    for _ in conn.notifies(timeout=5.0):
                        provision_pending_once(database_url)
                    provision_pending_once(database_url)
        except Exception:  # noqa: BLE001
            log.exception("provisioner loop error; retrying in 2s")
            time.sleep(2.0)


def main() -> int:
    settings = get_settings()
    logging_setup.install(settings.log_level)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    run_forever(settings.database_url, stop)
    return 0


if __name__ == "__main__":
    sys.exit(main())
