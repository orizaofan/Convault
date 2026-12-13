"""selective message share links and share link notes

Revision ID: 0024
Revises: 0023
Create Date: 2026-11-21 22:35:00

Additive: share_links.note (optional owner note displayed on the share page) and
share_links.message_ids (nullable JSONB list of message IDs; NULL means the whole
conversation as before). Safe to downgrade without losing existing records.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0024'
down_revision = '0023'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('share_links', sa.Column('note', sa.Text(), nullable=True))
    op.add_column('share_links', sa.Column('message_ids', JSONB, nullable=True))


def downgrade() -> None:
    op.drop_column('share_links', 'message_ids')
    op.drop_column('share_links', 'note')
