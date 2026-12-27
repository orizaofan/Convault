# Security model and review notes

[Report privately](../SECURITY.md) · [Deployment](deployment.md) · [Sharing an agent](work-organizations.md)

This page describes application behavior and operator responsibilities. It is not an independent audit. Operators with host, database, storage or backup access can read data outside the application. The access rules below describe what signed-in users and agents can do through Convault.

The sign-in page can retrieve provider availability and registration options before authentication. Registration requires an invitation by default. Administrators can change the policy or configure Google account exceptions. See [deployment settings](deployment.md#first-start).

## Credentials and what they can do

| credential | how it is sent | can do | cannot do |
|---|---|---|---|
| web session (multi-tenant users & admin; optional Google OAuth + PKCE) | `__Host-cv_session` cookie (HttpOnly, Secure, SameSite=Lax, host-only) + `X-CSRF-Token` header on writes; `X-Convault-Space` selects an authorized shared space (`s_<id>`) | everything permitted for the user's role in their personal schema (`u_<id>`) or shared project space (`s_<id>`); system-wide admin actions (`users`, `staging`, `im`, `ops/status`) require `role == "admin"` | cross-tenant data; in shared spaces, share links, external agent invitations, token grants and schedules are restricted strictly to the space `owner` |
| MCP / API token (`cvt_<tenant_key>_…`) | `Authorization: Bearer` on `/mcp` and REST routes | operates within its tenant schema (`u_<id>` or `s_<id>`), plus any shared project spaces the owner explicitly joined with that agent (`list_my_workspaces`); actions are governed by its 8 permissions (`read`, `export`, `create_conversations`, `append_messages`, `upload_attachments`, `manage_work`, `execute_work`, `organize`) | edit or delete messages/attachments, manage credentials/settings, or reach conversations outside its scope (answered as "not found") |
| upload capability (`cvu_…`) & work-run lease token (`cvl_…`) | `Authorization: Bearer` on chunked upload progress/chunk routes (`cvu_…`) or `/api/work-runs/{id}/heartbeat` (`cvl_…`) | upload bytes for one specific `UploadSession` (`cvu_…`, 30 min TTL) or renew heartbeat on one active `WorkRun` (`cvl_…`) without exposing the MCP `cvt_…` token to shell subprocesses | read anything, call `/mcp`, complete/attach uploads, or access other sessions/runs |
| conversation ingest key (`cvk_<tenant_key>_…`) | `Authorization: Bearer` on `/api/conversations/{id}/ingest/*` | read its own checkpoint (`cursor`), upload files, deduplicate against its own prior uploads, and append batched external IM messages into that single conversation | read existing conversation messages/files, access other conversations, or call `/mcp` |
| collaboration / signup / space / org invitations (`cvi_…`, `cvr_…`, `cvp_…`, `cvo_…`) | `/i/cvi_…`, `/join/cvr_…`, `/api/space-invites/cvp_…`, `/api/org-invites/cvo_…` | preview or accept the specific invitation within its TTL, max-uses and issuer validity | anything without accepting; revoked when the issuer loses management authority |
| share link (`/s/cvs_…`, docs/sharing.md) | path only | read one conversation (or a selected subset of messages) in HTML/Markdown/JSON and, if included, download its files, until expiry (1 h – 7 days) or revocation | anything else; other conversations or unselected messages |
| download capability (`/dl/cvd_…`) | path only | download (or upload chunk to) the one attachment / export / staged copy / upload session it was issued for, until expiry (default 15 min, max 24 h) | anything else |
| anonymous | — | `/healthz`, `/readyz`, login/logout, `GET /api/auth/providers` (`google`, `require_invite`), OAuth start/callback, open signup when `require_invite=false`, `/agent/convault_workspace.py` (public code), SPA static files, provider webhooks (signature-checked) | everything else (HTTP 401, no object metadata); new accounts require an invitation by default unless an admin disables `require_invite` (`GET/PUT /api/admin/registration-policy`) |

`backend/tests/test_security.py::test_every_route_has_the_intended_access_level` fails when a new
route is added without being classified. `test_anonymous_and_token_matrix` calls every route as
anonymous and with an MCP token.

### Conversation scope

- A token has one of two scopes (2026-11-10, migration 0019):
  - **all but private** (`all_but_private`; the web form's default): every conversation not marked
    私密, including ones created later, plus its explicit grants. Chosen per token by the owner; tokens
    that existed before 0019 keep "selected" until switched (Settings › 改为全部会话, confirmed with the
    reach and the write permissions it carries there).
  - **selected** (the API default): only the listed conversations; the list must be non-empty unless
    the token may create conversations or execute work. Conversations created later are not added.
  Expiry is required: 1–365 days, 30 by default. Archiving changes nothing.
- **私密 conversations** (`conversations.private`, web user only, `PUT /api/conversations/{id}/private`)
  are reached only through an explicit grant (`api_token_conversations`): neither "all but private"
  nor legacy tokens reach them. Marking one private can withdraw chosen explicit grants in the same
  transaction; the tokens themselves stay valid. The owner's own use, search and exports are unchanged.
- The scope is read from the database on **every** request (each MCP HTTP request included) and
  checked on every reader path: listing and search (filtered in SQL, so titles and counts of other
  conversations never appear), conversation metadata, messages, pins, the file list, attachment
  metadata/content/thumbnails/download links, export creation, status and archives. An object
  outside the scope gets the same "not found" as a non-existent id, whichever id is known.
- `/dl/` links issued to a token re-check the token's current scope when used, so narrowing the
  scope, revoking or expiry kills them. A link never expires later than the token that issued it.
- Legacy tokens (`all_conversations`, every token that existed before migration 0004) keep their
  previous access to every conversation that is not private, including future ones. They are labelled in the UI, cannot be
  edited into scoped tokens, and are replaced explicitly: create a scoped token, switch the agent
  over, revoke the old one. The CLI can still create an all-conversations token, but only with the
  explicit flag `--all-conversations`.
- Tokens carry explicit permissions (`api_tokens.scopes`) across 8 capabilities: `read`, `export`,
  `create_conversations`, `append_messages`, `upload_attachments`, `manage_work`, `execute_work`,
  and `organize`. In shared project spaces (`s_<id>`), agent participations always receive the fixed
  4-permission collaborative set (`read`, `append_messages`, `upload_attachments`, `execute_work`)
  over non-deleted conversations in that space without altering personal token scopes. Every reader path
  checks `read` or `export`, and `/dl/` links re-check them when used. Pre-existing tokens hold
  `read` + `export`.
- Recorder writes (docs/recorder.md) re-read the token row with a share lock inside the write
  transaction, so a revocation, expiry or scope change committed before the write is always seen,
  including on an open MCP connection and for an upload whose bytes are still arriving (checked
  again after the last byte). Write tools' MCP annotations are informational only.
- Search (`GET /api/search`, MCP `search_content`, docs/search.md) needs `read` and applies the
  scope inside each SQL query, before excerpts, `has_more` and cursors are produced. A cursor holds
  only a position and a query digest, so continuing it after a scope change, revocation or expiry
  sees only what the token may read at that moment (or 401). Nothing is cached server-side.
- Content index (docs/content-index.md): started or cancelled in the web UI (or queued automatically
  when a conversation opts into `auto_index`, or triggered by an authorized Steward / `organize`
  token on conversations in its scope); no MCP tool reads raw unindexed system files. Extraction/OCR runs in the `indexer` container (read-only files,
  internal network only, no credentials besides its database role and read-only MinIO identity, CPU/memory/pids limits) and,
  per file, in a child process without database credentials and with resource limits. Content
  results use the same scope and deletion conditions as every other search result.
- On-demand task reads use the same limited decoder. Compose connects the app to the indexer
  over a private Unix socket, with no TCP listener. Recreate both services when upgrading.
  The app verifies the lease and source twice. The indexer checks the file digest and returns
  the selection in memory. An unavailable socket fails closed. Standalone installations without
  `TASK_READER_SOCKET` run the child locally and lack the separate container boundary.
- 授权给智能体 (docs/handoff.md) adds or removes exactly one (token, conversation) row under a row
  lock on the token; web session + CSRF only. It refuses revoked, expired, legacy and non-read/export
  tokens with an explanation, and never changes permissions or expiry. Since 2026-11-10 it also grants
  write-capable tokens, after a confirmation that names what they may do in the conversation.
- An active token's expiry can be changed from the web app (`PUT /api/tokens/{id}/expiry`, 1–365 days from
  now, shorter or longer). A revoked or expired token is never revived, and there is no "never expires";
  links the token issued are bounded by its validity when used.
- Give each agent its own token.

### Revocation

- Revoking a token rejects it on the very next request, including on `/mcp`. MCP runs stateless,
  and every request re-validates the bearer token; an `Mcp-Session-Id` grants nothing. The token's
  `/dl/` links die with it.
- Logging out revokes the session server-side.
- Settings › Account lists the browsers signed in to the account (browser and system as each one
  reported them, last use, sign-in date) and can end one or all others. They are refused on their next
  request, open event streams end within 25 seconds, and the `/dl/` links the account's browsers issued in the
  personal workspace are revoked. The list never returns a session identifier. Agent tokens cannot read it.
- Changing the password ends every other browser session and invalidates every `/dl/` download link
  that user's browser sessions issued across both personal and shared spaces.
- Deleting material revokes its links and exports (see README → Deletion).

## Browser protections

- **Cookies:** `__Host-` prefixed over HTTPS, so another `*.example.com` site can neither read, set
  nor overwrite them.
- **CSRF:** the token is an HMAC of the session secret, so a planted CSRF cookie is useless. In
  addition, unsafe cookie-authenticated requests must come from the app's own origin (`Origin`,
  else `Sec-Fetch-Site`); this also applies to login and logout.
- **CORS:** none, so no other origin can read API responses.
- **MCP from browsers:** `/mcp` refuses requests that carry a foreign `Origin` (native clients
  send none).
- **SPA:**
  - strict CSP (`script-src 'self'`, `frame-ancestors 'none'`)
  - `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`
  - COOP, and HSTS for this hostname only
- **Unsent drafts** (2026-11-14): the composer's text, a task's answer, the ids and first 200 characters
  of messages picked for it, and the queue of uploaded-but-unsent files are kept in this browser's
  localStorage (`convault.draft.*`) so a reload does not lose them. They never leave the browser; sending
  clears them, signing out clears them all, entries older than 30 days are dropped. On a shared computer,
  sign out. Files themselves are not stored in the browser: an upload cut off by a reload is listed, to be
  chosen again (it resumes on the server).
- **User bytes:** `/content` serves `application/octet-stream` attachments with
  `CSP: default-src 'none'; sandbox`. `/view` serves only verified raster images (PNG/JPEG/GIF/WebP/BMP,
  detected from file bytes) and streamed audio/video media inline under `CSP: default-src 'none'; media-src 'self'; sandbox`
  and `X-Content-Type-Options: nosniff`; SVG, HTML and PDFs are never rendered raw from `/view` (SVGs are
  rasterized in a sandboxed subprocess; PDFs render via client-side PDF.js or page rasterization). Thumbnails
  are re-encoded WebP previews.

## Login throttling

Failed logins are counted in PostgreSQL (`login_throttle`), so the throttle holds across workers
and restarts.

- **Per client address:** 10 failures in 15 min lock that address for 5 min. Each repeated
  offence doubles the lock, up to 1 h.
- **Global:** 100 failures lock everyone for 2 min, doubling up to 15 min. This is the deliberate
  trade-off against distributed guessing: during such an attack the admin may also have to wait,
  never longer than the cap.
- **What a lock affects:** login only. Existing sessions and tokens keep working.
  `python -m app.cli unlock-login` clears all locks.
- **Client address:** this is the one uvicorn derives from `X-Forwarded-For`. That header is only
  accepted from `FORWARDED_ALLOW_IPS`, and the host nginx overwrites it with the Cloudflare-verified
  client address. Processes on the host itself can still reach `127.0.0.1:8080` (`CONVAULT_PORT`) and choose their
  address.
- **Passwords:** Argon2id; the same cost is paid for unknown usernames.

## Resource limits

| what | limit (setting) |
|---|---|
| request bodies other than uploads, read before parsing/auth | 1 MiB (`MAX_REQUEST_BODY_BYTES`); webhooks 16 MiB |
| per file / total stored | `MAX_UPLOAD_BYTES` (2 GiB) / `STORAGE_QUOTA_BYTES` (0 = unlimited; unfinished uploads reserve their declared size) |
| per upload request (chunk) | `UPLOAD_MAX_CHUNK_BYTES` (32 MiB); authentication, ownership, offset and size are checked before the body is read; only the chunk endpoints and the two legacy whole-file upload endpoints bypass the 1 MiB buffer |
| unfinished uploads | 24 h to resume (`UPLOAD_SESSION_TTL_SECONDS`); new sessions need the file size plus 1 GiB free disk; 100 open per web user, 10 per Recorder token |
| exports being built at once / unexpired exports per conversation | 4 / 10 (HTTP 429) |
| free disk kept when building an export | 1 GiB (`EXPORT_MIN_FREE_BYTES`), else the export fails with `insufficient_disk_space` |
| image decoding | Pillow restricted to the 5 allowed formats, ≤ 50 MP and ≤ 50 MB source, ≤ 2 concurrent renders per process; JPEGs decoded at reduced scale |
| interrupted uploads | an interrupted chunk is truncated away at once (the upload resumes at the last acknowledged byte); partial files of cancelled/expired/failed sessions and crash leftovers are swept by the worker |

## Deployment hardening

- **Runtime containers (app, worker):**
  - uid 10001
  - `cap_drop: ALL`, `no-new-privileges`, read-only root filesystem
  - writable: only `/data` (volume) and a 256 MB `/tmp`
  - no Docker socket or host mounts, except the read-only `./secrets` directory
- **Ports:** the app binds `127.0.0.1:8080` (`CONVAULT_BIND` / `CONVAULT_PORT`) by default; PostgreSQL is not published, and bundled MinIO console binds `127.0.0.1:9001` only.
- **Database & multi-tenant schema isolation:** PostgreSQL separates `core` (users, sessions, spaces, organizations, routing keys) from per-user (`u_<id>`) and per-space (`s_<id>`) schemas. Every transaction enforces `SET LOCAL search_path` (failing closed to empty `public` if unbound). `app` and `worker` connect as `convault_app` (zero DDL privileges); `indexer` connects as `convault_indexer`; only `migrate` and the internal `provisioner` daemon hold DDL privileges to create/upgrade/drop tenant schemas (and `provisioner` drops a deleting schema only after the data worker records `cleanup_complete`). See `backend/app/dbroles.py` and `backend/app/provisioner.py`.
- **Interactive API docs:** off (`API_DOCS_ENABLED=false`).
- **IM adapters:** mock webhook is refused unless `IM_MOCK_ENABLED=true`. Telegram Bot API (webhook & polling) and Feishu / Lark (`im.message.receive_v1` with signature + optional AES-256-CBC Encrypt Key) are working; WhatsApp answers 501. In addition, conversation-scoped external ingest streams (`cvk_…`) accept batched push messages into a single conversation.
- **Outbound network & SSRF guards:** outbound agent wake-up webhooks (`services/webhooks.py`) and explicit web-clipper URL fetches (`services/clipper.py`, barred to `/i/cvi_` guest tokens) enforce DNS resolution checks, block loopback / RFC1918 / link-local / CGNAT / cloud-metadata IPs (unless `WEBHOOK_ALLOW_PRIVATE=true` in isolated tests), pin the validated IP at socket connection time to defeat DNS rebinding, and never auto-follow redirects to unvalidated hosts. Stored Webhook and Feishu secrets are encrypted under `/data/.webhook.key` (32 bytes, mode `0600`, preserved in backups). Staging endpoints come only from administrator environment variables.

## Agent helper

`agent/convault_workspace.py`:

- **Extraction:**
  - extracts into a fresh directory
  - rejects absolute, `..`, backslash and colon entry names, symlinks, special files, encrypted
    and duplicate entries
  - limits the entry count and total size, and checks free disk space first
  - writes with `O_EXCL|O_NOFOLLOW`, mode 0644
  - verifies every SHA-256
- **Downloads:** only http(s) URLs on the Convault server, no redirects (so the bearer token is
  never forwarded).
- **Execution:** it never runs anything from the archive. A valid checksum proves integrity, not
  safety.
- **Per-space working directory & credential hygiene (`convault-executor-run` / `convault_workspace.py`):**
  - `has-work --print-workspace-key` identifies whether the next actionable poll targets `personal` (kept in `$STATE/work`) or a shared project space (`space_<id>`, isolated into `$STATE/spaces/space_<id>` with mode `0700`, unless `CONVAULT_WORKSPACE_ISOLATION=shared` is explicitly set), preventing residual working-tree files from bleeding across spaces while keeping full local CLI capabilities intact.
  - `CONVAULT_TOKEN_FILE` is unset after reading the token, and `convault_workspace.py run` strips `CONVAULT_TOKEN`, `CONVAULT_TOKEN_FILE`, and `CONVAULT_LEASE_TOKEN` from child command environments.
  - The runner pins the poll through `CONVAULT_WORKSPACE_KEY` and the MCP `X-Convault-Workspace` header. The server restricts listings and resource routing to that workspace and rejects conflicting explicit destinations. A failed preflight starts no agent. Codex and the helper set the header; custom MCP clients must propagate it. This prevents accidental workspace changes during a poll, not deliberate reuse of the credential without the header or access through local tools.

## Extensible safety-reminder radar (`services/risk_signals.py`)

Convault runs no LLM and never imposes artificial tool/network restrictions on a user's local bot. Instead, it provides an extensible, deterministic **safety-reminder** layer across inbound task instructions/materials and outbound agent messages/results:

- **Non-blocking by design:** outbound reminders (`append_message`, `report_work_progress`, `submit_work_result`) never reject or censor agent output, and matched credential patterns record redacted labels only (e.g. `sk-***`, `PEM private key header`), never raw secret substrings.
- **Built-in & extensible rules:** built-in detectors cover sensitive host paths/env vars, remote script-to-shell pipes & tunnels, loopback/LAN/cloud-metadata targets, executable/macro attachments, untrusted external provenance (web clips, synced IM messages, forwards), and outbound credential patterns. Custom rules can be added via `register_risk_rule(...)`, hot-reloaded declaratively from `RISK_RULES_FILE` (JSON), or self-reported by local bots via `warnings=[...]` on `report_work_progress` / `submit_work_result`.
- **Opt-in shared-agent dispatch policy (`core.project_agents.policy`):** shared-space participation defaults to `dispatch_mode = "open"` (zero friction). Agent owners can optionally switch a space to `confirm_high_risk`, `confirm_others` (holding tasks in `awaiting_agent_owner` until 1-click `POST /api/work-items/{id}/owner-approve`), or `discuss_only`, and mute individual rules via `disabled_rules`.

## Known remaining risks

- **Legacy tokens:** tokens created before conversation scopes (2026-11) still read every
  conversation that is not private, including future ones, until you replace and revoke them (see
  above). Some have no expiry.
- **"All but private" tokens** reach every new conversation by default, with whatever write
  permissions they hold. Anything an agent must not see has to be marked 私密 (before or after it is
  created; a request already served is not undone).
- **Recorder tokens write data:** a leaked Recorder token can add conversations, notes and files
  (bounded by rate limits, quotas and its scope) but cannot read beyond its scope or alter or
  delete existing content. Stored notes and files are data; nothing on the server interprets or
  executes them.
- **Conversation scope.** Read access includes historical messages and attachments in the granted conversations. Snapshot creation also requires export permission. Check the workspace and active grants before sharing.
- **Operator access.** Keep the database, volumes, object storage, configuration, logs and backups private. The initial `ADMIN_PASSWORD` does not rotate an existing account password.
- **Attachments.** Stored originals may contain unsafe content. The service does not scan them for malware. Run external tools with restricted access to files and network resources.
- **Third-party integrations.** Check what a provider receives and retains before enabling sign-in, staging, Webhooks or messaging. Test each provider separately with disposable data.
