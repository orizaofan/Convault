"""work items: an optional handoff note (facts, user decisions, suggestions) that cites its sources

Revision ID: 0015
Revises: 0014
Create Date: 2026-11-08 13:00:00

Additive: one nullable column. Whether the note is current is computed from the records on every
read (later inputs, a newer result, edited or deleted sources), so nothing else is stored.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0015'
down_revision = '0014'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('work_items', sa.Column('handoff', JSONB))


def downgrade() -> None:
    op.drop_column('work_items', 'handoff')
