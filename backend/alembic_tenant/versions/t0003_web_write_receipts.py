"""Merge the nested-forward repair and browser retry receipts into one tenant head."""

revision = "t0003"
down_revision = ("t0002", "t0001_web_receipts")
branch_labels = None
depends_on = None


def upgrade() -> None:
    pass


def downgrade() -> None:
    pass
