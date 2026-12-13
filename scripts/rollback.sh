#!/usr/bin/env bash
# Roll back Convault to an earlier image, refusing one that cannot run safely on the current database.
# Usage: scripts/rollback.sh <image>          (run from the repository root)
# Env:   COMPOSE_PROJECT_NAME (from shell or Compose env file), COMPOSE_ENV_FILE / CONVAULT_ENV_FILE (default: .env),
#        LOCAL_TAG (the tag compose runs, default: convault:local), READY_URL (default: from CONVAULT_PORT)
#
# Supports both multi-user databases (core.alembic_version + per-tenant u_<id>/s_<id>.alembic_version)
# and legacy single-user databases (public.alembic_version).
set -euo pipefail
TARGET="${1:?usage: scripts/rollback.sh <image>}"
ENV_FILE="${CONVAULT_ENV_FILE:-${COMPOSE_ENV_FILE:-.env}}"
LOCAL_TAG="${LOCAL_TAG:-convault:local}"
compose() { CONVAULT_ENV_FILE="$ENV_FILE" docker compose --env-file "$ENV_FILE" "$@"; }
psql_q() { compose exec -T db sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -v ON_ERROR_STOP=1' <<<"$1"; }

docker image inspect "$TARGET" >/dev/null 2>&1 || { echo "image $TARGET not found" >&2; exit 1; }

HAS_CORE=$(psql_q "SELECT to_regclass('core.alembic_version') IS NOT NULL")

if [ "$HAS_CORE" = "t" ]; then
  CORE_REV=$(psql_q "SELECT version_num FROM core.alembic_version")
  TENANT_SCHEMAS=$(psql_q "SELECT tenant_schema FROM core.users WHERE status IN ('active', 'provisioning') ORDER BY id")
  HAS_SPACES=$(psql_q "SELECT to_regclass('core.spaces') IS NOT NULL")
  if [ "$HAS_SPACES" = "t" ]; then
    SPACE_SCHEMAS=$(psql_q "SELECT tenant_schema FROM core.spaces WHERE status IN ('active', 'provisioning', 'deleting') ORDER BY id")
    TENANT_SCHEMAS=$(printf '%s\n%s' "$TENANT_SCHEMAS" "$SPACE_SCHEMAS")
  fi
  TENANT_PAIRS=""
  for sc in $TENANT_SCHEMAS; do
    [ -n "$sc" ] || continue
    HAS_VER=$(psql_q "SELECT to_regclass('${sc}.alembic_version') IS NOT NULL")
    [ "$HAS_VER" = "t" ] || continue
    rev=$(psql_q "SELECT version_num FROM ${sc}.alembic_version")
    TENANT_PAIRS="${TENANT_PAIRS}${sc}=${rev}"$'\n'
  done

  CHECK_OUT=$(docker run --rm -i --network none -e TENANT_PAIRS="$TENANT_PAIRS" --entrypoint python "$TARGET" - "$CORE_REV" <<'PY'
import glob, os, re, sys

def known(pattern):
    out = set()
    for f in glob.glob(pattern):
        m = re.search(r"^revision\s*=\s*['\"]([^'\"]+)['\"]", open(f, encoding="utf-8").read(), re.M)
        if m:
            out.add(m.group(1))
    return out

core_rev = sys.argv[1].strip()
known_core = known("/app/backend/alembic_core/versions/*.py")
known_tenant = known("/app/backend/alembic_tenant/versions/*.py")
if not core_rev or core_rev not in known_core:
    print(f"REFUSED: target image does not ship core revision {core_rev!r} (ships: {sorted(known_core)})", file=sys.stderr)
    sys.exit(2)
for line in os.environ.get("TENANT_PAIRS", "").splitlines():
    if not line.strip():
        continue
    sc, _, rev = line.partition("=")
    if not rev or rev not in known_tenant:
        print(f"REFUSED: target image does not ship tenant revision {rev!r} for {sc} (ships: {sorted(known_tenant)})", file=sys.stderr)
        sys.exit(2)
print(f"accepted: core={core_rev}, tenants checked OK")
PY
  ) || { echo "$CHECK_OUT" >&2; exit 2; }
  echo "$CHECK_OUT"
else
  REV=$(psql_q "SELECT version_num FROM alembic_version")
  KNOWN=$(docker run --rm -i --network none --entrypoint python "$TARGET" - <<'PY'
import glob, re
revs = []
for f in glob.glob("/app/backend/alembic/versions/*.py"):
    m = re.search(r"^revision\s*=\s*['\"]([^'\"]+)['\"]", open(f, encoding="utf-8").read(), re.M)
    if m:
        revs.append(m.group(1))
print("\n".join(sorted(revs)))
PY
  )
  if [ -z "$REV" ] || ! grep -Fxc -- "$REV" <<<"$KNOWN" >/dev/null; then
    echo "REFUSED: $TARGET does not know legacy database revision ${REV:-<empty>}. Nothing was changed." >&2
    exit 2
  fi
  echo "accepted: $TARGET ships legacy revision $REV"
fi

docker tag "$TARGET" "$LOCAL_TAG"
compose up -d --no-build
PORT_RAW=$(sed -n 's/^CONVAULT_PORT=//p' "$ENV_FILE" | sed -n '1{s/#.*//;p;}' | tr -d '[:space:]"'\''')
URL="${READY_URL:-http://127.0.0.1:${CONVAULT_PORT:-${PORT_RAW:-8080}}/readyz}"
for _ in $(seq 1 60); do curl -sf "$URL" >/dev/null && { echo "ready: $URL"; exit 0; }; sleep 2; done
echo "not ready after 120 s: $URL (check: docker compose --env-file $ENV_FILE logs app migrate)" >&2
exit 1
