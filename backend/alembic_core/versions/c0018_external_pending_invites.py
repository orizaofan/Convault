"""Track external invite seats and the origin of pending bot offers."""
from alembic import op

revision = "c0018"
down_revision = "c0017"


def upgrade():
    # Old memberships have no per-invite provenance. Do not guess from shared bots.
    op.execute("ALTER TABLE core.external_members ADD COLUMN pending_invites JSONB NOT NULL DEFAULT '{}'")
    op.execute("ALTER TABLE core.space_invites ADD COLUMN claimed_rooms JSONB NOT NULL DEFAULT '[]'")


def downgrade():
    op.execute("ALTER TABLE core.space_invites DROP COLUMN claimed_rooms")
    op.execute("ALTER TABLE core.external_members DROP COLUMN pending_invites")
