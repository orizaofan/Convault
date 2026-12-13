"""content index: extracted text / OCR of attachments (derived, rebuildable)

Revision ID: 0009
Revises: 0008
Create Date: 2026-11-05 12:00:00

Additive: two new tables, no change to existing rows. Both reference attachments with ON DELETE
CASCADE, so the purge of a deleted attachment also removes its extracted text. Downgrading drops
them; nothing else depends on them and the original files are untouched.
"""
import sqlalchemy as sa
from alembic import op

revision = '0009'
down_revision = '0008'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        'attachment_contents',
        sa.Column('attachment_id', sa.String(40), sa.ForeignKey('attachments.id', ondelete='CASCADE'), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('status', sa.String(20), nullable=False),
        sa.Column('run_id', sa.String(40), nullable=False),
        sa.Column('attempts', sa.Integer, nullable=False),
        sa.Column('extractor_version', sa.Integer, nullable=False),
        sa.Column('method', sa.String(20)),
        sa.Column('pages_total', sa.Integer),
        sa.Column('pages_done', sa.Integer),
        sa.Column('chars', sa.Integer, nullable=False),
        sa.Column('error_code', sa.String(40)),
        sa.Column('chunks_sha256', sa.String(64)),
        sa.Column('chunks_version', sa.Integer),
        sa.Column('requested_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('started_at', sa.DateTime(timezone=True)),
        sa.Column('finished_at', sa.DateTime(timezone=True)),
    )
    op.create_index('ix_attachment_contents_conv', 'attachment_contents', ['conversation_id', 'status'])
    op.create_table(
        'attachment_text_chunks',
        sa.Column('id', sa.BigInteger, primary_key=True, autoincrement=True),
        sa.Column('attachment_id', sa.String(40), sa.ForeignKey('attachments.id', ondelete='CASCADE'), nullable=False),
        sa.Column('ordinal', sa.Integer, nullable=False),
        sa.Column('page', sa.Integer),
        sa.Column('method', sa.String(10), nullable=False),
        sa.Column('text', sa.Text, nullable=False),
    )
    op.create_index('ix_text_chunks_attachment', 'attachment_text_chunks', ['attachment_id', 'ordinal'])
    op.execute("CREATE INDEX ix_text_chunks_text_trgm ON attachment_text_chunks USING gin (text gin_trgm_ops)")


def downgrade() -> None:
    op.drop_table('attachment_text_chunks')
    op.drop_table('attachment_contents')
