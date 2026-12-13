"""Remember who configured shared schedules. Leave historical actors unknown."""
import sqlalchemy as sa
from alembic import op

revision = "t0019_schedule_actor"
down_revision = "t0018_manual_actions"


def upgrade():
    op.add_column("work_schedules", sa.Column("configured_by_user_id", sa.Integer(), nullable=True))


def downgrade():
    op.drop_column("work_schedules", "configured_by_user_id")
