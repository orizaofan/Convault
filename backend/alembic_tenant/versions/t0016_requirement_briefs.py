"""Add structured versioned requirement confirmation briefs on messages."""

from alembic import op

revision = "t0016_requirement_briefs"
down_revision = "t0015_ingest_bounds"


def upgrade():
    op.execute("ALTER TABLE messages ADD COLUMN requirement_brief JSONB")
    op.execute(
        "CREATE INDEX ix_messages_req_brief ON messages (conversation_id, seq) WHERE requirement_brief IS NOT NULL"
    )


def downgrade():
    op.execute("DROP INDEX IF EXISTS ix_messages_req_brief")
    op.drop_column("messages", "requirement_brief")
