"""executor capacity: reported executor status, task requirements and the reason a task waits

Revision ID: 0016
Revises: 0015
Create Date: 2026-11-08 14:00:00

Additive: one new table (executor_status: one row per executor token, as last reported by its
runtime) and two nullable columns on work_items (requirements, waiting).
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0016'
down_revision = '0015'
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        'executor_status',
        sa.Column('token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('host_id', sa.String(64)),
        sa.Column('host_label', sa.String(100)),
        sa.Column('capabilities', JSONB, nullable=False, server_default='[]'),
        sa.Column('max_concurrent', sa.Integer, nullable=False, server_default='1'),
        sa.Column('host_max_concurrent', sa.Integer),
        sa.Column('measurements', JSONB, nullable=False, server_default='{}'),
        sa.Column('workload', JSONB, nullable=False, server_default='{}'),
        sa.Column('runtime', sa.String(100)),
        sa.Column('reported_at', TS, nullable=False),
    )
    op.create_index('ix_executor_status_host', 'executor_status', ['host_id'])
    op.add_column('work_items', sa.Column('requirements', JSONB))
    op.add_column('work_items', sa.Column('waiting', JSONB))


def downgrade() -> None:
    op.drop_column('work_items', 'waiting')
    op.drop_column('work_items', 'requirements')
    op.drop_index('ix_executor_status_host', table_name='executor_status')
    op.drop_table('executor_status')
