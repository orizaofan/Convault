"""Stable public profiles and separate owner-only drafts."""
from alembic import op

revision = "c_agent_cards"
down_revision = "c0007"


def upgrade():
    op.execute("ALTER TABLE core.agents ADD COLUMN card JSONB NOT NULL DEFAULT '{}'")


def downgrade():
    op.execute("ALTER TABLE core.agents DROP COLUMN card")
