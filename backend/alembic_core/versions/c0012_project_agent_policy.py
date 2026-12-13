"""Add extensible participation policy JSONB on `core.project_agents`.

Revision ID: c0012
Revises: c0011
Create Date: 2026-12-11
"""

from __future__ import annotations

from alembic import op

revision = "c0012"
down_revision = "c0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE core.project_agents ADD COLUMN IF NOT EXISTS policy JSONB NOT NULL DEFAULT '{}'::jsonb"
    )


def downgrade() -> None:
    op.execute("ALTER TABLE core.project_agents DROP COLUMN IF EXISTS policy")
