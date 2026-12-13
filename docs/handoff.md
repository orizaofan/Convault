# 授权给智能体 (cross-agent handoff)

Hand one conversation to another agent: grant it to that agent's existing token, then give the
agent the load instruction. Typical flow: a Recorder agent (e.g. Grok) collected material into a
new conversation; a reading agent (Codex, Claude) should now load it into its own workspace.

This is web-admin functionality only. It does not create tokens, start an agent, or send anything
to an external service.

## Steps (web)

1. Open the conversation → **导出 / 智能体** → section **授权给智能体**.
2. **令牌**: pick an existing token. The card shows its name, permissions, expiry, and whether it
   can already reach this conversation (and how many conversations it has).
3. **授权给智能体** → the confirmation names the conversation (title and ID) and the token, and
   repeats that permissions, expiry and the token's other conversations stay unchanged →
   **确认授权**.
4. **复制加载指令** (shown after the grant, and always in the section below) copies the instruction for
   the agent: it contains the exact conversation ID, tells the agent to download and verify a
   separate workspace and then wait for your task. It never contains passwords, tokens or download
   links; the page refuses to copy text that looks like one. If the browser refuses the clipboard, the panel
   says that access was granted but copying failed; the message stays until the next attempt, and
   复制加载指令 can be retried (it never repeats the grant), or the text selected by hand.
   In the confirmation, Escape cancels and returns focus to the button that opened it.
5. **取消此会话的授权** (same card, for a token that has the conversation) withdraws only this
   conversation. From the token's next request it can no longer search, read or export it, and the
   download links it was issued for this conversation stop working. The token stays valid for its
   other conversations.

## Which tokens qualify

| token | offered as | what to do |
|---|---|---|
| active, scoped, holds `read` plus at least one useful capability (`export`, `execute_work`, `append_messages`, or `manage_work`) | 授权给智能体 | grant (if it holds write permissions, the confirmation names every write permission it will have in this conversation) |
| already has this conversation (`explicit`, `all_but_private`, `legacy`, or shared `space`) | 已可访问 | 取消此会话的授权 if it is an `explicit` grant |
| legacy all-conversations token | 旧版令牌 · 已可访问（非私密） | nothing: it is never converted and cannot be granted a 私密 conversation; replace it in settings if you want it narrowed |
| shared project space agent | 当前空间的全部会话 | managed at the space level (**空间设置 → 空间中的智能体**; per-conversation token grants in a shared space are owner-only for legacy scoped tokens) |
| lacks `read` (or has `read` alone without export/work/append) | 不可授权 | create a token with the needed permissions (permissions cannot be edited) |
| expired | 不可授权 | extend its expiry or create a new token |
| revoked | not listed; the API refuses | — |

Incompatible tokens are explained with a link to 设置 › 智能体访问令牌; nothing about them changes.

## Guarantees

- Granting inserts exactly one row (token, this conversation). Name, credential, permissions,
  expiry, revocation state and every other conversation of the token are left as they are.
- Scope changes to one token are serialized (the token row is locked). Two grants at the same time
  both land. The settings editor (编辑范围) sends the list it started from and the server applies only
  that editor's own additions and removals, so a grant made in the meantime is not overwritten.
- All endpoints require the web session with CSRF protection and same-origin checks. Bearer tokens,
  including Recorder tokens and the token being granted, get HTTP 403; anonymous requests 401. MCP
  has no tool to manage grants, tokens or settings.

## API (web session only)

| method | path | effect |
|---|---|---|
| `GET` | `/api/conversations/{conversation_id}/agent-access` | tokens (not revoked) with `has_access`, `via` (`explicit` / `all_but_private` / `legacy` / null), `grantable`, `removable`, `issue`, `issue_text`; the conversation's `private` |
| `PUT` | `/api/tokens/{token_id}/conversations/{conversation_id}` | grant (idempotent: `granted` / `already_had_access`); 409 `{code, message}` if the token does not qualify |
| `DELETE` | `/api/tokens/{token_id}/conversations/{conversation_id}` | withdraw this conversation only (idempotent: `removed`) |
| `PUT` | `/api/tokens/{token_id}/conversations` | existing full-list editor (explicit grants); optional `base_conversation_ids` enables the merge described above |
| `PUT` | `/api/tokens/{token_id}/scope-mode` | `{all_but_private}`: switch between every non-private conversation and only the explicit grants |
| `PUT` | `/api/conversations/{conversation_id}/private` | `{private, withdraw_token_ids}`: mark 私密 (or not), withdrawing the chosen explicit grants |

Issue codes: `revoked`, `expired`, `legacy`, `missing_read_export`. (`has_write` was removed on
2026-11-10: write-capable tokens are granted after a confirmation naming their write permissions. A
broad token reaches a non-private conversation without a grant; only an explicit grant is removable.)

## Agent side

The reading agent needs a Convault MCP connection configured with its own token (see
[mcp.md](mcp.md)); nothing in its configuration changes when you grant a conversation. The grant
applies to its next request, also on an open connection. With the conversation ID from the
instruction it can `search_content(query, conversation_id=…)`, `get_conversation`,
`prepare_conversation_export` and verify the workspace with `convault_workspace.py`.
