"""Track explicit project participation by the agent's credential owner."""
from alembic import op

revision = "c0006"
down_revision = "c0005"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE core.project_agents ADD COLUMN joined_by_user_id INTEGER REFERENCES core.users(id)")
    # Existing narrow grants predate holder consent to project-wide participation.
    op.execute("UPDATE core.project_agents SET revoked_at = now() WHERE revoked_at IS NULL")


def downgrade():
    raise RuntimeError("Holder consent cannot be safely downgraded")
