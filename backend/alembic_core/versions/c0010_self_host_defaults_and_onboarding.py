"""Add runtime self-host system settings and new-user onboarding/bot-risk acknowledgment timestamps.

Revision ID: c0010
Revises: c0009_integrate
Create Date: 2026-12-05
"""

from __future__ import annotations

from alembic import op

revision = "c0010"
down_revision = "c0009_integrate"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("""
        ALTER TABLE core.users
            ADD COLUMN onboarding_completed_at TIMESTAMPTZ,
            ADD COLUMN bot_risk_ack_at TIMESTAMPTZ;

        -- Smooth upgrade: existing users are not interrupted; onboarding & mandatory bot-risk
        -- gate apply by default to newly invited / registered users created after this upgrade.
        UPDATE core.users
        SET onboarding_completed_at = NOW(),
            bot_risk_ack_at = NOW()
        WHERE onboarding_completed_at IS NULL;

        CREATE TABLE core.system_settings (
            key VARCHAR(64) NOT NULL PRIMARY KEY,
            value JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL
        );
    """)


def downgrade() -> None:
    op.execute("""
        DROP TABLE IF EXISTS core.system_settings;
        ALTER TABLE core.users
            DROP COLUMN IF EXISTS bot_risk_ack_at,
            DROP COLUMN IF EXISTS onboarding_completed_at;
    """)
