"""Pin legacy credential routing to the account selected by c0001."""

from alembic import op

revision = "c0003"
down_revision = "c0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE core.users ADD COLUMN legacy_tenant_owner boolean NOT NULL DEFAULT false")
    op.execute("UPDATE core.users SET legacy_tenant_owner = true WHERE id = (SELECT min(id) FROM core.users)")
    op.execute("UPDATE core.im_connections SET target_user_id = "
               "(SELECT id FROM core.users WHERE legacy_tenant_owner) WHERE target_user_id IS NULL")
    op.execute("CREATE UNIQUE INDEX uq_legacy_tenant_owner ON core.users (legacy_tenant_owner) WHERE legacy_tenant_owner")


def downgrade() -> None:
    op.execute("ALTER TABLE core.users DROP COLUMN legacy_tenant_owner")
