"""Keep live pre-role bearer tokens within their original scope on direct upgrades."""
from alembic import op

revision = "t0008_scoped_tokens"
down_revision = "t0007_collaboration"
branch_labels = None
depends_on = None


def upgrade():
    op.execute("ALTER TABLE api_tokens ADD COLUMN legacy_space_scope BOOLEAN NOT NULL DEFAULT false")
    # Only an uninterrupted upgrade across t0006 has this transaction-local snapshot.
    # A database already at t0006/7 must never undo an earlier revocation.
    op.execute("""
        DO $$ BEGIN
          IF current_schema() ~ '^s_[0-9]+$'
             AND to_regclass('pg_temp.pre_role_tokens') IS NOT NULL THEN
            -- A pre-t0008 binary must fail authentication instead of treating
            -- a preserved bearer as space-wide. Re-encode the same SHA-256.
            UPDATE api_tokens t SET legacy_space_scope=true, revoked_at=NULL,
              token_hash='s8:' || encode(decode(t.token_hash, 'hex'), 'base64')
              FROM pg_temp.pre_role_tokens s
             WHERE t.id=s.id AND t.revoked_at=transaction_timestamp();
            UPDATE download_grants SET revoked_at=now()
             WHERE issued_to_token_id IN (SELECT id FROM pg_temp.pre_role_tokens)
               AND revoked_at IS NULL;
          END IF;
        END $$;
    """)


def downgrade():
    op.execute("""
        DO $$ BEGIN
          IF EXISTS (SELECT 1 FROM api_tokens WHERE legacy_space_scope AND revoked_at IS NULL) THEN
            RAISE EXCEPTION 'Downgrade would broaden legacy project credentials';
          END IF;
        END $$;
    """)
    op.execute("ALTER TABLE api_tokens DROP COLUMN legacy_space_scope")
