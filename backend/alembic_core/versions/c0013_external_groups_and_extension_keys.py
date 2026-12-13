"""Add external collaboration group space kind, project-agent sharing lease expiry,
and owner-managed bot extension keys (`core.agent_extension_keys`, `core.agent_extension_redemptions`).

Revision ID: c0013
Revises: c0012
Create Date: 2026-12-11
"""

from __future__ import annotations

from alembic import op

revision = "c0013"
down_revision = "c0012"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute(
        "ALTER TABLE core.spaces ADD COLUMN IF NOT EXISTS kind VARCHAR(24) NOT NULL DEFAULT 'project'"
    )
    op.execute(
        "ALTER TABLE core.project_agents ADD COLUMN IF NOT EXISTS base_expires_at TIMESTAMPTZ"
    )
    op.execute(
        "ALTER TABLE core.project_agents ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ"
    )
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS core.agent_extension_keys (
            id VARCHAR(40) PRIMARY KEY,
            owner_user_id INTEGER NOT NULL REFERENCES core.users(id) ON DELETE CASCADE,
            agent_id VARCHAR(40) NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
            space_id INTEGER REFERENCES core.spaces(id) ON DELETE CASCADE,
            key_hash VARCHAR(64) NOT NULL UNIQUE,
            key_prefix VARCHAR(16) NOT NULL,
            duration_unit VARCHAR(12) NOT NULL DEFAULT 'week',
            duration_value INTEGER NOT NULL DEFAULT 1,
            duration_seconds BIGINT NOT NULL,
            max_uses INTEGER NOT NULL DEFAULT 1,
            use_count INTEGER NOT NULL DEFAULT 0,
            note VARCHAR(200),
            key_expires_at TIMESTAMPTZ,
            created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            revoked_at TIMESTAMPTZ,
            reclaimed_at TIMESTAMPTZ
        )
        """
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_agent_ext_keys_agent ON core.agent_extension_keys (agent_id, created_at)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_agent_ext_keys_owner ON core.agent_extension_keys (owner_user_id, created_at)"
    )
    op.execute(
        """
        CREATE TABLE IF NOT EXISTS core.agent_extension_redemptions (
            id VARCHAR(40) PRIMARY KEY,
            key_id VARCHAR(40) NOT NULL REFERENCES core.agent_extension_keys(id) ON DELETE CASCADE,
            project_agent_id INTEGER NOT NULL REFERENCES core.project_agents(id) ON DELETE CASCADE,
            space_id INTEGER NOT NULL REFERENCES core.spaces(id) ON DELETE CASCADE,
            agent_id VARCHAR(40) NOT NULL REFERENCES core.agents(id) ON DELETE CASCADE,
            redeemed_by_user_id INTEGER REFERENCES core.users(id) ON DELETE SET NULL,
            added_seconds BIGINT NOT NULL,
            previous_expires_at TIMESTAMPTZ,
            new_expires_at TIMESTAMPTZ NOT NULL,
            redeemed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
            revoked_at TIMESTAMPTZ
        )
        """
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_agent_ext_redemptions_pa ON core.agent_extension_redemptions (project_agent_id, redeemed_at)"
    )
    op.execute(
        "CREATE INDEX IF NOT EXISTS ix_agent_ext_redemptions_key ON core.agent_extension_redemptions (key_id, redeemed_at)"
    )


def downgrade() -> None:
    op.execute("DROP TABLE IF EXISTS core.agent_extension_redemptions")
    op.execute("DROP TABLE IF EXISTS core.agent_extension_keys")
    op.execute("ALTER TABLE core.project_agents DROP COLUMN IF EXISTS expires_at")
    op.execute("ALTER TABLE core.project_agents DROP COLUMN IF EXISTS base_expires_at")
    op.execute("ALTER TABLE core.spaces DROP COLUMN IF EXISTS kind")
