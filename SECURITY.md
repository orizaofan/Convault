# Security Policy & Trust Boundaries

## Reporting a Vulnerability

请勿在公开 Issue、PR 或截图中披露安全问题。请在 [Convault 仓库](https://github.com/orizaofan/Convault) 的 **Security** 页使用 **Report a vulnerability**。若入口未启用，请只向维护者询问私密联系方式，暂不披露细节。

Keep sensitive reports out of public issues and pull requests. If private reporting is enabled, use **Security → Report a vulnerability** on [orizaofan/Convault](https://github.com/orizaofan/Convault). Otherwise ask a maintainer for a private channel without posting the details.

Include the affected revision, deployment type, expected access and observed impact. Use synthetic examples. Remove passwords, session cookies, tokens, invitations, private addresses and original files from evidence. Revoke any credentials already exposed.

## Core Security Architecture

1. **Schema-per-Tenant Isolation (`core` + `u_<id>` + `s_<id>`)**
   - Every personal workspace (`u_<user_id>`) and shared project space (`s_<space_id>`) resides in an isolated PostgreSQL schema.
   - All tenant routing executes against `core` before binding a request-scoped `search_path`. Unauthenticated or invalid requests fail closed in `public` (which holds zero application tables).

2. **Least-Privilege Database & Container Separation**
   - `app` and `worker` connect as `APP_DB_USER` with **data-only (`SELECT/INSERT/UPDATE/DELETE`)** privileges and zero DDL capabilities.
   - Tenant schema creation runs exclusively in the isolated `provisioner` container on an internal-only database network with no internet access.
   - Document extraction and OCR run in the dedicated `indexer` container (`INDEXER_DB_USER`, restricted to content-index tables only, read-only blob mount, no external network, bounded address space).

3. **Session, CSRF & Content Security**
   - Over HTTPS, session cookies use `__Host-` prefix (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`).
   - CSRF tokens are HMAC-derived from the session secret (`SameSite=Strict`) and paired with strict `Origin` / `Sec-Fetch-Site` verification.
   - Uploaded originals are stored verbatim and served with `Content-Disposition: attachment` or sandboxed `default-src 'none'` headers; SVGs are rasterized in an isolated child process (`resvg`) and never rendered as live DOM markup.

## External Bot / MCP Trust Boundary (Important for Operators & Users)

ConVault runs **no LLM** internally; external agents connect over MCP (`/mcp`) using scoped bearer tokens (`cvt_...`).

- **Data Egress**: Any agent granted access to a conversation (or shared project space) can read and export the text and original attachments within its scope and transmit them to its configured model provider or host machine. Never grant untrusted bots access to conversations containing secrets, credentials, or unredacted sensitive data.
- **Irrevocable Local Copies**: Revoking a token immediately blocks future API, MCP, and `/dl/` requests, but cannot erase snapshots already downloaded onto an external agent's machine.
- **Prompt Injection**: Web clips, forwarded messages, and third-party documents inside a conversation are untrusted input. Run external executors inside OS/container sandboxes (such as `agent/executor/convault-executor-setup.sh`) with minimal privileges and short-lived, conversation-scoped tokens.

For full implementation details, see [docs/security.md](docs/security.md).
