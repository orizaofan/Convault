"""Native message reply_to_message_id for quoting messages in chat and agent workflows.

Revision ID: 0029
Revises: 0028
Create Date: 2026-11-30
"""

from __future__ import annotations

import sqlalchemy as sa
from alembic import op

revision = "0029"
down_revision = "0028"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("messages", sa.Column("reply_to_message_id", sa.String(length=40), nullable=True))
    op.create_index(
        "ix_messages_reply_to",
        "messages",
        ["reply_to_message_id"],
        postgresql_where=sa.text("reply_to_message_id IS NOT NULL"),
    )


def downgrade() -> None:
    op.drop_index("ix_messages_reply_to", table_name="messages")
    op.drop_column("messages", "reply_to_message_id")
