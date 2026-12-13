"""Conversation-scoped external message ingest streams (Kafka-style sink cursor & credentials)."""
from alembic import op

revision = "t0013_conversation_ingest"
down_revision = "t0012_lease_replay"


def upgrade():
    op.execute(
        """
        CREATE TABLE conversation_ingest_streams (
            id VARCHAR(40) PRIMARY KEY,
            conversation_id VARCHAR(40) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
            name VARCHAR(120) NOT NULL,
            default_provider VARCHAR(40) NOT NULL DEFAULT 'wecom',
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            token_prefix VARCHAR(24) NOT NULL,
            cursor VARCHAR(500),
            cursor_updated_at TIMESTAMPTZ,
            ingested_messages BIGINT NOT NULL DEFAULT 0,
            ingested_attachments BIGINT NOT NULL DEFAULT 0,
            last_ingested_at TIMESTAMPTZ,
            created_by_user_id INTEGER,
            created_at TIMESTAMPTZ NOT NULL,
            expires_at TIMESTAMPTZ,
            revoked_at TIMESTAMPTZ
        )
        """
    )
    op.execute(
        "CREATE INDEX ix_ingest_streams_conv ON conversation_ingest_streams (conversation_id, created_at)"
    )
    op.execute(
        "ALTER TABLE upload_sessions ADD COLUMN ingest_stream_id VARCHAR(40) "
        "REFERENCES conversation_ingest_streams(id) ON DELETE CASCADE"
    )
    op.execute(
        "CREATE INDEX ix_upload_sessions_ingest_stream ON upload_sessions (ingest_stream_id, created_at) "
        "WHERE ingest_stream_id IS NOT NULL"
    )


def downgrade():
    op.execute("DROP INDEX IF EXISTS ix_upload_sessions_ingest_stream")
    op.drop_column("upload_sessions", "ingest_stream_id")
    op.execute("DROP INDEX IF EXISTS ix_ingest_streams_conv")
    op.drop_table("conversation_ingest_streams")
