"""result seen state: which delivered result the user has opened, across devices

Revision ID: 0018
Revises: 0017
Create Date: 2026-11-08 18:00:00

Additive: one nullable column on work_items (the latest result message the user opened). Opening a
result is not accepting it. Downgrading drops the column: every delivered result shows as new once.
"""
import sqlalchemy as sa
from alembic import op

revision = '0018'
down_revision = '0017'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('work_items', sa.Column('result_seen_id', sa.String(40)))


def downgrade() -> None:
    op.drop_column('work_items', 'result_seen_id')
