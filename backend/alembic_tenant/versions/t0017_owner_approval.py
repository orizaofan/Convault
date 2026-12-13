"""Keep owner execution approval separate from transient task waiting reasons."""
from alembic import op

revision = "t0017_owner_approval"
down_revision = "t0016_requirement_briefs"


def upgrade():
    op.execute("ALTER TABLE work_items ADD COLUMN owner_approval JSONB")
    op.execute("""UPDATE work_items SET owner_approval = waiting
                  WHERE waiting->>'code' = 'awaiting_agent_owner'""")


def downgrade():
    op.execute("""UPDATE work_items SET waiting = owner_approval
                  WHERE owner_approval IS NOT NULL""")
    op.drop_column("work_items", "owner_approval")
