# Deploy and maintain Convault

[Documentation](README.md) · [中文上手指南](getting-started.md) · [First release](first-release.md)

## Components

| service | command | role |
|---|---|---|
| `db` | postgres:17 | `core` control-plane schema, isolated `u_<id>` user schemas & `s_<id>` shared-space schemas (volume `pgdata`) |
| `minio-init` | one-shot Python + pinned MinIO client | provisions a dedicated indexer identity with GetObject/ListBucket access limited to the configured bucket/prefix; only enabled for bundled MinIO |
| `minio` | pinned upstream MinIO source build (`profile: minio`) | **preferred** S3-compatible durable object store for original attachments (volume `minio-data`, web console on `127.0.0.1:9001`, reachable internally by `app`, `worker`, and air-gapped `indexer`) |
| `ui-assets` | one-shot frontend archive | preserves existing hashed assets for clients during updates |
| `migrate` | `python -m app.migrations && python -m app.dbroles` | upgrades `core` + all tenant schemas and refreshes least-privilege DB roles (`APP_DB_USER`, `INDEXER_DB_USER`) |
| `provisioner` | `python -m app.provisioner` | isolated internal-network DDL worker that provisions newly invited users & shared spaces |
| `app` | uvicorn `app.main:app_factory` | web UI, REST API, `/mcp`, `/dl/` downloads, optional Google OAuth callbacks (zero DDL privileges) |
| `worker` | `python -m app.worker --role main` | export builds, staging uploads, expiry cleanup, maintenance |
| `indexer` | `python -m app.worker --role indexer` | content index only (text extraction / OCR): 2 CPUs, 3 GB, read-only files, internal network ([content-index.md](content-index.md)) |

By default at deployment time, durable original attachments are stored in **MinIO** (`BLOB_BACKEND=minio`, either the bundled Compose `minio` container enabled via `COMPOSE_PROFILES=minio` or an external MinIO / S3-compatible service); you can also select local filesystem mode (`BLOB_BACKEND=local` at `/data/blobs`). Other
paths include the Webhook encryption key (`/data/.webhook.key`, keep with the database) and temporary or derived data in
`exports/` (export ZIPs with a TTL), `derived/` (thumbnails & PDF page renders), `blob-cache/` (bounded reusable MinIO cache; active readers pin their bytes until completion, and unlocked leases left by crashed readers are reaped during maintenance), `tmp/` (in-flight
uploads), and `staging-local/` (local staging copies).

<a id="first-start"></a>
## First start

Use Bash, Python 3.9+ and Docker with Compose v2. Run commands from the source root. Check `docker compose ls -a` first. The default project name is `convault`. Use a separate source directory, project name, application image tag, application port and storage for a second instance. Bundled MinIO also needs a distinct console port. Keep those choices in that instance's `.env` for subsequent commands and check for shell overrides.

Choose **one** starting point for a fresh directory. The installer writes `.env`, builds services and waits for the local readiness endpoint. It prints generated passwords in the terminal. Use a private terminal and keep `.env` out of version control.

| Goal | Command |
| --- | --- |
| First trial with attachments in a local Docker volume | `./scripts/deploy.sh -y --storage local` |
| Bundled MinIO (installer default, builds two additional binaries) | `./scripts/deploy.sh -y` |
| Configure a reverse proxy origin | `./scripts/deploy.sh -y --url https://convault.example.com` |
| Interactive setup, including external storage | `./scripts/setup.sh`, review configuration and follow the manual start below |

Check `docker info`, `docker compose version` and `docker buildx version` before building. Both modes need access to container registries, npm and Python packages. Bundled MinIO also downloads Go modules. The `--wait` timeout starts after Compose starts the containers. Increasing it will not resolve a failed download or build.

For a manual start, generate configuration first with `./scripts/deploy.sh -y --storage local --no-start` or use the interactive setup. To run a separate local trial, generate its config with `./scripts/deploy.sh -y --storage local --port 18080 --url http://localhost:18080 --no-start` and set `COMPOSE_PROJECT_NAME=convault_trial` and `CONVAULT_IMAGE=convault-trial:local` in its own `.env` before running Compose.

```bash
docker compose config --quiet
docker compose build
docker compose up -d --no-build
docker compose ps -a
```

Wait for `migrate` and `ui-assets` to exit with code 0. Check `db`, `app`, `worker`, `indexer` and `provisioner`. Bundled storage adds a running `minio` and a completed `minio-init`. Check [readiness](http://localhost:8080/readyz), sign in and upload a small file. Adjust the URL for a different port. If an installer times out, inspect `docker compose ps -a` and the affected service logs privately before retrying.

- **Durable file storage (MinIO preferred at deployment time)**:
  - Re-running the wizard on a legacy `.env` without `BLOB_BACKEND` preserves local disk storage. Selecting another backend is explicit and does not migrate existing attachments: back up first, then use the restore procedure below before restarting against the new backend.
  - Bundled storage images are built from fixed official source releases in `scripts/minio.Dockerfile`; fresh builds need Go module download access. `MINIO_IMAGE` / `MINIO_INIT_IMAGE` can name images built and mirrored internally.
  - **Option 1 — Bundled MinIO (default & recommended)**: `./scripts/setup.sh` sets `COMPOSE_PROFILES=minio` and `BLOB_BACKEND=minio`, generates a 32-character `MINIO_ROOT_PASSWORD`, generates separate `MINIO_INDEXER_ACCESS_KEY` / `MINIO_INDEXER_SECRET_KEY`, and provisions the bucket and read-only indexer policy through `minio-init` before starting the indexer, and binds the MinIO Web Console to `127.0.0.1:9001` (`MINIO_CONSOLE_BIND` / `MINIO_CONSOLE_PORT`).
  - **Option 2 — External MinIO / S3-compatible storage**: pick `[2]` in `./scripts/setup.sh` (sets `COMPOSE_PROFILES=""`, `BLOB_BACKEND=minio`, and your `MINIO_ENDPOINT_URL`, `MINIO_BUCKET`, `MINIO_REGION`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`). Set `MINIO_INDEXER_ACCESS_KEY` / `MINIO_INDEXER_SECRET_KEY` to a **separate read-only** identity (GetObject on the configured prefix, ListBucket on the bucket with that prefix, and GetBucketLocation). They must not reuse application or administrator credentials; missing credentials fail closed. `scripts/minio-init.py:read_policy` generates the bundled policy for reference. External identities are managed by the external storage administrator. When using an external host outside Docker Compose and enabling OCR/content indexing, add `default` to `indexer.networks` in `docker-compose.yml` so `indexer` can reach that endpoint.
  - **Option 3 — Local filesystem (`/data/blobs`)**: pick `[3]` in `./scripts/setup.sh` (or `STORAGE_CHOICE=local ./scripts/setup.sh --non-interactive`), which sets `COMPOSE_PROFILES=""` and `BLOB_BACKEND=local`.

- `ADMIN_PASSWORD` creates the initial admin user on first start only. Reset any password later with `docker compose exec app python -m app.cli set-password --username <name>`.
- **Default quotas**: `DEFAULT_USER_QUOTA_BYTES` (default `2 GiB`) applies to newly invited/registered users, and `DEFAULT_SPACE_QUOTA_BYTES` (default `5 GiB`) applies to newly created shared spaces, while the admin's personal workspace remains unlimited (`STORAGE_QUOTA_BYTES=0`). Admins can also adjust both defaults live under **设置 → 用户管理** without restarting containers.
- **Optional Google Sign-In (OAuth 2.0 + PKCE)**:
  1. In Google Cloud Console → **Credentials** → **Create OAuth client ID (Web application)**, set:
     - **Authorized JavaScript origins**: `<PUBLIC_BASE_URL>` (scheme + host + port, e.g. `https://convault.example.com`)
     - **Authorized redirect URIs**: `<PUBLIC_BASE_URL>/api/auth/google/callback`
  2. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` (or re-run `./scripts/setup.sh`) and run `docker compose up -d app`. Leave blank to hide the Google button completely.
  3. By default, invite-only registration is preserved: existing users can link Google in **设置 → 账户**, and invited new users can sign up passwordlessly via their `#/join/<secret>` link. Optionally set `GOOGLE_ALLOWED_DOMAINS` or `GOOGLE_ALLOWED_EMAILS` to allow trusted domain/email users to sign up directly, or toggle **需要邀请码才能注册** (`Require an invitation for new accounts`) live under **设置 → 用户管理** (`GET/PUT /api/admin/registration-policy`) to allow open registration (`#/register`) with either username/password or Google.

### Reverse proxy and TLS

Bind the app to localhost (the default `CONVAULT_BIND=127.0.0.1`, port `CONVAULT_PORT=8080`) and terminate
TLS in a reverse proxy. A ready-to-use nginx template with `/dl/` token log redaction and streaming upload settings is provided at [`deploy/nginx/convault.conf.example`](../deploy/nginx/convault.conf.example). Set:

- `PUBLIC_BASE_URL=https://convault.example.com` (all links given to browsers, OAuth callbacks, and agents use it)
- `FORWARDED_ALLOW_IPS=<proxy IP>` so `X-Forwarded-For` is trusted only from the proxy
- A proxy body limit large enough for `UPLOAD_MAX_CHUNK_BYTES` (32 MiB by default). Whole-file requests may need more. Disable request and response buffering for streaming traffic where appropriate.

For live drawing, run the tenant migrations through `t0020_boards` or later. Keep a single ASGI
worker for the web app, since connected participants share an in-process room. Existing proxies
must also forward WebSocket upgrades on `/api/conversations/{id}/board/live` as in the nginx
template. Leave the browser Origin intact. For Vite development use the frontend origin as
`PUBLIC_BASE_URL`.

The nginx example uses a named upstream, `convault_web`. Adjust its server port to match
`CONVAULT_PORT`. It reuses up to 16 idle upstream connections per nginx worker for 60 seconds.
When adapting an existing proxy, apply both the upstream block and the matching `proxy_pass`.
Keep the idle timeout shorter than the app's HTTP keep-alive (75 seconds in the Dockerfile).

Apply changed settings with `docker compose up -d`. With an HTTPS base URL, `COOKIE_SECURE=auto` sets secure cookies. Test sign-in, a file transfer and an MCP request through the external URL. If an upstream times out during an export, poll `get_export_status` with shorter waits.

## Health checks

- `GET /healthz`: process liveness (public, no data)
- `GET /readyz`: database and storage reachable (public, no data)
- worker: `python -m app.healthcheck worker` checks that its heartbeat is less than 90 s old (used by Compose)
- Settings → 系统状态 (or `GET /api/ops/status`) shows worker heartbeats, failed jobs,
  failed IM events, and staging deletions that failed or are overdue.

## Background worker

All work is DB-backed, so a restart loses nothing:

- **Jobs** (`jobs` table in each tenant schema) are claimed with `FOR UPDATE SKIP LOCKED` and a lease
  (`JOB_LEASE_SECONDS`, default 600). If a worker dies, the job is reclaimed after
  the lease. Main-worker kinds are `build_export`, `stage_upload`, `purge_attachment`,
  `purge_conversation`, `deliver_webhook`, and `deliver_feishu`; the isolated `indexer` worker claims
  `index_attachment`.
- **Periodic tasks** run every loop across active user and shared-space schemas and are idempotent:
  - staging cleanup (every `STAGING_CLEANUP_INTERVAL_SECONDS`, default 30 s): expires due
    copies, deletes them, and retries failures with exponential backoff (30 s → 1 h cap)
  - due schedules, overdue handoffs & expired work questions: triggers due `WorkSchedule` items,
    completes overdue graceful device-switch handoffs, and expires unanswered `waiting_for_user`
    questions past `WORK_QUESTION_TTL_HOURS`
  - Telegram polling & deleting-space cleanup: polls enabled `polling`-mode Telegram connections and
    purges blobs/staged copies of `deleting` shared spaces before marking them `cleanup_complete` for `provisioner`
  - maintenance (every `MAINTENANCE_INTERVAL_SECONDS`, default 300 s): deletes expired export
    ZIPs, unsent uploads older than `STAGED_UPLOAD_ABANDON_HOURS`, abandoned `*.part` files,
    unlocked `blob-cache` files, and stale partial exports
  - staging reconcile (hourly): deletes orphaned remote objects created by this instance, and
    marks rows whose remote object vanished

A `main` or `all` worker process runs two lanes at the same time, so a large export or staging upload
does not delay wake-ups. The `prompt` lane delivers wake-ups and notifications and runs schedules,
handoffs, question expiry and Telegram polling. The `bulk` lane does everything else. Both report a
heartbeat, and the health check needs both to be fresh. Within the `bulk` lane jobs still run one by one.

Running several workers is safe (row locks plus leases). `--role main` runs everything except
content-index jobs, `--role indexer` only those (its lease is `INDEX_FILE_TIMEOUT_SECONDS` + 300 s,
and at start it releases the jobs its previous run still held), `--role all` (the default without
compose, e.g. `python -m app.worker`) runs both. If no indexer runs, 建立内容索引 queues the files
and the 文件 drawer says that the background indexer is not running.

If no worker runs, uploads and messages still work, but exports stay `pending`
(MCP responses then include a `warning`) and expired staging copies are not deleted.

## Limits

Password login shows a five-digit image after `LOGIN_CAPTCHA_AFTER_FAILURES` failures
(default 2) for the same client address and normalized username during the failure
window (default 15 minutes). The image is generated locally. Each challenge lasts
two minutes and is consumed on submission or replaced on refresh. A successful
login clears that pair's failure history. The shared address and global limits
still apply. Set the threshold to 0 to disable image challenges, for example
when providing a separate accessible login check at the proxy.

Clients receiving a login HTTP 401 with a `captcha` object can display its base64
PNG (`png`) and retry with `captcha_id` (the returned `id`) and `captcha_answer`
(a string including leading zeros). Refresh with POST `/api/auth/login/captcha`
and just the username. HTTP 429 responses provide seconds in `Retry-After`.
Keep both routes behind the same trusted proxy and forward the real client IP.

Manual wakes and test deliveries each have their own cooldown per workspace token
(the larger of 10 seconds and the Webhook timeout plus 2 seconds). Running a
schedule manually has a separate 10-second cooldown per schedule. Automatic
deliveries and recurring schedules keep their existing cadence. Repeated
Steward requests return the current status while a pass is due or running.

`MAX_UPLOAD_BYTES` (per file, enforced while streaming; uploads arrive in chunks of at most
`UPLOAD_MAX_CHUNK_BYTES`, 32 MiB, per request — the limit a proxy has to allow), `STORAGE_QUOTA_BYTES`
(0 = unlimited; HTTP 507 when exceeded), `MAX_ATTACHMENTS_PER_MESSAGE`, and
`MAX_MESSAGE_CHARS`. The limits are shown in the composer.

## Secrets and logs

- Deployment credentials come from the environment (`.env`, mode 600) or from files in `./secrets/`,
  which is mounted read-only at `/run/secrets/convault`. IM connection secrets are stored as
  env-var *names* (while Feishu boxes and agent wake Webhook credentials are stored AES-GCM encrypted under the 32-byte `/data/.webhook.key`, mode `0600`).
- Passwords are hashed with Argon2id. Session, MCP, and download tokens are stored as SHA-256 hashes.
- Logs redact capability/invite paths, all Convault secret prefixes (`cvt_`, `cvd_`, `cvs_`, `cvi_`, `cvr_`, `cvp_`, `cvo_`, `cvk_`, `cvu_`, `cvl_`, `cvx_`), OAuth `?code=` / `?state=` parameters, bearer headers, and presigned URL signatures.
- There is no telemetry. Nothing is sent to third parties unless you enable a staging
  provider *and* confirm each transfer.

## Backup and restore

**Plan downtime.** Run from the installation root on a host with Bash, Python 3, Compose and `sha256sum`. The scripts use `CONVAULT_ENV_FILE` (default `.env`) and `COMPOSE_PROJECT_NAME` from the shell or that file. Verify the selected project, storage and volume names. Keep protected copies of the configuration and `secrets/` separately.

### Back up the source

The [backup script](../scripts/backup.sh) stops running writers (`app`, `worker`, `indexer` and `provisioner`), dumps PostgreSQL, archives original files and the notification encryption key when present, then restarts the services it paused. Let any migration finish first. Use a new destination each time.

```bash
backup="$PWD/backups/$(date -u +%Y%m%dT%H%M%SZ)"
scripts/backup.sh "$backup" && (cd "$backup" && sha256sum -c SHA256SUMS)
```

Expect `db.dump` and `files.tgz` to pass checksum verification. Keep them with `SHA256SUMS` in an encrypted off-site copy. Check the original services again. The archive supports both local and object storage. Keep the exact `/data/.webhook.key` with its database for encrypted Webhook and Feishu credentials. Temporary exports, incomplete uploads and external staging copies are outside this backup.

The script also records the finish time. Administrators see it in **Settings › System status**, together with a reminder in the sidebar once the last backup is older than 7 days. Change the interval there, or turn the reminder off if you back up another way, for example with volume snapshots. Convault cannot see those, and it does not check that a backup can be restored.

To back up every day at 4 AM, add this line with `crontab -e` as a user who can run Docker, and use your installation directory:

```cron
0 4 * * * cd /path/to/convault && scripts/backup.sh >> /var/tmp/convault-backup.log 2>&1
```

The service is unavailable while the script runs. Each run creates a new directory under `backups/`, and none is deleted automatically: copy them off the server and remove old ones yourself.

### Rehearse on an isolated target

**Restore replaces the target database and local originals and starts the target services.** The script has no dry-run mode. Use an isolated host or project with separate volumes, ports and credentials. For any MinIO or S3 target, prepare an empty bucket or unused prefix. Do not share a writable destination with the source. Block outbound integrations during the drill so restored schedules, Webhooks and staging jobs cannot reach real recipients.

1. Copy the verified backup and the intended source version to the isolated host. Prepare the target configuration and build images using the manual start instructions. If migrating storage, choose the destination backend here. Editing `BLOB_BACKEND` alone does not move files.
2. Check the target environment, image, storage and project again. Preserve any existing target data separately. Run `scripts/restore.sh /absolute/path/to/backup-directory` **only on that target**.
3. The [restore script](../scripts/restore.sh) checks the manifest, database archive and blob archive, then imports data, reapplies migrations and grants for the target roles and reconciles missing temporary files. A failure after replacement starts can leave the target offline. Preserve the original backup and review the failing stage before proceeding.
4. Confirm service health, sign in with a **restored** account and check a known conversation. Download an original and compare its SHA-256 with the source. Check that an unrelated account cannot see the conversation. Regenerate expired ZIPs and restart incomplete transfers as needed.

For a synthetic filesystem exercise see [the recovery test](../e2e/backup-restore-check.sh) and [contributor instructions](../CONTRIBUTING.md#recovery). Validate your own storage separately.

## Upgrades

Record the current source revision, keep the previous image under a separate tag, and verify a backup and recovery drill. Review environment changes and schedule downtime. From the target source version use `docker compose config --quiet`, `docker compose build` and `docker compose up -d --no-build` with the existing project configuration. Check migration exit codes, service health, sign-in, workspace membership and file downloads before reopening access.

## Rollback

Run `scripts/rollback.sh <previous-image>` from the deployment directory. Set `LOCAL_TAG` to match the configured application image when using a custom tag. The script checks the database revisions against the image. If it refuses, use a compatible image or fix forward. Restoring a pre-upgrade backup discards later writes. Verify recovery in isolation before making that decision. Never apply a legacy single-schema downgrade to a multi-workspace installation.

## Local development without Docker

```bash
docker run -d --name convault-devdb -e POSTGRES_USER=convault -e POSTGRES_PASSWORD=devpass \
  -e POSTGRES_DB=convault -p 127.0.0.1:55432:5432 postgres:17-alpine
cd backend && uv venv -p 3.12 .venv && . .venv/bin/activate && uv pip install -r requirements.txt pytest
export DATABASE_URL=postgresql+psycopg://convault:devpass@127.0.0.1:55432/convault ADMIN_PASSWORD=dev-password-123 BLOB_BACKEND=local
python -m app.migrations                                # upgrades core + all tenant schemas
uvicorn app.main:app_factory --factory --port 8000 &   # API + MCP
python -m app.provisioner &                             # schema provisioner for new users / shared spaces
python -m app.worker &                                  # main + indexer worker (--role all)
cd ../frontend && npm install && npm run dev             # UI on :5173, proxied to :8000
```
