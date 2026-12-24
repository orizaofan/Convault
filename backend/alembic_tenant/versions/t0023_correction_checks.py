"""Private, version-bound checks on explicit corrections."""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = "t0023_correction_checks"
down_revision = "t0022_consultations"


def upgrade():
    op.add_column("messages", sa.Column("correction_check", JSONB(none_as_null=True)))
    op.create_index("ix_messages_correction", "messages", ["conversation_id", "seq"],
                    postgresql_where=sa.text("correction_check IS NOT NULL"))


def downgrade():
    op.drop_index("ix_messages_correction", table_name="messages")
    op.drop_column("messages", "correction_check")
