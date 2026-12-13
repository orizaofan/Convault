"""steward requests: direct organizing (archive, titles, descriptions, indexing) outside scheduled passes

Revision ID: 0014
Revises: 0013
Create Date: 2026-11-08 12:00:00

Additive: one new table (steward_requests: who asked, what, the request's source and per-item
outcomes; also the queue of requests waiting for the Steward). steward_operations gains request_id
and actor, and run_id becomes nullable, because a direct change belongs to a request, not a pass.
Downgrading removes direct-request operations (there is no pass they could belong to) and the table.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0014'
down_revision = '0013'
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        'steward_requests',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('requested_by', JSONB, nullable=False),
        sa.Column('source', sa.String(200)),
        sa.Column('text', sa.Text, nullable=False, server_default=''),
        sa.Column('items', JSONB, nullable=False, server_default='[]'),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('summary', sa.Text),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('updated_at', TS, nullable=False),
        sa.Column('completed_at', TS),
    )
    op.create_index('ix_steward_requests_status', 'steward_requests', ['status', 'created_at'])
    op.add_column('steward_operations', sa.Column('request_id', sa.String(40)))
    op.add_column('steward_operations', sa.Column('actor', JSONB))
    op.alter_column('steward_operations', 'run_id', existing_type=sa.String(40), nullable=True)
    op.create_index('ix_steward_operations_request', 'steward_operations', ['request_id'])


def downgrade() -> None:
    op.execute("DELETE FROM steward_operations WHERE run_id IS NULL")
    op.drop_index('ix_steward_operations_request', table_name='steward_operations')
    op.alter_column('steward_operations', 'run_id', existing_type=sa.String(40), nullable=False)
    op.drop_column('steward_operations', 'actor')
    op.drop_column('steward_operations', 'request_id')
    op.drop_index('ix_steward_requests_status', table_name='steward_requests')
    op.drop_table('steward_requests')
