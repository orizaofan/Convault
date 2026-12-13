"""token wake-up webhooks for Grok Bot and other external agent routines

Revision ID: 0026
Revises: 0025
Create Date: 2026-11-22 21:32:00

Additive nullable columns on `api_tokens` storing encrypted wake-up webhook
configuration (Standard Webhooks / Bearer / custom header / none) and last
delivery status. Safe to downgrade without losing existing token records.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0026'
down_revision = '0025'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('api_tokens', sa.Column('webhook_url', sa.Text(), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_auth_mode', sa.String(length=24), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_header_name', sa.String(length=80), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_secret_box', sa.Text(), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_events', JSONB, nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_last_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_last_status', sa.Integer(), nullable=True))
    op.add_column('api_tokens', sa.Column('webhook_last_error', sa.Text(), nullable=True))


def downgrade() -> None:
    op.drop_column('api_tokens', 'webhook_last_error')
    op.drop_column('api_tokens', 'webhook_last_status')
    op.drop_column('api_tokens', 'webhook_last_at')
    op.drop_column('api_tokens', 'webhook_events')
    op.drop_column('api_tokens', 'webhook_secret_box')
    op.drop_column('api_tokens', 'webhook_header_name')
    op.drop_column('api_tokens', 'webhook_auth_mode')
    op.drop_column('api_tokens', 'webhook_url')
