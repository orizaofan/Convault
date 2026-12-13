"""steward: a scheduled maintenance responsibility held by an executor, with durable memory

Revision ID: 0012
Revises: 0011
Create Date: 2026-11-07 15:00:00

Additive: new tables only. The assignment (who, which conversations, which actions, how often,
paused) is the authority; runs, operations, proposals and memory belong to the assignment, not to
the executor token, so replacing the executor keeps continuity. Downgrading drops these tables.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects import postgresql

revision = '0012'
down_revision = '0011'
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)
J = postgresql.JSONB


def upgrade() -> None:
    op.create_table(
        'steward_assignments',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('executor_token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='SET NULL')),
        sa.Column('conversation_ids', J, nullable=False, server_default='[]'),
        sa.Column('interval_minutes', sa.Integer, nullable=False, server_default='1440'),
        sa.Column('actions', J, nullable=False, server_default='{}'),
        sa.Column('preferences', sa.Text, nullable=False, server_default=''),
        sa.Column('paused', sa.Boolean, nullable=False, server_default='true'),
        sa.Column('config_revision', sa.Integer, nullable=False, server_default='1'),
        sa.Column('next_due_at', TS),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('updated_at', TS, nullable=False),
    )
    op.create_table(
        'steward_runs',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('assignment_id', sa.String(40), sa.ForeignKey('steward_assignments.id', ondelete='CASCADE'), nullable=False),
        sa.Column('attempt', sa.Integer, nullable=False),
        sa.Column('executor_token_id', sa.String(40), nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('claimed_at', TS, nullable=False),
        sa.Column('heartbeat_at', TS, nullable=False),
        sa.Column('lease_expires_at', TS, nullable=False),
        sa.Column('finished_at', TS),
        sa.Column('summary', sa.Text),
        sa.Column('details', sa.Text),
        sa.Column('attention', sa.Text),
        sa.Column('checkpoint', J),
        sa.UniqueConstraint('assignment_id', 'attempt', name='uq_steward_runs_attempt'),
    )
    op.create_index('uq_steward_runs_active', 'steward_runs', ['assignment_id'], unique=True,
                    postgresql_where=sa.text("status = 'active'"))
    op.create_table(
        'steward_operations',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('run_id', sa.String(40), sa.ForeignKey('steward_runs.id', ondelete='CASCADE'), nullable=False),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('conversation_id', sa.String(40)),
        sa.Column('targets', J, nullable=False, server_default='[]'),
        sa.Column('before', J),
        sa.Column('after', J),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('note', sa.Text),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('undone_at', TS),
    )
    op.create_index('ix_steward_operations_run', 'steward_operations', ['run_id', 'created_at'])
    op.create_index('ix_steward_operations_conv', 'steward_operations', ['conversation_id'])
    op.create_table(
        'steward_proposals',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('assignment_id', sa.String(40), sa.ForeignKey('steward_assignments.id', ondelete='CASCADE'), nullable=False),
        sa.Column('run_id', sa.String(40)),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('conversation_ids', J, nullable=False, server_default='[]'),
        sa.Column('refs', J, nullable=False, server_default='[]'),
        sa.Column('summary', sa.Text, nullable=False),
        sa.Column('reason', sa.Text),
        sa.Column('payload', J),
        sa.Column('fingerprint', sa.String(64), nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('decided_at', TS),
    )
    op.create_index('ix_steward_proposals_fp', 'steward_proposals', ['assignment_id', 'fingerprint'])
    op.create_table(
        'steward_memory',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('assignment_id', sa.String(40), sa.ForeignKey('steward_assignments.id', ondelete='CASCADE'), nullable=False),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('basis', sa.String(20), nullable=False),
        sa.Column('text', sa.Text, nullable=False),
        sa.Column('source_refs', J, nullable=False, server_default='[]'),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('revision', sa.Integer, nullable=False),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('updated_at', TS, nullable=False),
        sa.Column('updated_by', J, nullable=False),
    )
    op.create_index('ix_steward_memory_assignment', 'steward_memory', ['assignment_id', 'status'])
    op.create_table(
        'steward_memory_revisions',
        sa.Column('id', sa.BigInteger, primary_key=True, autoincrement=True),
        sa.Column('memory_id', sa.String(40), sa.ForeignKey('steward_memory.id', ondelete='CASCADE'), nullable=False),
        sa.Column('revision', sa.Integer, nullable=False),
        sa.Column('kind', sa.String(20), nullable=False),
        sa.Column('basis', sa.String(20), nullable=False),
        sa.Column('text', sa.Text, nullable=False),
        sa.Column('source_refs', J, nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('changed_at', TS, nullable=False),
        sa.Column('changed_by', J, nullable=False),
    )
    op.create_index('ix_steward_memory_revisions', 'steward_memory_revisions', ['memory_id', 'revision'])


def downgrade() -> None:
    for t in ('steward_memory_revisions', 'steward_memory', 'steward_proposals', 'steward_operations',
              'steward_runs', 'steward_assignments'):
        op.drop_table(t)
