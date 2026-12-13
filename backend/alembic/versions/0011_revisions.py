"""attachment revisions: an attachment may declare which earlier attachment it revises

Revision ID: 0011
Revises: 0010
Create Date: 2026-11-07 12:00:00

Additive: three nullable columns on attachments and an index; no existing row is changed (files
without a declared link simply have none: "relationship unknown"). revision_group_id is the id
of the family's first file, so the family survives the deletion of any member.

Downgrading drops the columns: the files stay, their links are forgotten.
"""
import sqlalchemy as sa
from alembic import op

revision = '0011'
down_revision = '0010'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('attachments', sa.Column('revises_attachment_id', sa.String(40)))
    op.add_column('attachments', sa.Column('revision_group_id', sa.String(40)))
    op.add_column('attachments', sa.Column('revision_note', sa.Text))
    op.create_index('ix_attachments_revision_group', 'attachments', ['revision_group_id'],
                    postgresql_where=sa.text('revision_group_id IS NOT NULL'))


def downgrade() -> None:
    op.drop_index('ix_attachments_revision_group', table_name='attachments')
    op.drop_column('attachments', 'revision_note')
    op.drop_column('attachments', 'revision_group_id')
    op.drop_column('attachments', 'revises_attachment_id')
