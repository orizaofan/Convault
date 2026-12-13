"""steward message summaries and on-demand summary requests

Revision ID: 0025
Revises: 0024
Create Date: 2026-11-22 19:40:00

Additive columns on `messages` so the Steward can write a concise summary for
long messages without ever modifying the original message text. Summaries bind
to `text_revision` and become invisible/cleared if the message is edited.
"""
import sqlalchemy as sa
from alembic import op

revision = '0025'
down_revision = '0024'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('messages', sa.Column('summary', sa.Text(), nullable=True))
    op.add_column('messages', sa.Column('summary_text_revision', sa.Integer(), nullable=True))
    op.add_column('messages', sa.Column('summary_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('messages', sa.Column('summary_by_token_id', sa.String(length=40), nullable=True))
    op.add_column('messages', sa.Column('summary_by_name', sa.String(length=200), nullable=True))
    op.add_column('messages', sa.Column('summary_requested_at', sa.DateTime(timezone=True), nullable=True))
    op.create_index(
        'ix_messages_summary_requested',
        'messages',
        ['conversation_id', 'summary_requested_at'],
        unique=False,
        postgresql_where=sa.text('summary_requested_at IS NOT NULL'),
    )


def downgrade() -> None:
    op.drop_index('ix_messages_summary_requested', table_name='messages')
    op.drop_column('messages', 'summary_requested_at')
    op.drop_column('messages', 'summary_by_name')
    op.drop_column('messages', 'summary_by_token_id')
    op.drop_column('messages', 'summary_at')
    op.drop_column('messages', 'summary_text_revision')
    op.drop_column('messages', 'summary')
