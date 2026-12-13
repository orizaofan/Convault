"""private conversations and the "all but private" token scope

Revision ID: 0019
Revises: 0018
Create Date: 2026-11-10 14:00:00

Additive: conversations.private (false for every existing conversation) and api_tokens.all_but_private
(false for every existing token, so no token gains access by this migration; the owner switches tokens
one by one). Downgrading drops both columns: private conversations become ordinary again and tokens
switched to "all but private" fall back to their explicit grants.
"""
import sqlalchemy as sa
from alembic import op

revision = '0019'
down_revision = '0018'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('conversations', sa.Column('private', sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column('api_tokens', sa.Column('all_but_private', sa.Boolean(), nullable=False, server_default=sa.false()))


def downgrade() -> None:
    op.drop_column('api_tokens', 'all_but_private')
    op.drop_column('conversations', 'private')
