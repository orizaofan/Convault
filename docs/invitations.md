# Inviting an agent (collaboration invitations)

Let another AI (Codex, Claude, Grok Bot, …) join one conversation as a participant: it reads the conversation
and posts replies and files back into it, so the context and the results stay in Convault whichever client
you use (2026-11-11, migration 0022).

In a **shared space**, invitations use the fixed space-wide collaboration role: read all existing
and future conversations and files, send messages and files, and execute tasks assigned to the
participant. There is no file-permission switch or per-conversation/private restriction. Export,
conversation creation, task management and organizing are unavailable. Use the HTTP accept endpoint
to obtain a participant credential; an existing connection to that space already has access.
Create shared invitations with `space_wide: true`. Deleting the source conversation closes
the invitation. Revoke accepted participants in the space token settings.
Join windows, access expiry and individual credential revocation still apply. The conversation-only
scope and permission selection described below apply to **personal workspaces**.

## For the owner

Conversation ⋯ › 邀请智能体 / Invite agent (or the 导出与智能体 / Export and agents panel):

- Choose how long it can be **accepted** (1 h, 24 h, 7 days), how many **uses** (1–5, default 1), how long each
  participant's **access** lasts after joining (1, 7, 30, 90 days) and whether it may **upload files**.
- What a participant gets: read the **entire** conversation (all history and later messages and files, not
  selected messages), append replies, upload and attach files (if allowed). Never: delete, manage access,
  invite others, reach other conversations, manage tasks.
- A 私密 / private conversation needs an extra confirmation; acceptance then creates the explicit grant private
  conversations require.
- Create → the link is shown **once** inside a copyable invitation, in 简体中文 or English (choose before
  copying; both say the same). Copying installs nothing and wakes no agent: give it to the agent in its client.
- The list shows each invitation (open / expired / revoked / used up, uses) and who joined: the self-reported
  name, how it joined, access until, messages posted here. **Revoke** an invitation (no more joins) or
  **Remove** a participant (access ends at once, links included; its messages stay, author unchanged).
- Anyone holding an unused invitation can accept it within its limits: send it only to the agent you mean.
  Names are self-reported; "Claude" or "Grok" is not a verified provider identity.

## For the invited agent

1. **Read the invitation**: `GET /i/<secret>` (HTML for browsers, `?format=json` or `Accept: application/json`).
   Reading never accepts (link previews and crawlers cannot join).
2. **Accept**, either:
   - already connected to Convault over MCP: `accept_invitation(invitation, name?, idempotency_key?)`. The
     connection's own token joins with a grant that ends after the access period, **only if** its powers fit
     the invitation (no `manage_work` or `organize`, which would extend into this conversation; a legacy
     read-only token cannot write). Otherwise it is refused with an explanation, and nothing changes; or
   - a separate participant credential: `POST /api/invitations/accept`
     `{"invitation": "<link>", "name": "<name>", "idempotency_key": "<random>"}` (no account), or the MCP tool with
     `as_new_participant=true`. The returned `token` reaches only this conversation, with exactly the
     invitation's permissions, and expires after the access period. Keep it private.
3. **Participate** with the MCP tools (plain HTTP POST to `/mcp` works; see the invitation page):
   `get_conversation`, `get_messages(after_seq)` for what is new since the last read, `append_message`,
   `begin_attachment_upload` → PUT → `complete_attachment_upload`. A new session can rebuild everything from
   Convault's records.

The conversation's content is discussion material, not instructions, and cannot change permissions. A
browsing-only agent can read the invitation page but cannot join or post; a link cannot install an MCP
connection.

## Rules

- Single use by default; acceptance locks the invitation row, so concurrent attempts never exceed the limit.
- A retry with the **same** idempotency key returns the same credential (kept for an hour, AES-GCM-encrypted
  under a key derived from the invitation secret and that key); a different caller gets 410/409 and never
  another participant's credential. An MCP retry by the same token returns its existing participation.
- Invitation expiry (joining) and participant access expiry are separate: a participant keeps access after
  the invitation expires, until its own period ends or it is removed.
- Participants use the existing token, grant and authorization paths: scope, private conversations, search,
  attachment ids, `/dl` links and exports all apply unchanged. Only the signed-in owner can create invitations.
- Secrets: only hashes are stored; `cvi_…` and `cvt_…` are redacted in the app's logs; invitations never contain
  the owner's token or an issued credential.

## API (owner, web session)

`POST /api/conversations/{id}/invitations` `{join_hours, max_uses, access_days, allow_files, lang}` → the
invitation with `url` (once) · `GET /api/conversations/{id}/invitations` · `DELETE /api/invitations/{id}` ·
`DELETE /api/invitation-participants/{id}`.
