"""Additional chat references and per-recipient member notices."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "t0021_chat_context"
down_revision = "t0020_boards"


def upgrade():
    for name in ("reference_message_ids", "mentioned_members"):
        op.add_column("messages", sa.Column(name, JSONB(), nullable=False, server_default="[]"))
    op.create_table(
        "pending_mentions",
        sa.Column("user_id", sa.Integer(), primary_key=True),
        sa.Column("message_id", sa.String(40), sa.ForeignKey("messages.id", ondelete="CASCADE"), primary_key=True),
    )
    op.create_index("ix_pending_mentions_message", "pending_mentions", ["message_id"])


def downgrade():
    op.drop_table("pending_mentions")
    op.drop_column("messages", "mentioned_members")
    op.drop_column("messages", "reference_message_ids")
