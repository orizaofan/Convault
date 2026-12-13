"""Persist collaboration plans and version-specific human confirmation."""
from alembic import op

revision = 't0010_work_collaboration'
down_revision = 't0009_parallel'


def upgrade():
    op.execute('ALTER TABLE work_items ADD COLUMN collaboration JSONB')


def downgrade():
    op.drop_column('work_items', 'collaboration')
