#!/usr/bin/env bash
# Restore a backup produced by scripts/backup.sh into a (new or existing) deployment.
# Supports restoring into either BLOB_BACKEND=minio or BLOB_BACKEND=local (including migrating between them).
# DESTRUCTIVE for the target project: replaces its database and original files.
# Usage: scripts/restore.sh <backup-dir>      (run from the repository root, .env present)
# Env:   COMPOSE_PROJECT_NAME (shell, then env file, then convault)
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${CONVAULT_ENV_FILE:-$ROOT_DIR/.env}"
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
export CONVAULT_ENV_FILE="$ENV_FILE"
SRC="$(cd "${1:?backup dir}" && pwd)"
PROJECT="${COMPOSE_PROJECT_NAME:-}"
if [[ -z "$PROJECT" ]]; then
  PROJECT="$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" COMPOSE_PROJECT_NAME)"
  PROJECT="${PROJECT:-convault}"
fi
compose() { docker compose --project-directory "$ROOT_DIR" --env-file "$ENV_FILE" -p "$PROJECT" "$@"; }
(
  cd "$SRC"
  # sha256sum -c checks only the listed files. Both payloads are mandatory.
  awk '
    length($1) == 64 && /^[[:xdigit:]]+  db\.dump$/ { db++; next }
    length($1) == 64 && /^[[:xdigit:]]+  files\.tgz$/ { files++; next }
    { invalid = 1 }
    END { exit (invalid || db != 1 || files != 1) }
  ' SHA256SUMS || { echo "Expected one checksum each for db.dump and files.tgz" >&2; exit 1; }
  sha256sum -c SHA256SUMS
)

BACKEND="local"
if [[ -f "$ENV_FILE" ]]; then
  RAW_BACKEND="$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" BLOB_BACKEND)"
  case "$(printf '%s' "$RAW_BACKEND" | tr '[:upper:]' '[:lower:]')" in
    minio|s3) BACKEND="minio" ;;
  esac
fi

# Fail before stopping services or replacing the database. The CLI validates a
# private archive snapshot. External storage must be an unused bucket/prefix.
compose run --rm --no-deps -T app python -m app.cli blobs-import --check-only < "$SRC/files.tgz"
# Verify that all dump blocks are readable before writing either store. A
# checksum can match a dump that was already truncated at the source.
compose run --rm --no-deps -T --entrypoint pg_restore db \
  --exit-on-error --no-owner --no-acl --file=/dev/null < "$SRC/db.dump"
if [[ "$BACKEND" == "minio" ]]; then
  PROFILES="${COMPOSE_PROFILES-$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" COMPOSE_PROFILES)}"
  if [[ ",$PROFILES," == *,minio,* ]]; then
    compose up -d minio
  fi
  compose run --rm --no-deps -T app python -m app.cli blobs-check-target </dev/null
fi

# Import also replaces the shared notification key. All writers must stop first.
compose stop app worker indexer provisioner
compose up -d db
# The image's initialization server accepts Unix sockets before shutting down.
# Only the final PostgreSQL instance listens on TCP; wait for that instance.
DB_READY=0
for attempt in {1..60}; do
  if compose exec -T db sh -c 'pg_isready -h 127.0.0.1 -t 2 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' >/dev/null 2>&1; then
    DB_READY=1
    break
  fi
  sleep 1
done
if [[ "$DB_READY" != "1" ]]; then
  echo "PostgreSQL did not become ready on TCP; database restore aborted" >&2
  exit 1
fi

if [[ "$BACKEND" == "local" ]]; then
  compose run --rm --no-deps -T app python -m app.cli blobs-import --wipe < "$SRC/files.tgz"
else
  # The CLI checks the destination again immediately before importing.
  compose run --rm --no-deps -T app python -m app.cli blobs-import < "$SRC/files.tgz"
fi

echo "restoring database"
compose exec -T db sh -c 'dropdb -U "$POSTGRES_USER" --if-exists "$POSTGRES_DB" && createdb -U "$POSTGRES_USER" "$POSTGRES_DB"'
compose exec -T db sh -c 'pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-acl --exit-on-error' < "$SRC/db.dump"

# Backups contain the source deployment's role names and ACLs. Restore data
# without those ACLs, then migrate and grant the target's configured roles before
# any app/indexer process starts. This also supports renamed roles on a new host.
echo "applying target database roles and migrations"
compose run --rm --no-deps -T migrate </dev/null

echo "restoring original files (${BACKEND})"
compose create >/dev/null 2>&1   # creates the files volume with compose labels
docker run --rm -v "${PROJECT}_files:/data" alpine:3.21 \
  sh -c 'rm -rf /data/exports /data/derived /data/blob-cache /data/uploads /data/staging-local /data/tmp && mkdir -p /data && if [ -f /data/.webhook.key ]; then chmod 600 /data/.webhook.key; fi && chown -R 10001:10001 /data'
compose run --rm --no-deps -T app python -m app.cli restore-reconcile </dev/null

compose up -d
echo "restore complete"
