"""Harden core indexes: case-insensitive username uniqueness and fair-queue job lookup index.

Revision ID: c0002
Revises: c0001
Create Date: 2026-12-01
"""

from __future__ import annotations

from alembic import op

revision = "c0002"
down_revision = "c0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_users_username_lower ON core.users (lower(username))")
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_jobs_user_status_finished "
        "ON core.jobs (user_id, status, finished_at DESC)"
    )


def downgrade() -> None:
    op.execute("DROP INDEX IF EXISTS core.ix_jobs_user_status_finished")
    op.execute("DROP INDEX IF EXISTS core.uq_users_username_lower")
