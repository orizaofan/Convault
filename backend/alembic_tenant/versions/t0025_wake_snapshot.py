"""Separate wake metadata from the latest inbox update; track commit visibility."""
import sqlalchemy as sa
from alembic import op

revision = "t0025_wake_snapshot"
down_revision = "t0024_inbox_events"


def upgrade():
    op.add_column("agent_inbox", sa.Column("wake_xid", sa.BigInteger()))
    op.add_column("agent_inbox", sa.Column("wake_version", sa.BigInteger()))
    op.add_column("agent_inbox", sa.Column("wake_message_id", sa.String(40)))
    # A pre-upgrade timestamp cannot identify the original wake after a silent write.
    # Legacy cursors force an inbox sync. No old entry is presented as a new wake.
    op.create_index("ix_agent_inbox_wake_xid", "agent_inbox", ["token_id", "wake_xid", "id"],
                    postgresql_where=sa.text("wake_xid IS NOT NULL"))
    op.drop_index("ix_agent_inbox_wake", table_name="agent_inbox")


def downgrade():
    op.create_index("ix_agent_inbox_wake", "agent_inbox", ["token_id", "wake_at"],
                    postgresql_where=sa.text("wake_at IS NOT NULL"))
    op.drop_index("ix_agent_inbox_wake_xid", table_name="agent_inbox")
    for name in ("wake_message_id", "wake_version", "wake_xid"):
        op.drop_column("agent_inbox", name)
