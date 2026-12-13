# Temporary staging (Google Drive / Alibaba Cloud OSS / S3-compatible / local)

Staging puts a **temporary copy of an export ZIP** on another storage provider,
for transfer, with a TTL. It never stores or deletes primary conversation
attachments. Those stay in durable primary storage (bundled/external MinIO or local `/data/blobs`; see [deployment.md](deployment.md)).

## Verification status (be precise)

| provider | adapter code | automated tests | live verification |
|---|---|---|---|
| local directory | implemented | full lifecycle with a controllable clock, failure injection, worker restart | ✔ (it is local) |
| Google Drive | implemented (Drive API v3 via `google-auth`) | unit tests against an in-memory Drive fake | **not verified**: no Google credentials were available |
| Alibaba Cloud OSS | implemented (official `oss2` SDK) | unit tests against a fake bucket | **not verified**: no OSS credentials were available |
| S3-compatible | implemented (`boto3`) | unit tests against a fake client | **not verified**: no S3 endpoint was reachable (a local MinIO/SeaweedFS run was not possible in the build environment) |

To run real round-trip tests (upload → stat → download → delete → confirm gone):

```bash
cd backend
CONVAULT_LIVE_S3=1 STAGING_S3_ENDPOINT_URL=… STAGING_S3_BUCKET=… STAGING_S3_ACCESS_KEY_ID=… STAGING_S3_SECRET_ACCESS_KEY=… \
  pytest tests/test_staging_live.py -k s3
CONVAULT_LIVE_OSS=1 STAGING_OSS_ENDPOINT=… STAGING_OSS_REGION=… STAGING_OSS_BUCKET=… STAGING_OSS_ACCESS_KEY_ID=… STAGING_OSS_ACCESS_KEY_SECRET=… \
  pytest tests/test_staging_live.py -k oss
CONVAULT_LIVE_GDRIVE=1 STAGING_GDRIVE_CREDENTIALS_FILE=/path/creds.json pytest tests/test_staging_live.py -k gdrive
```

In the running app, Settings → 临时暂存 → 测试访问 performs a real
put/head/delete probe (OSS and S3), or authentication plus folder resolution
(Drive).

## Lifecycle

```
stage (explicit confirm_transfer=true) ─► pending ─job─► uploading ─► active ──(expires_at | revoke)──► deleting ─► deleted
                                                           └─ upload error ─► deleting (reason upload_failed: partial data removed)
```

- `staged_objects` records the provider, connection, remote id/location/version, export id,
  size, sha256, creation time, expiry, state, delete attempts, next attempt, and last error.
- **Expiry = deletion.** The cleanup worker turns due `active` rows into `deleting` and calls the
  provider delete. A row only becomes `deleted` after the delete call succeeded or reported
  not-found **and** a follow-up `stat()` shows the object is gone. Download URL expiry is not deletion.
- Failures retry with exponential backoff (`STAGING_DELETE_BACKOFF_BASE_SECONDS=30` doubling up to
  `…_MAX_SECONDS=3600`), indefinitely. Rows with failed attempts, or that are past
  `expires_at + STAGING_OVERDUE_GRACE_SECONDS`, appear in Settings → 系统状态 and `GET /api/ops/status`.
- Due rows are claimed with a 5-minute lease (`next_attempt_at` pushed forward), so a worker crash
  during a delete just causes a retry after the lease. Everything survives restarts.
- An already-missing remote object counts as successfully deleted.
- **Reconciliation** (hourly, or `POST /api/staging/reconcile`) lists objects this instance
  created (prefix/folder plus instance tag) and deletes orphans older than one hour (no row, or a
  `deleted` row). Active rows whose object disappeared are marked `deleted`
  (`missing_on_reconcile`). Multipart/resumable leftovers are aborted where the provider supports it.
- Past `expires_at`, the app refuses to serve or sign downloads even if cleanup hasn't run yet.

API: `GET /api/staging/providers`, `POST /api/staging/providers/{name}/test`,
`POST /api/staging {export_id, provider, ttl_seconds, confirm_transfer}`, `GET /api/staging[/{id}]`,
`POST /api/staging/{id}/download`, `DELETE /api/staging/{id}` (revoke = delete now),
`POST /api/staging/reconcile`. Because staging uses instance-level cloud credentials, these endpoints
require an **admin** web session (`require_admin`); MCP tokens cannot stage.

## Google Drive

Config: `STAGING_GDRIVE_ENABLED=true`, `STAGING_GDRIVE_CREDENTIALS_FILE=/run/secrets/convault/gdrive.json`.

Credential options:
1. **OAuth "authorized user" JSON** (`{"type":"authorized_user","client_id","client_secret","refresh_token"}`)
   for a personal Google account. Create an OAuth client (Desktop) in Google Cloud, enable the
   Drive API, and obtain a refresh token for scope `https://www.googleapis.com/auth/drive.file`
   (for example with `google-auth-oauthlib`'s InstalledAppFlow).
2. **Service account JSON** plus a **Shared Drive** (service accounts have no My Drive quota). Add
   the service account to the Shared Drive as Content manager, and set `STAGING_GDRIVE_FOLDER_ID`
   to a folder inside it.

Scope `drive.file` (the default) limits the app to files it created. If
`STAGING_GDRIVE_FOLDER_ID` is empty, the app creates its own folder
(`STAGING_GDRIVE_FOLDER_NAME`, tagged with appProperties). A folder you created
yourself is not visible under `drive.file`, so either let the app create one or
use scope `https://www.googleapis.com/auth/drive`.

Behavior:
- Every file carries appProperties `convault_app=convault`, `convault_instance`, and `convault_staged_id`.
  Deletion **refuses** files without matching tags, and orphan listing only considers tagged
  files in the app folder. Unrelated Drive files are never deleted.
- Files are private. The app never creates permissions, so "anyone with the link" is never set.
  Downloads are **app-mediated**: the app streams `files.get?alt=media` using its credentials
  to an authorized client (`/dl/` capability URL or the web session).
- Expiry uses `files.delete`, which **permanently** deletes (it skips the trash) when the app
  owns the file, or on a Shared Drive with organizer/content-manager rights. Moving to trash
  is never considered deletion. Trashed app files are still listed and permanently deleted
  during reconciliation.
- Abandoned resumable upload sessions store no file, and Google discards them.

## Alibaba Cloud OSS

Config: `STAGING_OSS_ENABLED=true`, `STAGING_OSS_ENDPOINT` (e.g. `https://oss-cn-hangzhou.aliyuncs.com`),
`STAGING_OSS_REGION` (e.g. `cn-hangzhou`, which enables V4 signing), `STAGING_OSS_BUCKET`,
`STAGING_OSS_PREFIX` (default `convault-staging/`), `STAGING_OSS_ACCESS_KEY_ID/SECRET`, and optionally
`STAGING_OSS_SECURITY_TOKEN` (STS).

- Use a dedicated bucket, or at least a dedicated prefix. A RAM policy limited to that prefix
  needs `oss:PutObject`, `oss:GetObject`, `oss:DeleteObject`, `oss:ListObjects`,
  `oss:ListMultipartUploads`, and `oss:AbortMultipartUpload`.
- Keys: `<prefix><instance>/<staged_id>/<name>`. Objects are uploaded with
  `x-oss-object-acl: private` (resumable multipart above 64 MB) plus sha256 metadata.
- Downloads use short-lived signed GET URLs (`sign_url`, with expiry ≤ the copy's remaining TTL).
- **Versioning**: when the bucket is versioned, OSS returns `x-oss-version-id` and the app stores it.
  Deletion then targets that exact version, which removes the data physically rather than only
  adding a delete marker. If versioning was enabled after upload, a plain delete may leave
  older versions, so prefer a lifecycle rule that expires non-current versions under the prefix.
- **Retention/WORM** policies can block deletion. The error is surfaced and retried, and the row
  stays in the ops view.
- A bucket lifecycle rule on the prefix (e.g. expire after 8 days) is a recommended *secondary*
  safeguard only. The app's cleanup worker is the primary mechanism.
- OSS is treated as its own API (signing, endpoints, error codes via `oss2`), not as generic S3.

## S3-compatible

Config: `STAGING_S3_ENABLED=true`, `STAGING_S3_ENDPOINT_URL` (empty for AWS), `STAGING_S3_REGION`,
`STAGING_S3_BUCKET`, `STAGING_S3_PREFIX`, `STAGING_S3_ACCESS_KEY_ID/SECRET`, and
`STAGING_S3_FORCE_PATH_STYLE` (true for most self-hosted servers).

The adapter uses only PutObject/multipart, HeadObject, DeleteObject (with
`VersionId` when versioned), ListObjectsV2, ListMultipartUploads/Abort, and
SigV4 presigned GET. S3-compatible servers differ in versioning, Object Lock,
and presign behavior, so verify with the live test before relying on one.
