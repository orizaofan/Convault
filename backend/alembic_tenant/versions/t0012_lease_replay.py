"""Keep claim retries stable without storing plaintext lease credentials."""
from alembic import op
import sqlalchemy as sa

revision = "t0012_lease_replay"
down_revision = "t0011_run_fencing"


def upgrade():
    op.add_column("work_runs", sa.Column("lease_token_box", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("work_runs", "lease_token_box")
