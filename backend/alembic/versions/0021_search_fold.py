"""search folding: cv_fold() and folded copies of every searchable text

Revision ID: 0021
Revises: 0020
Create Date: 2026-11-11 15:00:00

cv_fold(text) maps full-width forms to half-width and Traditional to Simplified Chinese, one character to
one character (app/services/fold_table.py, frozen here). Each searchable text gets a generated column
holding its folded copy, with a trigram index; search matches the folded query against it and takes
excerpts from the original at the same positions. Originals are not changed.

Safe to downgrade: it drops the folded columns, their indexes and the function; nothing else.
"""
from alembic import op

from app.services.fold_table import FROM, TO

revision = '0021'
down_revision = '0020'
branch_labels = None
depends_on = None

COLUMNS = [  # table, folded column, source column
    ("conversations", "title_fold", "title"),
    ("conversations", "description_fold", "description"),
    ("messages", "text_fold", "text"),
    ("attachments", "name_fold", "original_name"),
    ("attachment_text_chunks", "text_fold", "text"),
]


def _lit(s: str) -> str:
    return "'" + s.replace("'", "''") + "'"


def upgrade() -> None:
    op.execute(f"CREATE FUNCTION cv_fold(t text) RETURNS text LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE "
               f"AS $fold$ SELECT translate(t, {_lit(FROM)}, {_lit(TO)}) $fold$")
    for table, col, src in COLUMNS:
        op.execute(f"ALTER TABLE {table} ADD COLUMN {col} text GENERATED ALWAYS AS (cv_fold({src})) STORED")
        op.execute(f"CREATE INDEX ix_{table}_{col}_trgm ON {table} USING gin ({col} gin_trgm_ops)")


def downgrade() -> None:
    for table, col, _ in COLUMNS:
        op.execute(f"DROP INDEX IF EXISTS ix_{table}_{col}_trgm")
        op.execute(f"ALTER TABLE {table} DROP COLUMN {col}")
    op.execute("DROP FUNCTION cv_fold(text)")
