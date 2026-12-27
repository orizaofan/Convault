"""When an inbox entry last deserved attention, so a polling client wakes for the same things a webhook does."""
import sqlalchemy as sa
from alembic import op

revision = "t0024_inbox_events"
down_revision = "t0023_correction_checks"


def upgrade():
    op.add_column("agent_inbox", sa.Column("wake_at", sa.TIMESTAMP(timezone=True)))
    op.create_index("ix_agent_inbox_wake", "agent_inbox", ["token_id", "wake_at"],
                    postgresql_where=sa.text("wake_at IS NOT NULL"))


def downgrade():
    op.drop_index("ix_agent_inbox_wake", table_name="agent_inbox")
    op.drop_column("agent_inbox", "wake_at")
