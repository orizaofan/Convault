"""search indexes: trigram (substring, case-insensitive) and time-ordered scans

Revision ID: 0007
Revises: 0006
Create Date: 2026-11-03 10:00:00

Additive, indexes only (no data changes). pg_trgm is created by the migration (owner) role; the
runtime role needs no new privilege to use the indexes. Trigram indexes serve terms of 3 or more
characters (Chinese included); shorter terms are answered by walking the time-ordered indexes
(see services/search.py), so both kinds are created here.
"""
from alembic import op

revision = '0007'
down_revision = '0006'
branch_labels = None
depends_on = None

TRGM = (
    ('ix_messages_text_trgm', 'messages', 'text'),
    ('ix_attachments_name_trgm', 'attachments', 'original_name'),
    ('ix_conversations_title_trgm', 'conversations', 'title'),
    ('ix_conversations_description_trgm', 'conversations', 'description'),
)


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS pg_trgm")
    for name, table, col in TRGM:
        op.execute(f"CREATE INDEX {name} ON {table} USING gin ({col} gin_trgm_ops)")
    op.create_index('ix_messages_created', 'messages', ['created_at', 'id'])
    op.create_index('ix_conversations_created', 'conversations', ['created_at', 'id'])


def downgrade() -> None:
    op.drop_index('ix_conversations_created', table_name='conversations')
    op.drop_index('ix_messages_created', table_name='messages')
    for name, table, _ in TRGM:
        op.drop_index(name, table_name=table)
    # The extension is left in place: dropping it could break objects created outside Convault.
