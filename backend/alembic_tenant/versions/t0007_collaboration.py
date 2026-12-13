"""Focused agent attention and explicit task dependencies/review bases."""
from alembic import op

revision = "t0007_collaboration"
down_revision = "t0006_shared_role"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
      ALTER TABLE download_grants ADD COLUMN connection_version BIGINT;
      ALTER TABLE messages ADD COLUMN mention_token_ids JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE work_runs ADD COLUMN dependency_basis JSONB NOT NULL DEFAULT '[]';
      CREATE TABLE agent_follows (
        token_id VARCHAR(40) REFERENCES api_tokens(id) ON DELETE CASCADE,
        conversation_id VARCHAR(40) REFERENCES conversations(id) ON DELETE CASCADE,
        enabled BOOLEAN NOT NULL DEFAULT true, PRIMARY KEY(token_id,conversation_id));
      CREATE INDEX ix_agent_follows_conversation ON agent_follows(conversation_id) WHERE enabled;
      CREATE TABLE agent_inbox (
        id VARCHAR(40) PRIMARY KEY, token_id VARCHAR(40) NOT NULL REFERENCES api_tokens(id) ON DELETE CASCADE,
        conversation_id VARCHAR(40) NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL, resource_id VARCHAR(40) NOT NULL,
        message_id VARCHAR(40), version BIGINT NOT NULL DEFAULT 1, seen_version BIGINT NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE(token_id,kind,resource_id));
      CREATE INDEX ix_agent_inbox_unread ON agent_inbox(token_id,updated_at) WHERE seen_version<version;
      CREATE TABLE work_links (
        id VARCHAR(40) PRIMARY KEY,
        work_item_id VARCHAR(40) NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        source_work_item_id VARCHAR(40) NOT NULL REFERENCES work_items(id) ON DELETE CASCADE,
        kind VARCHAR(20) NOT NULL CHECK(kind IN ('depends_on','review')),
        source_result_id VARCHAR(40), source_result_digest VARCHAR(64), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE(work_item_id,source_work_item_id,kind), CHECK(work_item_id<>source_work_item_id));
      CREATE INDEX ix_work_links_source ON work_links(source_work_item_id);
      UPDATE api_tokens
         SET webhook_events = webhook_events || '["attention"]'::jsonb
       WHERE webhook_url IS NOT NULL
         AND jsonb_typeof(webhook_events) = 'array'
         AND webhook_events @> '["work_assigned","work_answered"]'::jsonb
         AND NOT (webhook_events ? 'attention');
    """)


def downgrade():
    op.execute("ALTER TABLE download_grants DROP COLUMN connection_version; DROP TABLE work_links; DROP TABLE agent_inbox; DROP TABLE agent_follows; ALTER TABLE messages DROP COLUMN mention_token_ids; ALTER TABLE work_runs DROP COLUMN dependency_basis;")
