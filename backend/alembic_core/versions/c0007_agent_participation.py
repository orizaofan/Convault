"""Owner-led agent participation, independent of organization membership."""
from alembic import op

revision = "c0007"
down_revision = "c0006"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("""
      ALTER TABLE core.agent_credentials ADD COLUMN connection_version BIGINT NOT NULL DEFAULT 1;
      ALTER TABLE core.agents ADD COLUMN accepting_work BOOLEAN NOT NULL DEFAULT true;
      ALTER TABLE core.agent_credentials ADD COLUMN retired_token_ids JSONB NOT NULL DEFAULT '[]';
      ALTER TABLE core.project_agents ADD COLUMN agent_id VARCHAR(40) REFERENCES core.agents(id);
      UPDATE core.project_agents p SET agent_id=o.agent_id FROM core.organization_agents o
        WHERE o.id=p.organization_agent_id;
      ALTER TABLE core.project_agents ALTER COLUMN agent_id SET NOT NULL;
      ALTER TABLE core.project_agents ALTER COLUMN organization_agent_id DROP NOT NULL;
      ALTER TABLE core.project_agents ADD COLUMN accepting_work BOOLEAN NOT NULL DEFAULT true;
      -- Earlier cross-organization re-joins could leave multiple retired rows.
      -- Keep the active row and carry over retired IDs for concurrency accounting.
      WITH ranked AS (
        SELECT id, first_value(id) OVER (PARTITION BY space_id, agent_id
          ORDER BY (revoked_at IS NULL) DESC, id DESC) AS keeper FROM core.project_agents
      ), removed AS (
        DELETE FROM core.project_agents p USING ranked r
        WHERE p.id=r.id AND r.id<>r.keeper AND p.revoked_at IS NOT NULL
        RETURNING r.keeper, p.retired_token_ids || jsonb_build_array(p.project_token_id) AS ids
      ), merged AS (
        SELECT keeper, jsonb_agg(x) AS ids FROM removed, jsonb_array_elements(ids) x GROUP BY keeper
      )
      UPDATE core.project_agents p SET retired_token_ids=p.retired_token_ids || m.ids
        FROM merged m WHERE p.id=m.keeper;
      ALTER TABLE core.project_agents ADD CONSTRAINT project_agents_space_agent_key UNIQUE(space_id,agent_id);
    """)


def downgrade():
    raise RuntimeError("Direct participation cannot be represented by the old organization-only model")
