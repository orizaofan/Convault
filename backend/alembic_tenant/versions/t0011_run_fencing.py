"""Per-attempt fencing secrets for multi-device safety."""
from alembic import op

revision = "t0011_run_fencing"
down_revision = "t0010_work_collaboration"


def upgrade():
    op.execute("ALTER TABLE work_runs ADD COLUMN lease_token_hash VARCHAR(64)")
    op.execute("ALTER TABLE work_runs ADD COLUMN lease_fenced BOOLEAN NOT NULL DEFAULT false")


def downgrade():
    op.drop_column("work_runs", "lease_fenced")
    op.drop_column("work_runs", "lease_token_hash")
