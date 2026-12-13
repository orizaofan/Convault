"""Retain browser retry keys for task creation."""

from alembic import op


revision = "t0001_web_receipts"
down_revision = "t0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        CREATE TABLE web_write_receipts (
            key varchar(100) PRIMARY KEY,
            request_sha256 varchar(64) NOT NULL,
            result_id varchar(40),
            created_at timestamptz NOT NULL
        )
    """)


def downgrade() -> None:
    op.execute("DROP TABLE web_write_receipts")
