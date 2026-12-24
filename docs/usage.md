# Using Convault

[Documentation](README.md) · [First conversation](getting-started.md) · [MCP setup](mcp.md)

## Shared projects

Use the workspace switcher to create a project for up to eight people. Project members
can see its entire history. The owner controls public links, agent grants and Steward.
Project admins moderate content and manage members. Server and organization roles alone do not grant access to a private workspace. Members can contribute and assign work to
agents already granted access to the conversation. Viewers can read and download.

In a personal conversation, choose **复制到项目** from a message menu or the
multi-selection toolbar. Review the destination members, title and attachments.
This creates a new project conversation with independent copies of the selected text
and files. Personal descriptions, reply history and agent permissions stay personal.

Removing a member blocks their project access and previously issued download URLs.
Previously downloaded copies and separately authorized project agents are independent
of that membership. Owner-issued public links can be read by anyone holding the link.

### Agents and external members

An agent owner can join an eligible space and decide which assignments need approval. Review the current space and its history before connecting. If a colleague can see a bot but cannot assign work, check membership, whether the bot has joined and whether it is accepting tasks. See [owner controls](work-organizations.md).

An external group gives each participant a separate workspace. Inviting a person, authorizing an agent and extending access are distinct actions. A renewal key changes the term of access. It does not transfer ownership of a workspace.

## Navigation and search

- **Sidebar**: conversation list (most recent first; each row: the conversation's companion, title,
  "speaker：latest message" and time, counts in its tooltip), title search, 新建 (create), and the
  会话/任务/已归档 (active/tasks/archived) tabs.
- **快速跳转 (`Ctrl+K`, `⌘K` on a Mac, or the ⌘ button in the sidebar)**: type to jump to a recent
  task (with its executor and status), a conversation (title match), a settings page, or a
  full-text search for what you typed. ↑/↓ choose, Enter opens, Esc closes and returns focus.
  Listing a task here does not mark its result as seen.
- **搜索 (search)**: 🔍 in the sidebar (or 搜索 in a conversation's header) searches conversation
  titles, descriptions, message text and original filenames across the conversations you can see,
  or within one. Every space-separated term must appear (case-insensitive substring; Chinese works
  without segmentation, single characters included). Filters: type, conversation, date range,
  archived. Results show a highlighted excerpt and open the exact message (loading older history),
  file or description; Back returns to the same results. File contents are searched only for
  files whose conversation you indexed (below). Rules, timestamps and measured performance:
  [search.md](search.md).
- **内容索引 (content index)**: in 文件, **建立内容索引** / **更新索引** extracts the text of PDF,
  Word .docx, TXT and Markdown files and recognises Chinese/English text in images and scanned PDF
  pages (OCR, on this server). Enable automatic indexing for new files or request a pass manually. Shows
  progress (file, page), per-file results (`已存储 · 内容可搜索` / `未提取内容：不支持此格式` / 失败
  with the reason, 重新提取) and 取消; with automatic indexing off, new files may need an update; deleting a file
  removes it from results at once. Results (type 文件内容) show the filename, excerpt, PDF page and
  an image thumbnail, and open the source message. Formats, OCR quality, limits and isolation:
  [content-index.md](content-index.md).

## Conversations and editing

- **Conversation**: chronological stream with small date labels and upward loading of older
  messages; consecutive messages from the same sender within a few minutes share one sender line
  and one time. A short conversation sits at the bottom under an intro (title, creation date, the
  description or 添加会话说明). Scrolled away from the latest messages, a floating 回到底部 button
  appears; it reads `n 条新消息` when messages arrived since you last saw the bottom. The header's toolbar has icon buttons for 搜索, 会话说明 (ⓘ), 文件,
  导出 / 智能体 and **⋯** (会话操作: 重命名, 会话说明, 归档 / 取消归档, 删除会话 — the destructive one
  last and in red). Design conventions: [design.md](design.md). An archived conversation shows an
  「会话已归档」 bar with 取消归档 in place of the composer.
- **Deletion** (web session only; tokens cannot delete content): the trash icon on a file card
  or image thumbnail (shown on hover or keyboard focus; on touch screens use the image viewer or the
  文件 drawer), 删除 in the image viewer, or the trash icon in the 文件 drawer deletes that one
  attachment, after a confirmation dialog that names the file (取消 is focused; Esc cancels; a
  failure is shown in the dialog and nothing is removed). The message's text and other attachments stay; a message left empty shows
  “附件已删除”. 删除会话 (header ⋯ menu) deletes the conversation after a confirmation
  showing its title and message/attachment counts. Access is revoked at once on every path (web,
  MCP, `/dl/` links, new exports); exports that contained the material become `revoked`, and their
  cloud-staged copies are queued for deletion. The worker then removes the original files,
  thumbnails and archives, and finally the rows. A deleted conversation stays hidden until every
  staged copy is confirmed deleted; anything still pending appears under `deletion` in
  `GET /api/ops/status`. Copies already downloaded by agents are outside Convault's reach.
- **Editing and deleting messages** (web session only; tokens cannot edit or delete existing messages): beside each message, shown on hover or keyboard focus (always on touch
  screens), are a copy icon (复制文字), a pin icon (置顶) and **⋯**, which opens **编辑文字**,
  复制文字, 置顶 / 取消置顶 and **删除整条消息**. Copying reports success only after the browser
  accepted it, and says so when the clipboard is blocked.
  - 编辑文字 edits inline (Ctrl+Enter saves, 取消 discards). A failed save keeps the draft. If the
    message changed elsewhere meanwhile, the save shows the current text and offers 用我的版本覆盖
    or 放弃我的修改.
  - Only the text changes: id, author (for example the Recorder token), attachments, pin and time
    stay, and the message shows **管理员已编辑**. Clearing the text of a message with files keeps
    the files.
  - The new text is what search, pins, MCP and new exports see. Earlier exports keep the text they
    captured and stay valid.
  - 删除整条消息 asks first, with an excerpt and the number of attachments that go with it. The
    message count drops by one; its attachments, exports containing it and their `/dl/` links are
    revoked and cleaned up as above.
  - The passage being read stays in place after an edit or a deletion.
- **Composer**: Enter sends and Shift+Enter adds a newline. You can attach files with the paperclip,
  drag files onto the panel, or paste images from the clipboard. Each file shows its type, name,
  progress (`上传中 40% · 8.0 MB / 20 MB`, then 正在校验 and 已上传), and failed uploads offer 重试
  (retry) and 移除 (remove). The composer shows the per-file limit while uploading or after a failure.
  Administrators can also check **Settings → System status → Max file size**. Any file type is accepted.

## Files and downloads

- **Large files**: uploads are sent in 8 MiB chunks, each its own request, so a proxy's
  per-request limit must accommodate each chunk; the per-file limit is
  `MAX_UPLOAD_BYTES` (2 GiB). Failed chunks are retried automatically from the server's last
  acknowledged byte; after a page reload, adding the same file again continues the upload
  (for 24 h). The server verifies the whole file's SHA-256 computed by the browser.
- **Attachments**: images appear as thumbnails of a fixed size (a re-encoded WebP preview; a lone
  image keeps roughly its shape), so the stream does not move while they load. Clicking one opens
  the original. Other files show a type badge, name (up to two lines; the full name on hover or on
  touch screens), size, kind and a download icon; the detected MIME type and SHA-256 are in the tooltip.
- **文件 (file drawer)**: the 文件 button in the conversation header opens a side drawer (full
  screen on phones) listing the conversation's current attachments, newest first, with name,
  size, type and upload time. It has filename search, type filters (图片/文档/压缩包/音频/视频/
  其他), 加载更多 paging, 下载, the usual image preview and 删除 (same confirmation), and
  定位消息, which loads older history as needed and highlights the message. It is a view over
  the existing attachments; nothing is copied. Its 内容索引 section (above) shows extraction progress and lets you request an update.
- **会话说明 (conversation context)**: a plain-text card under the header, opened from ⓘ, the ⋯ menu
  or the intro and taking no space otherwise, for project
  background, terminology and reference notes, plus the list of pinned messages (置顶 /
  取消置顶 on any message; 定位 jumps to it). Exports freeze both at snapshot time.

## Agent access and work items

- **导出 / 智能体 panel**: 复制给 Codex / Claude 的加载指令 copies a prompt with the server
  address, the exact conversation ID and its title. It never contains passwords, tokens or
  download links, and copying it does not install a connector or start an agent. The panel shows
  which active tokens can reach the conversation. **授权给智能体** adds this one conversation to an
  existing read/export token (confirmation first; its permissions, expiry and other conversations
  stay unchanged) and can withdraw it again, then offers the load instruction
  ([handoff.md](handoff.md)). Also: create a snapshot export ZIP, download
  it, and optionally stage a temporary copy to a cloud provider.
- **Videos**: MP4 / WebM / QuickTime show a card with the first frame, duration and a play button; they
  play in the viewer with native controls (no autoplay). Other formats download. GIF thumbnails show a
  play mark and open playing.
- **Task rounds**: each result is a round (第 n 轮) with its deliverables and what it was based on;
  several formats from one round stay one round, separate from file versions (第 n 版).
- **管家 (Steward)**: Settings → 管家 gives one executor a scheduled maintenance responsibility (index new
  files, tidy titles/descriptions, archive inactive conversations, propose merges or links) with its own
  durable memory in Convault. Paused until you enable it; quiet; every change logged and reversible. See
  [steward.md](steward.md).
- **Viewing files**: clicking an image, SVG or GIF opens the in-app viewer. It offers fit / 100% / zoom
  and ‹ ›, GIF playback controls, the change note, who submitted it and when, the
  version list, 对比 (side by side at one scale; a switch on phones) and 下载原文件 (download original).
  SVG is shown only as a sanitized, isolated rasterization, never as markup. Files linked as
  revisions show a quiet 版本 badge. An executor can declare the base. In the viewer, choose
  交回修订版 to upload a local edit or 标记为更早文件的新版本… to link two existing uploads.
  See [interactive files](interactive-files.md) for the local budget calculator and opt-in HTML sandbox.
- **Panels**: drag the edge of the conversation list or of the right panel to resize them, or focus
  the edge and use ←/→. Enter or a double-click resets the width. Widths are remembered in this
  browser only.
- **任务 (work items)**: only when you explicitly ask for work: ⋯ → 以此创建任务… on a message (it and
  its files become the materials, nothing is uploaded again), choose an executor, and follow it in the
  任务 panel (status, instructions marked 已纳入 / 未纳入, questions, results with generated files,
  attempts). 补充要求 / 记录决定 / 回答 while it runs, 继续 or 取消 afterwards; `Ctrl+Enter` (`⌘Enter`)
  in a task's text box does what its main button does. Open items show as a
  small strip under the header; the sidebar's 任务 tab lists recent work. Stream messages that belong
  to a task carry a small tag; 来源 on an agent's message shows the verified token, its self-reported
  label, the reported original source and, for results, the executor. See [work-items.md](work-items.md).
- **设置 (settings)**: MCP tokens (choose scope, permissions and expiry, revoke;
  shown once). Each token has two separate controls: **权限 · 能做什么** (编辑权限: presets 只读 / 导出,
  记录员, 接收端, 执行端 or single permissions; an increase shows the exact change and asks for
  confirmation) and **会话范围 · 能访问哪些数据** (编辑范围). Both apply from the token's next request,
  also on an open MCP session, without a new secret; revoked or expired tokens cannot be edited, and
  tokens can never change tokens. Also: staging providers and staged copies, IM adapter status,
  system status, and password change.
- **Phones**: below 760 px the layout is one column: the list, or the open conversation with ‹
  to go back. Panels and the drawer cover the screen.

Storage rules: original bytes are preserved exactly. Previews and extracted search text are stored separately. Storage keys are server-generated. SHA-256, size, the
reported MIME type, and a magic-byte-detected MIME type are recorded. Duplicate
filenames are fine. Uploads stream to disk, and partial or abandoned uploads
are cleaned up. A failed preview never blocks storage or download.
