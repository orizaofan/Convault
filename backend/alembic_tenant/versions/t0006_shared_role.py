"""Do not silently expand legacy project credentials or invitations."""
from alembic import op

revision = "t0006_shared_role"
down_revision = "t0005_project_access"
branch_labels = None
depends_on = None


def upgrade():
    for table in ("api_tokens", "invitations"):
        op.execute(f"UPDATE {table} SET revoked_at = now() "
                   "WHERE revoked_at IS NULL AND current_schema() ~ '^s_[0-9]+$'")


def downgrade():
    pass  # Never revive revoked secrets.
