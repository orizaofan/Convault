"""Add revocable organization invitation links (`core.organization_invites`) and removal tracking.

Revision ID: c0011
Revises: c0010
Create Date: 2026-12-05
"""

from __future__ import annotations

from alembic import op

revision = "c0011"
down_revision = "c0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE core.organization_invites (
            id VARCHAR(40) NOT NULL PRIMARY KEY,
            organization_id INTEGER NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            role VARCHAR(20) NOT NULL DEFAULT 'member',
            note VARCHAR(200),
            max_uses INTEGER NOT NULL DEFAULT 1,
            use_count INTEGER NOT NULL DEFAULT 0,
            created_by_user_id INTEGER REFERENCES core.users(id) ON DELETE SET NULL,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ NOT NULL,
            revoked_at TIMESTAMPTZ
        );

        CREATE INDEX ix_org_invites_org
            ON core.organization_invites (organization_id, created_at);

        CREATE TABLE core.organization_removals (
            organization_id INTEGER NOT NULL REFERENCES core.organizations(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            removed_at TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (organization_id, user_id)
        );
    """)


def downgrade() -> None:
    op.execute("""
        DROP TABLE IF EXISTS core.organization_removals;
        DROP INDEX IF EXISTS core.ix_org_invites_org;
        DROP TABLE IF EXISTS core.organization_invites;
    """)
