"""Reserve short manual-action cooldowns on the resource being operated on."""
import sqlalchemy as sa
from alembic import op

revision = "t0018_manual_actions"
down_revision = "t0017_owner_approval"


def upgrade():
    op.add_column("api_tokens", sa.Column("manual_wake_until", sa.DateTime(timezone=True)))
    op.add_column("api_tokens", sa.Column("test_wake_until", sa.DateTime(timezone=True)))
    op.add_column("work_schedules", sa.Column("manual_run_until", sa.DateTime(timezone=True)))


def downgrade():
    op.drop_column("work_schedules", "manual_run_until")
    op.drop_column("api_tokens", "test_wake_until")
    op.drop_column("api_tokens", "manual_wake_until")
