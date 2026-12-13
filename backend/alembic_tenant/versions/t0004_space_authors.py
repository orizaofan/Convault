"""Track message author user_id and display username snapshot for shared project spaces.

Revision ID: t0004_space_authors
Revises: t0003
Create Date: 2026-12-04
"""

from __future__ import annotations

from alembic import op

revision = "t0004_space_authors"
down_revision = "t0003"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE share_links ADD COLUMN issuer_user_id INTEGER")
    op.execute("ALTER TABLE messages ADD COLUMN IF NOT EXISTS author_user_id INTEGER")
    op.execute("ALTER TABLE messages ADD COLUMN IF NOT EXISTS author_name VARCHAR(100)")


def downgrade() -> None:
    op.execute("ALTER TABLE share_links DROP COLUMN issuer_user_id")
    op.execute("ALTER TABLE messages DROP COLUMN IF EXISTS author_name")
    op.execute("ALTER TABLE messages DROP COLUMN IF EXISTS author_user_id")
