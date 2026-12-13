"""Organizations, reusable agent identities and explicit project grants."""
from alembic import op

revision = "c0005"
down_revision = "c0004"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
      CREATE TABLE core.organizations (
        id SERIAL PRIMARY KEY, name VARCHAR(120) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE core.organization_members (
        organization_id INTEGER REFERENCES core.organizations(id) ON DELETE CASCADE,
        user_id INTEGER REFERENCES core.users(id) ON DELETE CASCADE,
        role VARCHAR(20) NOT NULL CHECK (role IN ('owner','admin','member')),
        joined_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (organization_id,user_id));
      CREATE UNIQUE INDEX organization_one_owner ON core.organization_members(organization_id) WHERE role='owner';
      CREATE TABLE core.agents (
        id VARCHAR(40) PRIMARY KEY, owner_user_id INTEGER NOT NULL REFERENCES core.users(id),
        name VARCHAR(200) NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
      CREATE TABLE core.agent_credentials (
        agent_id VARCHAR(40) PRIMARY KEY REFERENCES core.agents(id) ON DELETE CASCADE,
        owner_user_id INTEGER NOT NULL REFERENCES core.users(id), token_id VARCHAR(40) NOT NULL,
        UNIQUE(owner_user_id,token_id));
      CREATE TABLE core.organization_agents (
        id SERIAL PRIMARY KEY, organization_id INTEGER NOT NULL REFERENCES core.organizations(id),
        agent_id VARCHAR(40) NOT NULL REFERENCES core.agents(id), permissions JSONB NOT NULL,
        revoked_at TIMESTAMPTZ, UNIQUE(organization_id,agent_id));
      ALTER TABLE core.spaces ADD COLUMN organization_id INTEGER REFERENCES core.organizations(id);
      CREATE INDEX ix_spaces_organization ON core.spaces(organization_id);
      CREATE TABLE core.project_agents (
        id SERIAL PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES core.spaces(id) ON DELETE CASCADE,
        organization_agent_id INTEGER NOT NULL REFERENCES core.organization_agents(id),
        project_token_id VARCHAR(40) NOT NULL, retired_token_ids JSONB NOT NULL DEFAULT '[]', revoked_at TIMESTAMPTZ,
        UNIQUE(space_id,organization_agent_id), UNIQUE(space_id,project_token_id));
      CREATE TABLE core.organization_events (
        id SERIAL PRIMARY KEY, organization_id INTEGER NOT NULL REFERENCES core.organizations(id),
        actor_user_id INTEGER REFERENCES core.users(id) ON DELETE SET NULL,
        action VARCHAR(60) NOT NULL, details JSONB NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now());
    """)


def downgrade():
    # Removing authorization records while delegated tokens exist would revive access.
    raise RuntimeError("Organization grants require a forward fix or an explicitly reviewed restore")
