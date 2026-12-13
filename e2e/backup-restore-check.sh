#!/usr/bin/env bash
# Requires Docker Compose and a current local Convault image. Uses only disposable projects.
set -euo pipefail
umask 077
repo=$(cd "$(dirname "$0")/.." && pwd)
export CONVAULT_IMAGE=${CONVAULT_IMAGE:-convault:local}
docker image inspect "$CONVAULT_IMAGE" >/dev/null
work=$(mktemp -d)
cd "$work"
cp "$repo/docker-compose.yml" .
mkdir secrets
tag="cv-restore-$(basename "$work" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9')"
source_project="$tag-source"
target_project="$tag-target"
cleanup() {
  for project in "$source_project" "$target_project"; do
    docker compose -p "$project" down -v >/dev/null 2>&1 || true
  done
  cd /
  rm -rf "$work"
}
trap cleanup EXIT
# The helper scripts pass an explicit -p and cannot see Compose's .env in
# their shell. Bind all commands to the disposable projects.
export COMPOSE_PROJECT_NAME="$source_project"
export COMPOSE_FILE="$work/docker-compose.yml" CONVAULT_ENV_FILE="$work/.env" CONVAULT_PORT=0
cat > .env <<ENV
COMPOSE_PROJECT_NAME=$source_project
BLOB_BACKEND=local
COMPOSE_PROFILES=
POSTGRES_PASSWORD=backup-drill-postgres-password-1234
ADMIN_PASSWORD=backup-drill-admin-password
APP_DB_USER=convault_app
APP_DB_PASSWORD=backup-drill-application-password
INDEXER_DB_USER=convault_indexer
INDEXER_DB_PASSWORD=backup-drill-indexer-password
ENV
docker compose up -d --wait --no-build
docker compose stop worker
docker compose exec -T app python - <<'PY'
from datetime import timedelta
from app import clock
from app.config import get_settings
from app.db import init_engine, tenant_session
from app.models import Conversation, UploadSession
from app.services import attachments, exports, uploads
from app.storage.blobs import build_blob_store

s = get_settings()
s.ensure_dirs()
init_engine(s.database_url)
store = build_blob_store(s)
with tenant_session(1) as db:
    conv = Conversation(id="conv_drill", title="Restore drill")
    db.add(conv)
    db.flush()
    attachments.store_chunks(db, s, store, [b"attachment"], conversation_id=conv.id,
                             original_name="drill.txt", reported_mime="text/plain", source_kind="web")
    exp, _ = exports.create_export(db, s, conv.id, via="web")
    u = UploadSession(id="ups_" + "1"*32, conversation_id=conv.id, user_id=1, original_name="partial.txt",
                      declared_size=9, received_bytes=4, expires_at=clock.now()+timedelta(days=1))
    db.add(u)
    part = uploads.part_path(s, u.id)
    part.parent.mkdir(parents=True, exist_ok=True)
    part.write_bytes(b"part")
with tenant_session(1):
    exports.build_export(s, store, exp.id)
PY
"$repo/scripts/backup.sh" "$work/old"

docker compose exec -T app python - <<'PY'
from app.config import get_settings
from app.db import init_engine, tenant_session
from app.models import ApiToken
from app.services.webhooks import _encrypt_secret

s = get_settings()
init_engine(s.database_url)
with tenant_session(1) as db:
    box = _encrypt_secret(s, "tok_drill", "synthetic credential")
    db.add(ApiToken(id="tok_drill", name="drill", token_hash="a"*64, token_prefix="test", webhook_secret_box=box))
PY
"$repo/scripts/backup.sh" "$work/new"
if docker compose ps --services --status running | grep -qx worker; then exit 1; fi

sed -e "s/$source_project/$target_project/" -e 's/convault_app/drill_app/g' -e 's/convault_indexer/drill_indexer/g' .env > .env.target
mv .env.target .env
export COMPOSE_PROJECT_NAME="$target_project"
"$repo/scripts/restore.sh" "$work/new"
docker compose exec -T app python - <<'PY'
from sqlalchemy import select
from app.config import get_settings
from app.db import init_engine, tenant_session
from app.models import ApiToken, Attachment, Export, UploadSession
from app.services.webhooks import _decrypt_secret

s = get_settings()
init_engine(s.database_url)
with tenant_session(1) as db:
    original = s.blobs_dir / db.scalar(select(Attachment.storage_key))
    assert original.read_bytes() == b"attachment"
    assert (s.data_dir / ".webhook.key").stat().st_mode & 0o777 == 0o600
    t = db.get(ApiToken, "tok_drill")
    assert _decrypt_secret(s, t.id, t.webhook_secret_box) == "synthetic credential"
    assert db.scalars(select(Export)).one().status == "expired"
    u = db.scalars(select(UploadSession)).one()
    assert u.status == "expired" and u.received_bytes == 0
PY
grants=$(docker compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At' <<'SQL'
SELECT has_table_privilege('drill_app', 'u_1.messages', 'INSERT'),
       has_table_privilege('drill_indexer', 'u_1.attachment_contents', 'SELECT'),
       has_table_privilege('drill_indexer', 'u_1.api_tokens', 'SELECT');
SQL
)
test "$grants" = 't|t|f'

# A manifest missing the archive digest must fail before stopping the live app.
cp -R new bad
mkdir -p empty/blobs
(cd empty && tar czf "$work/bad/files.tgz" blobs)
(cd bad && sha256sum db.dump > SHA256SUMS)
if "$repo/scripts/restore.sh" bad; then exit 1; fi
# Bad .webhook.key size in archive must fail preflight validation.
printf 'short' > empty/.webhook.key
(cd empty && tar czf "$work/bad/files.tgz" blobs .webhook.key)
(cd bad && sha256sum db.dump files.tgz > SHA256SUMS)
if "$repo/scripts/restore.sh" bad; then exit 1; fi

# A correctly checksummed truncated database is also rejected without replacing the target.
rm -f empty/.webhook.key
cp new/files.tgz bad/files.tgz
head -c 512 new/db.dump > bad/db.dump
(cd bad && sha256sum db.dump files.tgz > SHA256SUMS)
if "$repo/scripts/restore.sh" bad; then exit 1; fi

# Legacy archive without .webhook.key preserves the key already on the target.
docker compose exec -T app python -c 'from app.config import get_settings; assert (get_settings().data_dir / ".webhook.key").is_file()'
before=$(docker compose exec -T app sha256sum /data/.webhook.key)
"$repo/scripts/restore.sh" "$work/old"
test "$(docker compose exec -T app sha256sum /data/.webhook.key)" = "$before"
echo "PASS: isolated target restore, preflight, grants, originals, post-restore reconcile and Webhook key recovery"
