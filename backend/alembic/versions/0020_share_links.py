"""share links: time-limited, revocable read links to one conversation

Revision ID: 0020
Revises: 0019
Create Date: 2026-11-11 09:00:00

Additive: a new table, empty after the migration (no conversation is shared by it). Downgrading drops
the table, which revokes every share link.
"""
import sqlalchemy as sa
from alembic import op

revision = '0020'
down_revision = '0019'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'share_links',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_hash', sa.String(64), nullable=False, unique=True),
        sa.Column('include_files', sa.Boolean(), nullable=False, server_default=sa.true()),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('revoked_at', sa.DateTime(timezone=True)),
        sa.Column('open_count', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('file_count', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('last_opened_at', sa.DateTime(timezone=True)),
    )
    op.create_index('ix_share_links_conversation_id', 'share_links', ['conversation_id'])


def downgrade() -> None:
    op.drop_index('ix_share_links_conversation_id', table_name='share_links')
    op.drop_table('share_links')
