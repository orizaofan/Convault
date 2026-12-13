"""Allow ingest-owned uploads and version external synchronization checkpoints."""

from alembic import op

revision = "t0014_ingest_integrity"
down_revision = "t0013_conversation_ingest"


def upgrade():
    op.execute(
        "ALTER TABLE conversation_ingest_streams "
        "ADD COLUMN cursor_version BIGINT NOT NULL DEFAULT 0"
    )
    op.drop_constraint("ck_upload_sessions_owner", "upload_sessions", type_="check")
    op.create_check_constraint(
        "ck_upload_sessions_owner", "upload_sessions",
        "num_nonnulls(token_id, user_id, ingest_stream_id) = 1",
    )


def downgrade():
    # Existing ingest-owned sessions must be removed explicitly before downgrading;
    # restoring the old constraint otherwise fails atomically without deleting data.
    op.drop_constraint("ck_upload_sessions_owner", "upload_sessions", type_="check")
    op.create_check_constraint(
        "ck_upload_sessions_owner", "upload_sessions",
        "(token_id IS NULL) <> (user_id IS NULL)",
    )
    op.drop_column("conversation_ingest_streams", "cursor_version")
