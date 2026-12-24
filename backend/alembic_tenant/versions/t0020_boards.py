"""One drawing per conversation, with incremental snapshots and idempotent receipts."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "t0020_boards"
down_revision = "t0019_schedule_actor"


def upgrade():
    op.create_table(
        "board_commits",
        sa.Column("conversation_id", sa.String(40), sa.ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("seq", sa.BigInteger(), primary_key=True),
        sa.Column("op_id", sa.String(80), nullable=False),
        sa.Column("author_id", sa.Integer(), nullable=False),
        sa.UniqueConstraint("conversation_id", "op_id"),
    )
    op.create_table(
        "board_elements",
        sa.Column("conversation_id", sa.String(40), sa.ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("element_id", sa.String(80), primary_key=True),
        sa.Column("seq", sa.BigInteger(), nullable=False),
        sa.Column("revision", sa.String(80), nullable=False),
        sa.Column("value", JSONB(none_as_null=True)),
    )
    op.create_index("ix_board_changes", "board_elements", ["conversation_id", "seq"])


def downgrade():
    op.drop_table("board_elements")
    op.drop_table("board_commits")
