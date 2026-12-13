"""Attribute project invitations and keep per-member result receipts."""
from alembic import op

revision = "t0005_project_access"
down_revision = "t0004_space_authors"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE invitations ADD COLUMN issuer_user_id INTEGER")
    op.execute("ALTER TABLE work_items ADD COLUMN space_result_seen JSONB NOT NULL DEFAULT '{}'")
    # Legacy project invitations have no provable issuer. Personal invitations are unaffected.
    op.execute("UPDATE invitations SET revoked_at = now() WHERE revoked_at IS NULL AND current_schema() ~ '^s_[0-9]+$'")


def downgrade():
    op.execute("ALTER TABLE work_items DROP COLUMN space_result_seen")
    op.execute("ALTER TABLE invitations DROP COLUMN issuer_user_id")
