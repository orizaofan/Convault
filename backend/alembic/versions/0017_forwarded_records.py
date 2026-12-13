"""forwarded records: a message can be a card of selected messages forwarded from a conversation

Revision ID: 0017
Revises: 0016
Create Date: 2026-11-08 15:00:00

Additive: one nullable JSONB column on messages (the snapshot: speakers, times, text, attachment
references or copies, source ids). Downgrading drops the column; the card messages stay as plain
text transcripts with their attachments.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0017'
down_revision = '0016'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('messages', sa.Column('forward', JSONB))
    op.create_index('ix_messages_forward', 'messages', ['forward'], postgresql_using='gin',
                    postgresql_where=sa.text('forward IS NOT NULL'))


def downgrade() -> None:
    op.drop_index('ix_messages_forward', table_name='messages')
    op.drop_column('messages', 'forward')
