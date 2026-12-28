# Search (搜索)

One search service answers the web page (`#/search`, `GET /api/search`) and the MCP tool
`search_content`. Both apply the same scope and default matching rules.

## What is searched

| result type | field | timestamp (shown, sorted, and used by the date filter) |
|---|---|---|
| `conversation` (会话名称) | conversation title | conversation `created_at` |
| `description` (会话说明) | conversation description | `description_updated_at` (else the conversation's `created_at`) |
| `message` (消息) | message text | message `created_at` (when it was stored) |
| `attachment` (附件) | original attachment filename | `created_at` of the message the file was sent with |
| `content` (文件内容) | text extracted from the file / OCR, for files the user indexed ([content-index.md](content-index.md)) | `created_at` of the message the file was sent with |

Files nobody indexed are not searched by content. Embeddings and generated answers are not part of
Convault. Unsent (staged) and deleted attachments, deleted conversations, and conversations outside
the caller's scope never match.

A `content` result is one file. If the file-content part of a search exceeds the statement
timeout (rare 1–2 character terms on a large index), the other types are still returned and the
response says `incomplete: {content: "timeout", message}`; measurements in
[content-index.md](content-index.md#search-performance). Every term must occur in the same chunk: one PDF page, one image,
or a ~2,000-character segment (200 characters overlap) of a DOCX/TXT/Markdown file. The excerpt
comes from the first matching chunk; `page` is its PDF page (null for files without pages),
`matching_pages` all matching pages (up to 20), `match_count` the matching chunks, `method` `text`
or `ocr`. Extracted text is stored with line breaks joined (no space between Chinese characters,
one space otherwise), so a Chinese phrase broken across lines is found.

## Adoption records in the web app

Signed-in members can select 采用记录 (`#/search?q=发布&adopted=1`, API parameter
`adopted_only=true`). This restricts results to synthesis messages with a recorded confirmation.
All terms must match the current message text or all must match the task title. Date filters,
ordering and pagination still use the message delivery timestamp. The confirmation time and
reviewer appear separately. Ordinary searches also label matching synthesis messages, including
drafts and corrections.

The MCP tool `search_content` takes the same `adopted_only=true` and labels the same results with
`conclusion` (`state`, `title`, `by`, `at`, and `newer_message_id` when a later delivery replaced it), within the
conversations the token may read. Only `adopted` and `recorded` are in force. The HTTP API still
refuses `adopted_only` for tokens. Only multi-agent results a member confirmed count as adopted.

Expanding a result calls `GET /api/messages/{mid}/conclusion` within the active workspace.
It links to accessible sources from that round and any newer successful synthesis. Links open
the current messages. They cannot recover deleted content or restore pre-edit text. Looking
up a conclusion neither confirms a result nor marks task deliveries as seen.

## Matching rules

- The query (1–200 characters) is split into **terms** at whitespace (including the full-width
  space). Text in `"double quotes"` or `“Chinese quotes”` is a single term that keeps its spaces.
  At most 8 distinct terms.
- **Every term must occur in the same field** (AND). A message matches `季度 报告` only if its text
  contains both 季度 and 报告; a conversation title containing one and its description the other
  matches neither.
- Each term is a **literal substring**, compared **case-insensitively** (PostgreSQL `ILIKE` under the
  database's UTF-8 locale): `convault` matches `Convault发布`, `REPORT` matches `report`, `äö` matches
  `ÄÖ`.
- **Chinese**: no word segmentation is needed or done. A term matches wherever its characters appear
  consecutively: `合` and `合同` both match `采购合同草案`; `合草` does not. Mixed text such as
  `Convault发布` is one ordinary string.
- **Folding** (2026-11-11): stored text and the query are folded character by character with one table
  (`app/services/fold_table.py`, generated from OpenCC's TSCharacters; SQL `cv_fold()`, migration 0021):
  full-width forms and the ideographic space → half-width (`ＡＢＣ１` ~ `abc1`, `，` ~ `,`), Traditional →
  Simplified, single characters (`資料庫` ~ `资料库`). Mixtures match in both directions: stored `ＡＢＣ123`
  is found by `ABC123`, `ＡＢＣ１２３` or `ａBc12３`; `資料库` by `资料庫`.
  - Each searchable text has a generated folded copy with its own trigram index (`title_fold`,
    `description_fold`, `messages.text_fold`, `attachments.name_fold`, `attachment_text_chunks.text_fold`);
    the original text is unchanged. The fold maps one character to one character, so excerpts are taken
    from the original at the same position and highlight the stored characters.
  - The same folding applies to the conversation filter (sidebar, 快速跳转: `GET /api/conversations?q=`),
    the task filter (`GET /api/work-items?q=`) and 快速跳转's local filtering (`frontend/src/fold.ts`,
    generated from the same table; a test keeps them equal).
  - Character-level, not phrase-level: a Traditional character with several Simplified forms folds to
    OpenCC's first one, so rare one-to-many characters can match a little more than intended. No fuzzy,
    pinyin or semantic matching.
- Not done: stemming, synonyms, pinyin, accent folding (`e` ≠ `é`).
- `%`, `_` and `\` are ordinary characters: `100%` finds "100%", `完成_率` finds "完成_率" (and not
  "完成a率"). Queries are always sent as bound parameters.
- Order: newest first by the timestamp above; ties by type (conversation, description, message,
  attachment), then id. Pages hold 20 results (`limit` 1–50).

## Filters

- **范围 / `conversation_id`**: all conversations the caller may read, or one conversation. Inside one
  conversation, an archived conversation is always searched.
- **类型 / `types`**: any subset of `conversation, description, message, attachment, content` (default all).
- **日期 / `date_from`, `date_to`**: filter on the timestamp above. API values are ISO 8601: a date
  (`2026-11-03`) means that whole UTC day, `date_to` inclusive; a datetime with an offset is exact
  (`date_from` inclusive, `date_to` exclusive); a datetime without offset is UTC. The web page sends
  the user's **local** calendar days as explicit instants.
- **包含已归档会话 / `include_archived`**: archived conversations are skipped unless set.

## Results

Each result has `type`, `conversation_id`, `conversation_title`, `conversation_archived`,
`timestamp`, `web_url`, and an `excerpt` (at most ~160 characters around the first match, whitespace
collapsed, with `truncated_before` / `truncated_after`). Messages add `message_id` and `message_seq`;
attachments add `attachment_id`, `filename` (the original name), `size_bytes` and the source
`message_id` / `message_seq`, so duplicate filenames stay distinguishable. The web API also returns
`excerpt_parts` (`[text, is_match]` pairs); the page renders them as text with `<mark>`, never as
HTML, so stored `<script>` or `<b>` is shown literally.

`web_url` opens the source in the web app, which needs the user's login (it carries no credential):

| type | URL | opens |
|---|---|---|
| conversation | `#/c/<id>` | the conversation |
| description | `#/c/<id>/description` | the conversation with 会话说明 expanded and highlighted |
| message | `#/c/<id>/m/<seq>` | the conversation scrolled to the message (older history is loaded as needed, like 文件 › 定位消息) |
| attachment, content | `#/c/<id>/m/<seq>/a/<attachment_id>` | the same, with that file highlighted |

Pagination: `next_cursor` (present while `has_more`). A cursor records only the position after the
last result plus a digest of the query and filters; reusing it with a different query is refused.
It grants nothing: every page is evaluated against the caller's access at that moment.

## Authorization

- Web: the logged-in user. HTTP/MCP tokens: the **read** permission (export is not required). A
  token without read (a write-only Recorder) gets a permission error; it cannot read through search.
- The token's conversation scope is part of every SQL query, applied before ranking, excerpts,
  `has_more` and cursors. Conversations outside the scope give no results; naming one with
  `conversation_id` answers "not found", exactly like a nonexistent id.
- Token, scope, permissions, expiry and revocation are re-read on every request, including requests
  that continue an earlier cursor. Nothing is cached server-side; the browser keeps recent result
  lists only in memory of the open tab (to restore the list when going back from a result).
- Opening a result re-checks access (web: the conversation API; MCP: `get_messages`,
  `get_attachment`, `get_conversation`).

## The page

Search entries: 🔍 in the sidebar header (also on the phone's list view), "在消息、文件和会话说明中
搜索「…」" under the sidebar's title filter, and 搜索 in a conversation's header (preselects 仅当前
会话). The page keeps its state in the URL (`#/search?q=…&c=…&types=…&from=…&to=…&arch=1`), so the
browser's Back from a result restores the query, filters, loaded pages and scroll position, and puts
keyboard focus back on the result that was opened. **跳到搜索结果** (next to the box, one Tab from it, or ↓ at
the end of the text) moves focus to the first result, so Enter opens it without passing the filters.
Results never take the focus by themselves: typing, including an IME composition, continues while
they update. Typing
searches after a short pause; nothing is sent while an IME composition is in progress, and a
response for an older query never replaces the results of a newer one. On a phone or a window lower than 560 px the
whole page scrolls (filters first, then results) instead of a small results box.

## Indexes and performance

Migration `0007` (run by the migration role) creates the `pg_trgm` extension and:

- GIN trigram indexes on `messages.text`, `attachments.original_name`, `conversations.title`,
  `conversations.description` (used by `ILIKE` for terms of **3 or more characters**, Chinese
  included; verified with `show_trgm` on the deployed PostgreSQL 17 / Alpine build, locale
  `en_US.utf8`, libc provider);
- B-tree indexes `messages(created_at, id)` and `conversations(created_at, id)` for newest-first scans.

Trigrams cannot serve 1–2 character terms, which matter in Chinese. For those the planner walks the
time index backwards and stops after one page of matches, which is fast when the term is common.
A rare or absent short term reads every candidate row (a parallel sequential scan). Every search
runs with a 5 s `statement_timeout`; on timeout the user is asked to use a longer term or narrow the
scope. Responses are bounded: ≤ 50 results of ≤ ~300 characters each.

Measured on 2026-11-03 against a synthetic dataset in a PostgreSQL 17 Alpine test container: 1,000 conversations (100 archived), 200,000
messages (mixed Chinese/English, average 127 characters, 74 MB table, trigram index 86 MB), 40,000
attachments with heavily duplicated names. Whole service call (all four result types, first page),
median of 5 warm runs:

| query | all conversations | token with 10 conversations | plan (messages) |
|---|---|---|---|
| `会` (1 char, common) | 16–22 ms | 13 ms | time index, stops early |
| `合同` (2 chars, common) | 18–21 ms | 15 ms | time index, stops early |
| `罕见` (2 chars, 5 rows) | 320 ms | 21 ms | parallel seq scan |
| `龘` (1 char, no match) | 360 ms | 26 ms | parallel seq scan (worst case) |
| `会议纪要` (4 chars) | 63 ms | 31 ms | trigram bitmap |
| `独一无二的检索标记` (rare, long) | 21 ms | 21 ms | trigram bitmap |
| `convault` / `v1.2` / `zzqx` | 12–24 ms | 16–20 ms | trigram bitmap |
| `季度 报告` (two terms) | 43 ms | 21 ms | trigram bitmap |
| next page (cursor) | 11–59 ms | 10–38 ms | same plans |

The worst case grows roughly linearly with stored message text (≈ 1.8 ms per 1,000 messages of this
size here), so the 5 s limit would be reached for a rare 1–2 character term at a few million
messages; longer terms, a type filter or a conversation scope avoid it. These historical measurements cover a synthetic dataset and do not establish capacity under concurrent load.

Select **In force only** within Adoptions or pass `current_only=true` to MCP
`search_content` or signed-in Web search. This matches the result text or task title and
returns only `adopted` and `recorded` results. It takes precedence over `adopted_only`,
which still includes changed and superseded decisions. Start a new cursor when switching modes.
