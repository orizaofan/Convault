"""Redact old nested forward transcripts and revoke affected export snapshots."""

from alembic import op
from sqlalchemy import event, inspect, text
from sqlalchemy.orm import Session, load_only

from app.db import tenant_context, validate_tenant_schema
from app.jobs import enqueue
from app.models import Message
from app.services.conversations import advance_text_revision
from app.services.forwards import lock_forward_graph, refresh_dependents

revision = "t0002"
down_revision = "t0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    schema = validate_tenant_schema(op.get_context().version_table_schema or "")
    # Only a system redaction can change a forward card's text. Ordinary edited messages
    # intentionally keep their historical wording in the snapshot and must be left alone.
    stale = text("""
        SELECT parent.id, parent.text FROM messages parent
        WHERE parent.id IN (
            SELECT entry->>'source_message_id' FROM messages child
            JOIN conversations dest ON dest.id = child.conversation_id
            CROSS JOIN LATERAL jsonb_array_elements(child.forward->'entries') AS entry
            JOIN messages source ON source.id = entry->>'source_message_id'
            WHERE dest.deleted_at IS NULL AND child.forward IS NOT NULL
              AND source.forward ? 'entries' AND entry->>'text' IS DISTINCT FROM source.text
        )
        ORDER BY parent.id LIMIT 100
    """)
    with tenant_context(int(schema[2:]), schema), Session(bind=op.get_bind(), info={"suppress_events": True}) as db, db.begin():
        # This historical repair runs before later migrations add ORM columns
        # (e.g. message authors). Load only columns that exist at this revision.
        columns = {c["name"] for c in inspect(op.get_bind()).get_columns("messages", schema=schema)}
        fields = [getattr(Message, c.key) for c in inspect(Message).columns if c.name in columns]

        @event.listens_for(db, "do_orm_execute")
        def load_historical_message(state):
            if state.is_select and any(d.get("expr") is Message for d in state.statement.column_descriptions):
                state.statement = state.statement.options(load_only(*fields))

        lock_forward_graph(db, deleting=True)
        repaired = False
        while rows := db.execute(stale).all():
            # t0002 predates correction checks (t0023) and other live edit hooks.
            refresh_dependents(db, gone=set(), changed={row.id: row.text for row in rows},
                               record_change=advance_text_revision)
            repaired = True
        if repaired:
            enqueue(db, "purge_deleted", {}, max_attempts=5)
        # The old direct-deletion hook advanced the revision without publishing an edit timestamp.
        # Let already-synced clients retrieve those corrected cards; their exports were handled then.
        db.execute(text("""
            UPDATE messages SET edited_at = clock_timestamp()
            WHERE forward ? 'entries' AND text_revision > 0 AND edited_at IS NULL
        """))


def downgrade() -> None:
    # Deleted content and revoked downloads must not be restored.
    pass
