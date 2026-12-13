"""scheduled work items and per-conversation auto-indexing

Revision ID: 0023
Revises: 0022
Create Date: 2026-11-21 00:10:00

Additive: conversations.auto_index (false for every existing conversation, so nothing changes unless
enabled by the owner) and work_schedules (empty). Safe to downgrade: dropping them leaves all
conversations, messages, files and already-created work items intact.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0023'
down_revision = '0022'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        'conversations',
        sa.Column('auto_index', sa.Boolean(), nullable=False, server_default=sa.false()),
    )
    op.create_table(
        'work_schedules',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('title', sa.String(200), nullable=False),
        sa.Column('instructions', sa.Text(), nullable=False),
        sa.Column('objective', sa.Text()),
        sa.Column('executor_token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='SET NULL')),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('time_of_day', sa.String(5)),
        sa.Column('weekdays', JSONB, nullable=False, server_default='[]'),
        sa.Column('interval_minutes', sa.Integer()),
        sa.Column('timezone', sa.String(64), nullable=False, server_default='UTC'),
        sa.Column('enabled', sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column('next_run_at', sa.DateTime(timezone=True)),
        sa.Column('last_run_at', sa.DateTime(timezone=True)),
        sa.Column('last_work_item_id', sa.String(40), sa.ForeignKey('work_items.id', ondelete='SET NULL')),
        sa.Column('last_skip_reason', sa.Text()),
        sa.Column('run_count', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index('ix_work_schedules_conv', 'work_schedules', ['conversation_id', 'created_at'])
    op.create_index(
        'ix_work_schedules_due',
        'work_schedules',
        ['enabled', 'next_run_at'],
        postgresql_where=sa.text('enabled = true'),
    )


def downgrade() -> None:
    op.drop_index('ix_work_schedules_due', table_name='work_schedules')
    op.drop_index('ix_work_schedules_conv', table_name='work_schedules')
    op.drop_table('work_schedules')
    op.drop_column('conversations', 'auto_index')
