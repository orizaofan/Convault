"""Recorder tokens: token-authored conversations/messages, upload sessions, idempotency

Revision ID: 0005
Revises: 0004
Create Date: 2026-11-02 10:00:00

Additive. Existing tokens keep scopes ["read", "export"]; no permission is added to any token.
"""
from alembic import op
import sqlalchemy as sa

revision = '0005'
down_revision = '0004'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('conversations', sa.Column('created_by_token_id', sa.String(length=40), nullable=True))
    op.create_index('ix_conversations_token_time', 'conversations', ['created_by_token_id', 'created_at'],
                    postgresql_where=sa.text('created_by_token_id IS NOT NULL'))
    op.add_column('messages', sa.Column('created_by_token_id', sa.String(length=40), nullable=True))
    op.create_index('ix_messages_token_time', 'messages', ['created_by_token_id', 'created_at'],
                    postgresql_where=sa.text('created_by_token_id IS NOT NULL'))
    op.create_table('upload_sessions',
    sa.Column('id', sa.String(length=40), nullable=False),
    sa.Column('token_id', sa.String(length=40), nullable=False),
    sa.Column('conversation_id', sa.String(length=40), nullable=False),
    sa.Column('original_name', sa.Text(), nullable=False),
    sa.Column('declared_size', sa.BigInteger(), nullable=False),
    sa.Column('declared_sha256', sa.String(length=64), nullable=True),
    sa.Column('reported_mime', sa.String(length=255), nullable=True),
    sa.Column('status', sa.String(length=20), nullable=False),
    sa.Column('attachment_id', sa.String(length=40), nullable=True),
    sa.Column('error', sa.Text(), nullable=True),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
    sa.Column('completed_at', sa.DateTime(timezone=True), nullable=True),
    sa.ForeignKeyConstraint(['token_id'], ['api_tokens.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['conversation_id'], ['conversations.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['attachment_id'], ['attachments.id'], ondelete='SET NULL'),
    sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_upload_sessions_token', 'upload_sessions', ['token_id', 'created_at'])
    op.create_index('ix_upload_sessions_open', 'upload_sessions', ['status', 'expires_at'])
    op.create_table('idempotency_records',
    sa.Column('token_id', sa.String(length=40), nullable=False),
    sa.Column('key', sa.String(length=100), nullable=False),
    sa.Column('operation', sa.String(length=40), nullable=False),
    sa.Column('request_sha256', sa.String(length=64), nullable=False),
    sa.Column('result_id', sa.String(length=40), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.ForeignKeyConstraint(['token_id'], ['api_tokens.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('token_id', 'key'),
    )


def downgrade() -> None:
    op.drop_table('idempotency_records')
    op.drop_index('ix_upload_sessions_open', table_name='upload_sessions')
    op.drop_index('ix_upload_sessions_token', table_name='upload_sessions')
    op.drop_table('upload_sessions')
    op.drop_index('ix_messages_token_time', table_name='messages')
    op.drop_column('messages', 'created_by_token_id')
    op.drop_index('ix_conversations_token_time', table_name='conversations')
    op.drop_column('conversations', 'created_by_token_id')
