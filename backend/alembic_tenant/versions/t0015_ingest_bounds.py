"""Lock each conversation ingest stream to one external chat and add graceful work handoff requests."""

from alembic import op

revision = "t0015_ingest_bounds"
down_revision = "t0014_ingest_integrity"


def upgrade():
    op.execute("ALTER TABLE conversation_ingest_streams ADD COLUMN bound_chat_id VARCHAR(200)")
    op.execute("ALTER TABLE work_items ADD COLUMN handoff_request JSONB")
    op.execute("CREATE INDEX ix_work_items_handoff_req ON work_items (id) WHERE handoff_request IS NOT NULL")


def downgrade():
    op.execute("DROP INDEX IF EXISTS ix_work_items_handoff_req")
    op.drop_column("work_items", "handoff_request")
    op.drop_column("conversation_ingest_streams", "bound_chat_id")
