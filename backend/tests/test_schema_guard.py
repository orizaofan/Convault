"""A build refuses to start against a database migrated by a newer build (fail closed on rollback)."""

from __future__ import annotations

import re

import pytest
from sqlalchemy import text

from app import schema_guard
from app.db import get_engine


def test_current_revision_is_known_and_a_newer_one_is_refused(client, tmp_path):  # client: the app and its engine
    with get_engine().connect() as conn:
        core_rev = conn.execute(text("SELECT version_num FROM core.alembic_version")).scalar()
        tenant_rev = conn.execute(text("SELECT version_num FROM u_1.alembic_version")).scalar()
    assert core_rev in schema_guard.known_revisions(schema_guard.CORE_VERSIONS)
    assert tenant_rev in schema_guard.known_revisions(schema_guard.TENANT_VERSIONS)
    schema_guard.check(get_engine())  # the test database: fine

    # Core revision newer than this build -> refused
    older_core = tmp_path / "core_versions"
    older_core.mkdir()
    for f in schema_guard.CORE_VERSIONS.glob("*.py"):
        body = f.read_text(encoding="utf-8")
        if not re.search(rf"^revision\s*=\s*['\"]{re.escape(core_rev)}['\"]", body, re.M):
            (older_core / f.name).write_text(body, encoding="utf-8")
    with pytest.raises(schema_guard.SchemaTooNew, match="newer than this build"):
        schema_guard.check(get_engine(), core_versions=older_core)

    # Tenant revision newer than this build -> refused
    older_tenant = tmp_path / "tenant_versions"
    older_tenant.mkdir()
    for f in schema_guard.TENANT_VERSIONS.glob("*.py"):
        body = f.read_text(encoding="utf-8")
        if not re.search(rf"^revision\s*=\s*['\"]{re.escape(tenant_rev)}['\"]", body, re.M):
            (older_tenant / f.name).write_text(body, encoding="utf-8")
    with pytest.raises(schema_guard.SchemaTooNew, match="newer than this build"):
        schema_guard.check(get_engine(), tenant_versions=older_tenant)
