"""Add Shared Project Spaces (up to 8 members) control-plane tables and space-scoped jobs/staging.

Revision ID: c0004
Revises: c0003
Create Date: 2026-12-04
"""

from __future__ import annotations

from alembic import op

revision = "c0004"
down_revision = "c0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE IF NOT EXISTS core.spaces (
            id SERIAL PRIMARY KEY,
            name VARCHAR(120) NOT NULL,
            description TEXT NOT NULL DEFAULT '',
            tenant_schema VARCHAR(63) NOT NULL UNIQUE,
            tenant_key VARCHAR(16) NOT NULL UNIQUE,
            status VARCHAR(20) NOT NULL DEFAULT 'provisioning',
            max_members INTEGER NOT NULL DEFAULT 8 CHECK (max_members >= 1 AND max_members <= 8),
            storage_quota_bytes BIGINT,
            created_by_user_id INTEGER REFERENCES core.users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            archived_at TIMESTAMPTZ
        )
    """)
    op.execute("""
        CREATE TABLE IF NOT EXISTS core.space_members (
            space_id INTEGER NOT NULL REFERENCES core.spaces(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            role VARCHAR(20) NOT NULL DEFAULT 'member',
            joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            PRIMARY KEY (space_id, user_id)
        )
    """)
    op.execute("CREATE INDEX IF NOT EXISTS ix_space_members_user ON core.space_members (user_id, space_id)")
    op.execute("""
        CREATE TABLE IF NOT EXISTS core.space_invites (
            id VARCHAR(40) PRIMARY KEY,
            space_id INTEGER NOT NULL REFERENCES core.spaces(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            role VARCHAR(20) NOT NULL DEFAULT 'member',
            note VARCHAR(200),
            max_uses INTEGER NOT NULL DEFAULT 1,
            use_count INTEGER NOT NULL DEFAULT 0,
            created_by_user_id INTEGER REFERENCES core.users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            expires_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ
        )
    """)
    op.execute("CREATE INDEX IF NOT EXISTS ix_space_invites_space ON core.space_invites (space_id, created_at DESC)")
    op.execute("ALTER TABLE core.jobs ALTER COLUMN user_id DROP NOT NULL")
    op.execute("ALTER TABLE core.jobs ADD COLUMN IF NOT EXISTS space_id INTEGER REFERENCES core.spaces(id) ON DELETE CASCADE")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_jobs_claim_space "
        "ON core.jobs (status, kind, space_id, run_at)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_jobs_space_status_finished "
        "ON core.jobs (space_id, status, finished_at DESC)"
    )
    op.execute(
        "ALTER TABLE core.staged_objects ADD COLUMN IF NOT EXISTS space_id INTEGER REFERENCES core.spaces(id) ON DELETE CASCADE"
    )


    op.execute("""CREATE TABLE core.space_removals (
        space_id INTEGER REFERENCES core.spaces(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE,
        removed_at TIMESTAMPTZ NOT NULL,
        PRIMARY KEY(space_id, user_id)
    )""")


def downgrade() -> None:
    op.execute("DROP TABLE core.space_removals")
    op.execute("ALTER TABLE core.staged_objects DROP COLUMN IF EXISTS space_id")
    op.execute("DROP INDEX IF EXISTS core.ix_jobs_space_status_finished")
    op.execute("DROP INDEX IF EXISTS core.ix_jobs_claim_space")
    op.execute("ALTER TABLE core.jobs DROP COLUMN IF EXISTS space_id")
    op.execute("DROP TABLE IF EXISTS core.space_invites")
    op.execute("DROP TABLE IF EXISTS core.space_members")
    op.execute("DROP TABLE IF EXISTS core.spaces")
