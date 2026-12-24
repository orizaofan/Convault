"""Optional APNs registrations tied to a single personal web login."""
from alembic import op

revision = "c0019"
down_revision = "c0018"


def upgrade():
    op.execute("""
        CREATE TABLE core.ios_push_devices (
            id VARCHAR(40) PRIMARY KEY,
            session_id VARCHAR(64) NOT NULL UNIQUE REFERENCES core.web_sessions(id) ON DELETE CASCADE,
            token_hash VARCHAR(64) NOT NULL UNIQUE,
            token_box TEXT NOT NULL,
            binding VARCHAR(36) NOT NULL,
            topic VARCHAR(255) NOT NULL,
            environment VARCHAR(16) NOT NULL
        )
    """)


def downgrade():
    op.execute("DROP TABLE core.ios_push_devices")
