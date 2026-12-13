"""tool_traces table for MCP, webhook, and agent-reported execution tracing

Revision ID: 0028
Revises: 0027
Create Date: 2026-11-30 22:15:00

Additive table storing strictly sanitized metadata (tool name, duration, ok/error,
resource IDs, and scalar counts — never message text or credentials) so every
task run and global ops view shows an auditable execution timeline.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0028'
down_revision = '0027'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'tool_traces',
        sa.Column('id', sa.BigInteger(), primary_key=True, autoincrement=True),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.text('now()')),
        sa.Column('source', sa.String(length=16), nullable=False),
        sa.Column('token_id', sa.String(length=40), nullable=True),
        sa.Column('token_name', sa.String(length=200), nullable=True),
        sa.Column('tool_name', sa.String(length=80), nullable=False),
        sa.Column('ok', sa.Boolean(), nullable=False, server_default=sa.text('true')),
        sa.Column('duration_ms', sa.Integer(), nullable=True),
        sa.Column('error_code', sa.String(length=40), nullable=True),
        sa.Column('error_message', sa.String(length=500), nullable=True),
        sa.Column('conversation_id', sa.String(length=40), nullable=True),
        sa.Column('work_item_id', sa.String(length=40), nullable=True),
        sa.Column('run_id', sa.String(length=40), nullable=True),
        sa.Column('message_id', sa.String(length=40), nullable=True),
        sa.Column('summary', JSONB, nullable=True),
    )
    op.create_index('ix_tool_traces_created', 'tool_traces', ['created_at', 'id'])
    op.create_index(
        'ix_tool_traces_work_item',
        'tool_traces',
        ['work_item_id', 'created_at'],
        postgresql_where=sa.text('work_item_id IS NOT NULL'),
    )
    op.create_index(
        'ix_tool_traces_token',
        'tool_traces',
        ['token_id', 'created_at'],
        postgresql_where=sa.text('token_id IS NOT NULL'),
    )
    op.create_index(
        'ix_tool_traces_conv',
        'tool_traces',
        ['conversation_id', 'created_at'],
        postgresql_where=sa.text('conversation_id IS NOT NULL'),
    )


def downgrade() -> None:
    op.drop_index('ix_tool_traces_conv', table_name='tool_traces')
    op.drop_index('ix_tool_traces_token', table_name='tool_traces')
    op.drop_index('ix_tool_traces_work_item', table_name='tool_traces')
    op.drop_index('ix_tool_traces_created', table_name='tool_traces')
    op.drop_table('tool_traces')
