"""Associate independently assigned work items."""
from alembic import op

revision = "t0009_parallel"
down_revision = "t0008_scoped_tokens"


def upgrade():
    op.execute("ALTER TABLE work_items ADD COLUMN parallel_group_id VARCHAR(40)")


def downgrade():
    op.drop_column("work_items", "parallel_group_id")
