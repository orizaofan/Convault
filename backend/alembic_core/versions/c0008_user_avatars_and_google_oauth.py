"""Add user avatars and optional Google OAuth account linking/registration to core.users.

Revision ID: c0008
Revises: c0007
Create Date: 2026-12-05
"""

from __future__ import annotations

from alembic import op

revision = "c0008"
down_revision = "c0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE core.users
            ADD COLUMN avatar_rev INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN avatar_source VARCHAR(20),
            ADD COLUMN google_sub VARCHAR(128),
            ADD COLUMN google_email VARCHAR(254),
            ADD COLUMN has_password BOOLEAN NOT NULL DEFAULT true;

        CREATE UNIQUE INDEX uq_users_google_sub
            ON core.users (google_sub)
            WHERE google_sub IS NOT NULL;

        CREATE TABLE core.user_avatars (
            user_id INTEGER NOT NULL PRIMARY KEY REFERENCES core.users(id) ON DELETE CASCADE,
            mime_type VARCHAR(32) NOT NULL DEFAULT 'image/webp',
            data BYTEA NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL
        );
    """)


def downgrade() -> None:
    op.execute("""
        DROP TABLE IF EXISTS core.user_avatars;
        DROP INDEX IF EXISTS core.uq_users_google_sub;
        ALTER TABLE core.users
            DROP COLUMN IF EXISTS has_password,
            DROP COLUMN IF EXISTS google_email,
            DROP COLUMN IF EXISTS google_sub,
            DROP COLUMN IF EXISTS avatar_source,
            DROP COLUMN IF EXISTS avatar_rev;
    """)
