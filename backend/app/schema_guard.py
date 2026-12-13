"""Refuse to run against a database migrated by a newer build (fail closed on rollback).

Checks BOTH migration chains:
  * `core.alembic_version` against `backend/alembic_core/versions/*.py`
  * every active/provisioning tenant's `<schema>.alembic_version` against
    `backend/alembic_tenant/versions/*.py`
"""

from __future__ import annotations

import re
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import ProgrammingError

from .db import validate_tenant_schema

BACKEND_DIR = Path(__file__).resolve().parent.parent
CORE_VERSIONS = BACKEND_DIR / "alembic_core" / "versions"
TENANT_VERSIONS = BACKEND_DIR / "alembic_tenant" / "versions"
# Backward-compatible alias for tests that inspect the primary migration directory.
VERSIONS = CORE_VERSIONS


class SchemaTooNew(RuntimeError):
    pass


def known_revisions(versions: Path = CORE_VERSIONS) -> set[str]:
    out = set()
    for f in versions.glob("*.py"):
        m = re.search(r"^revision\s*=\s*['\"]([^'\"]+)['\"]", f.read_text(encoding="utf-8"), re.M)
        if m:
            out.add(m.group(1))
    return out


def _is_undefined_table(exc: ProgrammingError) -> bool:
    orig = getattr(exc, "orig", None)
    return getattr(orig, "sqlstate", None) == "42P01" or getattr(orig, "pgcode", None) == "42P01"


def check(
    engine: Engine,
    core_versions: Path = CORE_VERSIONS,
    tenant_versions: Path = TENANT_VERSIONS,
) -> None:
    with engine.connect() as conn:
        try:
            core_rev = conn.execute(text("SELECT version_num FROM core.alembic_version")).scalar()
        except ProgrammingError as exc:
            if _is_undefined_table(exc):
                return  # brand-new uninitialized database before first migrate
            raise

        known_core = known_revisions(core_versions)
        if core_rev and core_rev not in known_core:
            raise SchemaTooNew(
                f"core database schema revision {core_rev} is newer than this build (it ships up to "
                f"{max(known_core, default='none')}). Refusing to start."
            )

        tenants: list[str] = []
        has_users = conn.execute(text("SELECT to_regclass('core.users') IS NOT NULL")).scalar()
        if has_users:
            # Check active tenants only (a newly inserted 'provisioning' tenant may not have grants yet).
            tenants = [
                r[0]
                for r in conn.execute(
                    text("SELECT tenant_schema FROM core.users WHERE status = 'active' ORDER BY id")
                ).all()
            ]
        has_spaces = conn.execute(text("SELECT to_regclass('core.spaces') IS NOT NULL")).scalar()
        if has_spaces:
            tenants.extend(
                r[0]
                for r in conn.execute(
                    text("SELECT tenant_schema FROM core.spaces WHERE status = 'active' ORDER BY id")
                ).all()
            )
        known_tenant = known_revisions(tenant_versions)
        for sc in tenants:
            validate_tenant_schema(sc)
            has_ver = conn.execute(text("SELECT to_regclass(:t) IS NOT NULL"), {"t": f"{sc}.alembic_version"}).scalar()
            if not has_ver:
                continue
            trev = conn.execute(text(f"SELECT version_num FROM {sc}.alembic_version")).scalar()
            if trev and trev not in known_tenant:
                raise SchemaTooNew(
                    f"tenant schema {sc} revision {trev} is newer than this build (it ships up to "
                    f"{max(known_tenant, default='none')}). Refusing to start."
                )
