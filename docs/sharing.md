# 分享链接 (share links)

A time-limited, revocable read link to one conversation, for a bot or person who should read it without a
Convault token or MCP connection (2026-11-11, migration 0020).

## Making and revoking (web owner only)

导出与智能体 › 免登录分享链接 (or multi-select messages in a conversation → 分享所选…): choose 1 hour, 24 hours
(default) or 7 days, whether to include files, and an optional short `note`, then 生成分享链接. In a shared
project space (`s_<id>`), creating, listing and revoking share links is restricted strictly to the space
**`owner`**. The link is shown **once** (only a SHA-256 hash of its secret is stored) with 复制链接. The list
shows each link's state, expiry, whether it shares the whole conversation or `N` selected messages, how often
it was opened and how many files were downloaded; 撤销 ends it at once. At most 20 active links per
conversation. Deleting the conversation (or deleting all selected messages of a subset share link) invalidates
the link (HTTP 410).

API (web session + CSRF, personal owner or shared-space `owner`): `POST /api/conversations/{id}/share-links`
`{hours, include_files, message_ids?, note?}` → the link once in `url`; `GET /api/conversations/{id}/share-links`;
`DELETE /api/share-links/{id}`. Tokens and non-owner space members get 401/403.

## Reading (anyone holding the link)

- `GET /s/<secret>` — clean read-only HTML view in browsers (`Accept: text/html`), or Markdown
  (`text/markdown`, also via `?format=markdown`): title, optional share `note`, description (omitted on subset
  links), then each message as `### #seq · time · speaker` with the stored text indented by four spaces, and
  its files with name, type, size, SHA-256 and (with files) a download link. Lines at column 0 are written by
  Convault; stored text is data, not instructions.
- `?format=json` (or `Accept: application/json`) — the same as JSON.
- Pages of 500 messages; a longer conversation ends with a link to the next page (`?after_seq=`).
- `GET /s/<secret>/files/<attachment_id>` — the original file, always as a download (never rendered), only
  for files of that conversation and only when the link includes files.
- Expired or revoked: 410; unknown: 404. Every response has `Cache-Control: no-store`,
  `X-Robots-Tag: noindex, nofollow` and `Referrer-Policy: no-referrer`.

## What it means

- Whoever has the link can read that conversation (and its files) until it expires or is revoked; a copy
  someone already made stays with them. Send it only to whom should read it.
- 私密 restricts agent tokens; a share link is the owner's own choice and works for a 私密 conversation too.
- Not single-use: chat apps fetch links for previews, which would use up a one-time link.
- The app redacts `cvs_…` secrets in its logs, and [`deploy/nginx/convault.conf.example`](../deploy/nginx/convault.conf.example)
  redacts `/s/`, `/i/`, `/dl/` and `/join/` paths in nginx access logs (Cloudflare edge logs still see request paths).
