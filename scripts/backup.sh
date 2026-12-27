#!/usr/bin/env bash
# Consistent backup of Convault: PostgreSQL (pg_dump custom format) + original durable blobs
# (works identically for both BLOB_BACKEND=minio and BLOB_BACKEND=local).
# Usage: scripts/backup.sh [backup-dir]       (run from the repository root)
# Env:   COMPOSE_PROJECT_NAME (shell, then env file, then convault)
set -euo pipefail
umask 077
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${CONVAULT_ENV_FILE:-$ROOT_DIR/.env}"
ENV_FILE="$(cd "$(dirname "$ENV_FILE")" && pwd)/$(basename "$ENV_FILE")"
export CONVAULT_ENV_FILE="$ENV_FILE"
PROJECT="${COMPOSE_PROJECT_NAME:-}"
if [[ -z "$PROJECT" ]]; then
  PROJECT="$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" COMPOSE_PROJECT_NAME)"
  PROJECT="${PROJECT:-convault}"
fi
DEST="${1:-./backups/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$DEST"
DEST="$(cd "$DEST" && pwd)"
compose() { docker compose --project-directory "$ROOT_DIR" --env-file "$ENV_FILE" -p "$PROJECT" "$@"; }

BACKEND="local"
if [[ -f "$ENV_FILE" ]]; then
  RAW_BACKEND="$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" BLOB_BACKEND)"
  case "$(printf '%s' "$RAW_BACKEND" | tr '[:upper:]' '[:lower:]')" in
    minio|s3) BACKEND="minio" ;;
  esac
fi

# Only publish a complete backup. Never replace a previous one on retry.
STAGE="$DEST/.backup-lock"
mkdir "$STAGE"
resume=()
finish() {
  local result=$?
  rm -rf "$STAGE"
  if (( ${#resume[@]} )); then compose start "${resume[@]}" >&2 || result=1; fi
  exit "$result"
}
trap finish EXIT
for f in db.dump files.tgz SHA256SUMS; do
  if [[ -e "$DEST/$f" || -L "$DEST/$f" ]]; then
    echo "Backup already exists in $DEST" >&2
    exit 1
  fi
done

echo "1/3 pausing running writers"
running=$(compose ps --services --status running)
for service in migrate app worker indexer provisioner; do
  if grep -qx "$service" <<< "$running"; then
    [[ "$service" != migrate ]] || { echo 'Wait for the active migration to finish.' >&2; exit 1; }
    resume+=("$service")
  fi
done
if (( ${#resume[@]} )); then compose stop "${resume[@]}"; fi

echo "2/3 database dump"
compose exec -T db sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$STAGE/db.dump"

echo "3/3 durable blobs + webhook key (${BACKEND}; exports/derived are rebuildable)"
if [[ "$BACKEND" == "minio" ]]; then
  PROFILES="${COMPOSE_PROFILES-$(python3 "$ROOT_DIR/scripts/setup_env.py" read "$ENV_FILE" COMPOSE_PROFILES)}"
  if [[ ",$PROFILES," == *,minio,* ]]; then
    compose up -d minio
  fi
fi
compose run --rm --no-deps -T app python -m app.cli blobs-export > "$STAGE/files.tgz"
[[ -s "$STAGE/db.dump" && -s "$STAGE/files.tgz" ]] || { echo 'Empty backup output' >&2; exit 1; }
( cd "$STAGE" && sha256sum db.dump files.tgz > SHA256SUMS )
mv "$STAGE/db.dump" "$STAGE/files.tgz" "$DEST/"
mv "$STAGE/SHA256SUMS" "$DEST/"
echo "backup written to $DEST"
# Settings › System status shows this time and reminds administrators when it gets old.
bytes=$(( $(wc -c < "$DEST/db.dump") + $(wc -c < "$DEST/files.tgz") ))
compose run --rm --no-deps -T app python -m app.cli backup-record --bytes "$bytes" >/dev/null \
  || echo "The backup is complete, but Convault could not record its time." >&2
cat "$DEST/SHA256SUMS"
