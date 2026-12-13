"""Support credential routing and capacity lookups across spaces."""
from alembic import op

revision = "c0016"
down_revision = "c0015"
branch_labels = None
depends_on = None


def upgrade():
    op.create_index("ix_project_agents_agent_space", "project_agents", ["agent_id", "space_id"], schema="core")


def downgrade():
    op.drop_index("ix_project_agents_agent_space", table_name="project_agents", schema="core")
