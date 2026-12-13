"""Keep external membership separate from team workspace access."""
from alembic import op

revision = "c0015"
down_revision = "c0014"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE core.space_invites ADD COLUMN offered_tokens JSONB")
    op.execute("""
        CREATE TABLE core.external_members (
            room_id INTEGER PRIMARY KEY REFERENCES core.spaces(id) ON DELETE CASCADE,
            group_id INTEGER REFERENCES core.spaces(id) ON DELETE SET NULL,
            user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            offered_tokens JSONB NOT NULL DEFAULT '[]',
            activations JSONB NOT NULL DEFAULT '{}',
            UNIQUE (group_id, user_id)
        )
    """)


def downgrade():
    op.execute("DROP TABLE core.external_members")
    op.execute("ALTER TABLE core.space_invites DROP COLUMN offered_tokens")
