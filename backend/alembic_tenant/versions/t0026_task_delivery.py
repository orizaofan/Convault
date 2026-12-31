"""Keep output requirements and upload ownership separate from executor capabilities."""
import sqlalchemy as sa
from alembic import op

revision = "t0026_task_delivery"
down_revision = "t0025_wake_snapshot"


def upgrade():
    op.add_column("work_items", sa.Column("attachment_required", sa.Boolean(), nullable=False, server_default=sa.false()))
    op.add_column("upload_sessions", sa.Column("work_run_id", sa.String(40)))
    # Old claims implicitly acknowledged all visible decisions. They cannot be distinguished
    # from explicit acknowledgements. Ask active attempts to reconfirm since the last delivery.
    op.execute("""
        UPDATE work_runs AS r SET inputs_through_seq = LEAST(r.inputs_through_seq, COALESCE(
            (SELECT MAX(prev.inputs_through_seq) FROM work_runs AS prev
             WHERE prev.work_item_id = r.work_item_id AND prev.status = 'completed'),
            (SELECT MIN(m.seq) FROM messages AS m
             WHERE m.work_item_id = r.work_item_id AND m.work->>'kind' = 'instruction'), 0))
        WHERE r.status = 'active'
    """)


def downgrade():
    op.drop_column("upload_sessions", "work_run_id")
    op.drop_column("work_items", "attachment_required")
