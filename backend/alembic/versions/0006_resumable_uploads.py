"""resumable chunked upload sessions for the web UI and Recorder tokens

Revision ID: 0006
Revises: 0005
Create Date: 2026-11-02 12:00:00

Additive: upload_sessions gains an owner user, progress and a chunk-writer lease; token_id becomes
optional (web sessions have none). Recorder sessions left in the old "uploading"/"uploaded"
states are closed (expired) so the worker removes their bytes; clients start a new upload.
"""
from alembic import op
import sqlalchemy as sa

revision = '0006'
down_revision = '0005'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.alter_column('upload_sessions', 'token_id', existing_type=sa.String(length=40), nullable=True)
    op.add_column('upload_sessions', sa.Column('user_id', sa.Integer(), nullable=True))
    op.create_foreign_key('fk_upload_sessions_user', 'upload_sessions', 'users', ['user_id'], ['id'], ondelete='CASCADE')
    op.add_column('upload_sessions', sa.Column('received_bytes', sa.BigInteger(), server_default='0', nullable=False))
    op.add_column('upload_sessions', sa.Column('writer_lease', sa.String(length=40), nullable=True))
    op.add_column('upload_sessions', sa.Column('writer_lease_at', sa.DateTime(timezone=True), nullable=True))
    op.add_column('upload_sessions', sa.Column('sha256', sa.String(length=64), nullable=True))
    op.add_column('upload_sessions', sa.Column('updated_at', sa.DateTime(timezone=True), nullable=True))
    op.create_check_constraint('ck_upload_sessions_owner', 'upload_sessions',
                               '(token_id IS NULL) <> (user_id IS NULL)')
    op.execute("UPDATE upload_sessions SET status = 'expired', error = 'closed by upgrade to resumable uploads' "
               "WHERE status IN ('uploading', 'uploaded')")
    op.create_index('ix_upload_sessions_user', 'upload_sessions', ['user_id', 'created_at'])


def downgrade() -> None:
    op.drop_index('ix_upload_sessions_user', table_name='upload_sessions')
    op.execute("DELETE FROM upload_sessions WHERE token_id IS NULL")
    op.drop_constraint('ck_upload_sessions_owner', 'upload_sessions', type_='check')
    for col in ('updated_at', 'sha256', 'writer_lease_at', 'writer_lease', 'received_bytes'):
        op.drop_column('upload_sessions', col)
    op.drop_constraint('fk_upload_sessions_user', 'upload_sessions', type_='foreignkey')
    op.drop_column('upload_sessions', 'user_id')
    op.alter_column('upload_sessions', 'token_id', existing_type=sa.String(length=40), nullable=False)
