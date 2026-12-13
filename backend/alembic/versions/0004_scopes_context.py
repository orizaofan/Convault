"""conversation-scoped tokens, conversation description, pinned messages, export context

Revision ID: 0004
Revises: 0003
Create Date: 2026-11-01 10:00:00
"""
from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

revision = '0004'
down_revision = '0003'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('api_tokens', sa.Column('all_conversations', sa.Boolean(), server_default='false', nullable=False))
    op.add_column('api_tokens', sa.Column('scope_updated_at', sa.DateTime(timezone=True), nullable=True))
    # Every token that exists now was created without a scope: it keeps access to all conversations.
    op.execute("UPDATE api_tokens SET all_conversations = true")
    op.create_table('api_token_conversations',
    sa.Column('token_id', sa.String(length=40), nullable=False),
    sa.Column('conversation_id', sa.String(length=40), nullable=False),
    sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
    sa.ForeignKeyConstraint(['token_id'], ['api_tokens.id'], ondelete='CASCADE'),
    sa.ForeignKeyConstraint(['conversation_id'], ['conversations.id'], ondelete='CASCADE'),
    sa.PrimaryKeyConstraint('token_id', 'conversation_id'),
    )
    op.create_index('ix_token_conversations_conv', 'api_token_conversations', ['conversation_id'])
    op.add_column('conversations', sa.Column('description', sa.Text(), server_default='', nullable=False))
    op.add_column('conversations', sa.Column('description_updated_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('messages', sa.Column('pinned_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('exports', sa.Column('context', postgresql.JSONB(astext_type=sa.Text()), nullable=True))
    op.create_index('ix_attachments_conv_files', 'attachments', ['conversation_id', 'status', 'created_at'])


def downgrade() -> None:
    op.drop_index('ix_attachments_conv_files', table_name='attachments')
    op.drop_column('exports', 'context')
    op.drop_column('messages', 'pinned_at')
    op.drop_column('conversations', 'description_updated_at')
    op.drop_column('conversations', 'description')
    op.drop_index('ix_token_conversations_conv', table_name='api_token_conversations')
    op.drop_table('api_token_conversations')
    op.drop_column('api_tokens', 'scope_updated_at')
    op.drop_column('api_tokens', 'all_conversations')
