"""file transfers: a durable manifest for multi-file preservation into one conversation

Revision ID: 0013
Revises: 0012
Create Date: 2026-11-08 00:00:00

Additive: two new tables. Upload capabilities (cvu_) reuse download_grants (scope_kind "upload"),
so they need no schema change. Downgrading drops the manifests; attachments already stored stay.
"""
import sqlalchemy as sa
from alembic import op

revision = '0013'
down_revision = '0012'
branch_labels = None
depends_on = None

TS = sa.DateTime(timezone=True)


def upgrade() -> None:
    op.create_table(
        'file_transfers',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('label', sa.Text, nullable=False),
        sa.Column('created_by_token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='SET NULL')),
        sa.Column('source_note', sa.Text),
        sa.Column('created_at', TS, nullable=False),
        sa.Column('updated_at', TS, nullable=False),
        sa.UniqueConstraint('conversation_id', 'label', name='uq_file_transfers_label'),
    )
    op.create_table(
        'file_transfer_items',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('transfer_id', sa.String(40), sa.ForeignKey('file_transfers.id', ondelete='CASCADE'), nullable=False),
        sa.Column('position', sa.Integer, nullable=False),
        sa.Column('path', sa.Text, nullable=False),
        sa.Column('size_bytes', sa.BigInteger, nullable=False),
        sa.Column('sha256', sa.String(64), nullable=False),
        sa.Column('selected', sa.Boolean),
        sa.Column('exclusion_reason', sa.Text),
        sa.Column('state', sa.String(20), nullable=False, server_default='waiting'),
        sa.Column('upload_session_id', sa.String(40), sa.ForeignKey('upload_sessions.id', ondelete='SET NULL')),
        sa.Column('attachment_id', sa.String(40)),
        sa.Column('message_id', sa.String(40)),
        sa.Column('problem', sa.Text),
        sa.Column('updated_at', sa.DateTime(timezone=True), nullable=False),
        sa.UniqueConstraint('transfer_id', 'path', name='uq_file_transfer_items_path'),
    )
    op.create_index('ix_file_transfer_items_session', 'file_transfer_items', ['upload_session_id'])


def downgrade() -> None:
    op.drop_table('file_transfer_items')
    op.drop_table('file_transfers')
