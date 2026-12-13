"""work items: durable tasks inside a conversation, and their execution attempts

Revision ID: 0010
Revises: 0009
Create Date: 2026-11-07 09:00:00

Additive: two new tables and two nullable columns on messages, no change to existing rows.
Instructions, follow-ups, decisions, questions, answers and results are ordinary messages tagged
with messages.work_item_id / messages.work, so they stay in the conversation, its exports and
search. work_items references conversations with ON DELETE CASCADE, so the purge of a deleted
conversation (including by the previous release's code) also removes its work items.

Downgrading drops the tables and columns; the tagged messages remain as plain messages.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = '0010'
down_revision = '0009'
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        'work_items',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('title', sa.String(200), nullable=False),
        sa.Column('objective', sa.Text, nullable=False, server_default=''),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('executor_token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='SET NULL')),
        sa.Column('created_by', postgresql.JSONB, nullable=False),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('updated_at', TS, nullable=False),
        sa.Column('next_step', sa.Text),
        sa.Column('current_run_id', sa.String(40)),
        sa.Column('latest_result_message_id', sa.String(40)),
        sa.Column('history', postgresql.JSONB, nullable=False, server_default='[]'),
    )
    op.create_index('ix_work_items_conv', 'work_items', ['conversation_id', 'updated_at'])
    op.create_index('ix_work_items_executor', 'work_items', ['executor_token_id', 'status'])
    op.create_index('ix_work_items_recent', 'work_items', ['updated_at', 'id'])
    op.create_table(
        'work_runs',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('work_item_id', sa.String(40), sa.ForeignKey('work_items.id', ondelete='CASCADE'), nullable=False),
        sa.Column('attempt', sa.Integer, nullable=False),
        sa.Column('executor_token_id', sa.String(40), nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('claimed_at', TS, nullable=False),
        sa.Column('heartbeat_at', TS, nullable=False),
        sa.Column('lease_expires_at', TS, nullable=False),
        sa.Column('finished_at', TS),
        sa.Column('progress', sa.Text),
        sa.Column('inputs_through_seq', sa.Integer, nullable=False),
        sa.Column('inputs_seen_seq', sa.Integer, nullable=False),
        sa.Column('session_hint', sa.String(300)),
        sa.Column('result_message_id', sa.String(40)),
        sa.UniqueConstraint('work_item_id', 'attempt', name='uq_work_runs_attempt'),
    )
    # At most one active execution per work item, whatever races the application code loses.
    op.create_index('uq_work_runs_active', 'work_runs', ['work_item_id'], unique=True,
                    postgresql_where=sa.text("status = 'active'"))
    op.add_column('messages', sa.Column('work_item_id', sa.String(40)))
    op.add_column('messages', sa.Column('work', postgresql.JSONB))
    op.create_index('ix_messages_work_item', 'messages', ['work_item_id', 'seq'],
                    postgresql_where=sa.text('work_item_id IS NOT NULL'))


def downgrade() -> None:
    op.drop_index('ix_messages_work_item', table_name='messages')
    op.drop_column('messages', 'work')
    op.drop_column('messages', 'work_item_id')
    op.drop_table('work_runs')
    op.drop_table('work_items')
