"""Keep at most one short-lived challenge per existing login bucket."""
import sqlalchemy as sa
from alembic import op

revision = "c0017"
down_revision = "c0016"


def upgrade():
    op.add_column("login_throttle", sa.Column("captcha_digest", sa.String(64)), schema="core")
    op.add_column("login_throttle", sa.Column("captcha_until", sa.DateTime(timezone=True)), schema="core")


def downgrade():
    op.drop_column("login_throttle", "captcha_until", schema="core")
    op.drop_column("login_throttle", "captcha_digest", schema="core")
