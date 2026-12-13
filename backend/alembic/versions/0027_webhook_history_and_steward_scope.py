"""webhook delivery history and steward all_but_private scope

Revision ID: 0027
Revises: 0026
Create Date: 2026-11-23 00:22:00

Additive:
  - api_tokens.webhook_history (JSONB list of last 10 wake-up delivery records)
  - steward_assignments.all_but_private (Boolean default false: automatically cover
    all non-private conversations, including newly created ones, intersected with
    the executor token's own scope).
"""
import sqlalchemy as sa
from alembic import op
from sqlalchemy.dialects.postgresql import JSONB

revision = '0027'
down_revision = '0026'
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column('api_tokens', sa.Column('webhook_history', JSONB, nullable=True))
    op.add_column(
        'steward_assignments',
        sa.Column('all_but_private', sa.Boolean(), nullable=False, server_default=sa.text('false')),
    )


def downgrade() -> None:
    op.drop_column('steward_assignments', 'all_but_private')
    op.drop_column('api_tokens', 'webhook_history')
