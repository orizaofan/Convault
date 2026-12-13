"""collaboration invitations; expiring explicit grants; participant tokens

Revision ID: 0022
Revises: 0021
Create Date: 2026-11-11 18:00:00

Additive: invitations and invitation_acceptances (empty), api_token_conversations.expires_at (NULL for
every existing grant: nothing changes) and api_tokens.invitation_id (NULL for every existing token).
Downgrading drops them: participants issued through invitations keep their tokens and grants, but their
grants no longer expire. Revoke participants before downgrading.
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0022'
down_revision = '0021'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('api_token_conversations', sa.Column('expires_at', sa.DateTime(timezone=True)))
    op.add_column('api_tokens', sa.Column('invitation_id', sa.String(40)))
    op.create_table(
        'invitations',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('conversation_id', sa.String(40), sa.ForeignKey('conversations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_hash', sa.String(64), nullable=False, unique=True),
        sa.Column('permissions', JSONB, nullable=False),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('expires_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('access_days', sa.Integer(), nullable=False),
        sa.Column('max_uses', sa.Integer(), nullable=False, server_default='1'),
        sa.Column('use_count', sa.Integer(), nullable=False, server_default='0'),
        sa.Column('revoked_at', sa.DateTime(timezone=True)),
        sa.Column('lang', sa.String(5), nullable=False, server_default='zh'),
    )
    op.create_index('ix_invitations_conversation_id', 'invitations', ['conversation_id'])
    op.create_table(
        'invitation_acceptances',
        sa.Column('id', sa.String(40), primary_key=True),
        sa.Column('invitation_id', sa.String(40), sa.ForeignKey('invitations.id', ondelete='CASCADE'), nullable=False),
        sa.Column('token_id', sa.String(40), sa.ForeignKey('api_tokens.id', ondelete='SET NULL')),
        sa.Column('via', sa.String(10), nullable=False),
        sa.Column('issued_token', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('grant_created', sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.Column('participant_name', sa.String(200), nullable=False),
        sa.Column('key_hash', sa.String(64), unique=True),
        sa.Column('credential_box', sa.Text()),
        sa.Column('box_until', sa.DateTime(timezone=True)),
        sa.Column('created_at', sa.DateTime(timezone=True), nullable=False),
        sa.Column('removed_at', sa.DateTime(timezone=True)),
    )
    op.create_index('ix_invitation_acceptances_invitation_id', 'invitation_acceptances', ['invitation_id'])


def downgrade() -> None:
    op.execute("DELETE FROM api_token_conversations WHERE expires_at IS NOT NULL")
    op.execute("UPDATE api_tokens SET revoked_at = now() WHERE invitation_id IS NOT NULL AND revoked_at IS NULL")
    op.drop_index('ix_invitation_acceptances_invitation_id', table_name='invitation_acceptances')
    op.drop_table('invitation_acceptances')
    op.drop_index('ix_invitations_conversation_id', table_name='invitations')
    op.drop_table('invitations')
    op.drop_column('api_tokens', 'invitation_id')
    op.drop_column('api_token_conversations', 'expires_at')
