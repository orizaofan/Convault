"""Record direct extensions alongside redeemable Key time in the participation ledger."""

from alembic import op

revision = "c0014"
down_revision = "c0013"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE core.agent_extension_redemptions ALTER COLUMN key_id DROP NOT NULL")


def downgrade() -> None:
    # Fail closed if owner entries exist. Dropping those entries would lose granted time.
    op.execute("ALTER TABLE core.agent_extension_redemptions ALTER COLUMN key_id SET NOT NULL")
