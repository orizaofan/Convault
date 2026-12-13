"""Unified database migration runner for Convault's dual Alembic chains (`core` + per-tenant `u_<id>`).

CLI (invoked by the `migrate` container):
    python -m app.migrations

Flow:
1. If a legacy single-user `public.alembic_version` exists (pre-multi-user DB), upgrade the legacy
   `alembic` chain to `0029` first so `c0001` can perform the zero-copy move into `core` + `u_<id>`.
2. Upgrade `core` (`alembic_core.ini`, version table `core.alembic_version`) to `head`.
3. Upgrade every non-deleted tenant schema recorded in `core.users` (`alembic_tenant.ini`, version
   table `<schema>.alembic_version`) to `head`.
"""

from __future__ import annotations

import logging
import sys
from pathlib import Path
from threading import Lock

from alembic import command
from alembic.config import Config
from sqlalchemy import create_engine, pool, text

from .config import get_settings
from .db import validate_tenant_schema

log = logging.getLogger("app.migrations")
BACKEND_DIR = Path(__file__).resolve().parent.parent
# Alembic installs module-global context proxies during command.upgrade. Concurrent
# inline provisioning must not switch another tenant's active migration context.
_migration_lock = Lock()


def _upgrade(config: Config) -> None:
    with _migration_lock:
        command.upgrade(config, "head")


def _cfg(ini_name: str, script_dir: str, database_url: str, **attrs: str) -> Config:
    cfg = Config(str(BACKEND_DIR / ini_name))
    cfg.set_main_option("script_location", str(BACKEND_DIR / script_dir))
    cfg.attributes["database_url"] = database_url
    for k, v in attrs.items():
        cfg.attributes[k] = v
    return cfg


def _has_table(database_url: str, regclass_name: str) -> bool:
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.connect() as conn:
            return bool(conn.execute(text("SELECT to_regclass(:n) IS NOT NULL"), {"n": regclass_name}).scalar())
    finally:
        eng.dispose()


def upgrade_core(database_url: str) -> None:
    if _has_table(database_url, "public.alembic_version") and _has_table(database_url, "public.users"):
        log.info("migrations: bringing legacy public schema up to 0029 before core split")
        _upgrade(_cfg("alembic.ini", "alembic", database_url))
    log.info("migrations: upgrading core schema")
    _upgrade(_cfg("alembic_core.ini", "alembic_core", database_url))


def upgrade_tenant(database_url: str, schema: str) -> None:
    schema = validate_tenant_schema(schema)
    log.info("migrations: upgrading tenant schema %s", schema)
    _upgrade(_cfg("alembic_tenant.ini", "alembic_tenant", database_url, tenant_schema=schema))


def list_tenant_schemas(database_url: str) -> list[str]:
    eng = create_engine(database_url, poolclass=pool.NullPool)
    try:
        with eng.connect() as conn:
            rows = conn.execute(
                text("SELECT tenant_schema FROM core.users WHERE status IN ('active', 'provisioning') ORDER BY id")
            ).all()
            out = [r[0] for r in rows]
            has_spaces = conn.execute(text("SELECT to_regclass('core.spaces') IS NOT NULL")).scalar()
            if has_spaces:
                srows = conn.execute(
                    text("SELECT tenant_schema FROM core.spaces WHERE status IN ('active', 'provisioning', 'deleting') ORDER BY id")
                ).all()
                out.extend(r[0] for r in srows)
            return out
    finally:
        eng.dispose()


def bootstrap_admin_if_configured(database_url: str) -> str | None:
    """On a brand-new empty DB, create the initial admin user and its `u_1` schema inside `migrate`
    so the runtime `app` container never needs DDL privileges."""
    settings = get_settings()
    pw = settings.admin_password.get_secret_value() if settings.admin_password else None
    if not pw:
        return None
    from .db import control_session, init_engine
    from .security import ensure_admin

    init_engine(database_url)
    with control_session() as db:
        user = ensure_admin(db, settings.admin_username, pw)
        schema = user.tenant_schema if user is not None else None
    if schema:
        upgrade_tenant(database_url, schema)
    return schema


def upgrade_all(database_url: str) -> list[str]:
    upgrade_core(database_url)
    schemas = list_tenant_schemas(database_url)
    if not schemas:
        bootstrapped = bootstrap_admin_if_configured(database_url)
        if bootstrapped:
            schemas = [bootstrapped]
    for schema in schemas:
        upgrade_tenant(database_url, schema)
    return schemas


def main() -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)-5.5s [%(name)s] %(message)s")
    url = get_settings().database_url
    schemas = upgrade_all(url)
    log.info("migrations: complete (core + %d tenant schema(s): %s)", len(schemas), ", ".join(schemas) or "none")
    return 0


if __name__ == "__main__":
    sys.exit(main())
