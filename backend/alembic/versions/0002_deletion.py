"""deletion of attachments and conversations

Revision ID: 0002
Revises: 0001
Create Date: 2026-10-31 12:30:00
"""
from alembic import op
import sqlalchemy as sa

revision = '0002'
down_revision = '0001'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('conversations', sa.Column('deleted_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('attachments', sa.Column('deleted_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('messages', sa.Column('deleted_attachment_count', sa.Integer(), server_default='0', nullable=False))
    op.create_index('ix_conversations_deleted', 'conversations', ['deleted_at'],
                    postgresql_where=sa.text('deleted_at IS NOT NULL'))


def downgrade() -> None:
    op.drop_index('ix_conversations_deleted', table_name='conversations')
    op.drop_column('messages', 'deleted_attachment_count')
    op.drop_column('attachments', 'deleted_at')
    op.drop_column('conversations', 'deleted_at')
