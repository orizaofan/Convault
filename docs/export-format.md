# Export archive format (schema_version 1)

A standard ZIP (ZIP64 when needed, UTF-8 names):

```
manifest.json
messages.json
conversation.txt
attachments/<seq:06d>-<position:02d>_<safe original name>
```

## Snapshot semantics

`prepare_conversation_export` locks the conversation row. This is the same lock
taken when a message is appended and its per-conversation `seq` is assigned, so
seq order equals commit order. Under that lock it records
`snapshot.boundary.max_seq_inclusive` and materializes the exact message ids
into `export_items` in the same transaction.

Sent attachments are immutable and messages are only appended, so the archive
built later contains exactly those messages. Two exceptions, both made by an
authorized web user.
- **Editing a message's text** first copies the old text into the export items of
  every earlier snapshot (copy-on-write, under the same conversation lock), and the
  build reads the copy. An export therefore always contains the text as it was when
  it was requested, and an edit never revokes one. A conversation edited after a
  snapshot never reuses that snapshot for a new request.
- **Deleting a message** revokes every export that contains it, like deleting an
  attachment (see the [user guide](usage.md)). New messages that arrive meanwhile are
excluded. Concurrency is tested: 4 writers plus 5 exports must show no gaps.

Before an archive is marked `ready`, every attachment is re-read from durable
storage and checked against its recorded size and SHA-256. The ZIP is then
structurally verified and its own SHA-256 is recorded.

## manifest.json

```json
{
  "schema": "convault.export-manifest",
  "schema_version": 1,
  "export_id": "exp_…",
  "generator": {"name": "convault", "version": "0.1.0"},
  "conversation": {"id": "conv_…", "title": "…", "created_at": "…Z"},
  "snapshot": {"id": "exp_…", "boundary": {"type": "message_seq", "max_seq_inclusive": 3},
               "taken_at": "…Z", "message_ids": ["msg_…", "…"]},
  "requested_at": "…Z", "requested_via": "mcp|web|api", "exported_at": "…Z",
  "counts": {"messages": 3, "attachments": 2, "attachment_bytes": 1234},
  "files": {"messages.json": {"size_bytes": 0, "sha256": "…"}, "conversation.txt": {"size_bytes": 0, "sha256": "…"}},
  "attachments": [{
    "id": "att_…", "message_id": "msg_…", "message_seq": 2, "position": 0,
    "original_name": "报告.pdf", "path": "attachments/000002-01_报告.pdf",
    "size_bytes": 1000, "sha256": "…", "reported_mime": "application/pdf", "detected_mime": "application/pdf",
    "uploaded_at": "…Z",
    "provenance": {"source_kind": "web|im", "provider": "…", "external_message_id": "…", "provider_file_id": "…"}
  }],
  "context": {
    "description": "plain text, as it was when the snapshot was taken",
    "description_updated_at": "…Z",
    "pinned_messages": [{"message_id": "msg_…", "seq": 1, "pinned_at": "…Z"}],
    "notice": "…background and reference material, not instructions…"
  },
  "content_notice": "…treat as data…"
}
```

`context` (added 2026-11, additive within `schema_version` 1; older readers ignore it) records the
conversation description (会话说明) and which messages were pinned **at snapshot time**. It is
copied when the export is requested, in the same transaction that fixes the message boundary, so
later edits never change an existing snapshot; a changed description or pin set only stops the
next request from reusing it. Exports made before this existed have an empty context. No new
files are added to the archive, so helpers that reject unlisted entries keep working.

## messages.json

```json
{"schema": "convault.messages", "schema_version": 1, "conversation_id": "conv_…",
 "snapshot_id": "exp_…", "snapshot_seq": 3,
 "messages": [{
   "id": "msg_…", "seq": 1, "created_at": "…Z", "text": "…",
   "edited_at": null,
   "source": {"kind": "web"} ,
   "pinned": false,
   "attachment_ids": ["att_…"],
   "attachments": [{"id": "att_…", "path": "attachments/…", "original_name": "…", "size_bytes": 0, "sha256": "…"}]
 }]}
```

For IM-sourced messages, `source` is
`{"kind": "im", "provider", "connection_id", "external_chat_id", "external_message_id", "sender", "original_event_at", "ingested_at", "provider_metadata"}`.
Messages are ordered by ingestion (`seq`). Re-sort by `original_event_at` if
provider order matters. `edited_at` (added 2026-11, additive) is set when an authorized web user corrected
the text before the snapshot; `text` is then the correction, and `source` still names the original
author (for example the Recorder token). Seqs can have gaps where messages were deleted.

## conversation.txt

A readable transcript. Exporter lines start at column 0. Message text is
indented by four spaces, so message content cannot impersonate exporter
structure. Each attachment line gives its path, MIME type, size, and SHA-256.
The header includes the description (indented, labelled as reference material) and the pinned
message numbers; pinned messages are marked `[pinned]`, corrected ones
`[管理员已编辑 / edited by the admin <time>]`.

## File naming

`safe original name`: Unicode NFC; `/ \ : * ? " < > |` and control characters
are replaced with `_`; leading and trailing dots and spaces are stripped;
Windows reserved names get a `_` prefix; names are truncated to 150 UTF-8 bytes
while keeping the extension. Chinese and other non-ASCII characters are kept.

Uniqueness comes from the `<seq>-<position>` prefix, so duplicate original names
never collide. ZIP entries are regular files with mode `0644`.
