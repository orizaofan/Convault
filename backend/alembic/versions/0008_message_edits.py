"""message text editing (web admin) and per-snapshot copies of edited text

Revision ID: 0008
Revises: 0007
Create Date: 2026-11-04 12:00:00

Additive: messages gain edited_at and text_revision (optimistic concurrency for edits);
export_items gain text / edited_at, filled only when a message is edited after the snapshot was
taken (copy-on-write), so an export keeps the text it captured. Deleting messages needs no schema
change. Downgrade drops the columns (existing edits stay as plain text, unmarked).
"""
from alembic import op
import sqlalchemy as sa

revision = '0008'
down_revision = '0007'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('messages', sa.Column('edited_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('messages', sa.Column('text_revision', sa.Integer(), server_default='0', nullable=False))
    op.add_column('export_items', sa.Column('text', sa.Text(), nullable=True))
    op.add_column('export_items', sa.Column('edited_at', sa.DateTime(timezone=True), nullable=True))


def downgrade() -> None:
    op.drop_column('export_items', 'edited_at')
    op.drop_column('export_items', 'text')
    op.drop_column('messages', 'text_revision')
    op.drop_column('messages', 'edited_at')
