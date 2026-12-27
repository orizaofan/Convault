# Interface design

Convault is a simple IM-style tool for conversations, files and images. Its look takes macOS
Messages and Notes as references — thoughtful typography, proportions, materials and interaction —
without imitating macOS chrome, and it must look as good on Windows. This note records the
conventions the frontend follows (`frontend/src/styles.css`, `components/`); new screens should
reuse them rather than add styles.

## Visual language

- **Materials**: a softly tinted sidebar (`--sidebar` #f2f2f5 light, #141416 dark) beside a crisp
  canvas (`--canvas` #ffffff light, #1c1c1e dark); inspectors (file drawer, agent panel, work panel)
  on a clean canvas surface; settings in a focused full-window layout with macOS System Settings
  category icons and white Inset Grouped Lists (`.settings-group` / `.settings-row`) on `--sidebar`.
  Depth comes from hairline-plus-soft shadows (`--card`, `--raised`, `--pop`) with subtle top-edge
  specular highlights in dark mode. Floating chrome (conversation header, title capsule, inspector
  headers, menus, dialogs, Command Palette, toasts) uses progressive frosted-glass vibrancy
  (`backdrop-filter: saturate(180%) blur(20px)`), falling back cleanly under
  `prefers-reduced-transparency: reduce`. Agent characters may use gradients and subtle motion (see
  **Characters**).
- **Colour**: one blue accent for compact controls (`--accent` #0066cc light, #0a64c9 dark); reading
  surfaces stay quiet: your messages sit in crisp cool-neutral elevated bubbles (`--you` #f1f3f6 /
  `--you-text` #111318 light; #23242a with #f4f4f6 in dark mode) with hairline borders, others sit on the canvas. Companion colours are separate from the accent and never encode
  status (see **Characters**). Secondary text `--muted` #6e6e73 (5.1:1 on white, 4.5:1 on the
  sidebar); separators `--separator` used sparingly. Selection in lists is a restrained grey
  (`--selected`), not the accent.
- **Type**: system UI fonts first (San Francisco via `-apple-system`, Segoe UI Variable / Segoe UI
  on Windows), then the platform's Chinese face (PingFang SC, Microsoft YaHei UI, Noto Sans CJK on
  Linux). 15px base; message text 16px / 1.65; sender names 14.5px semibold; conversation title
  18px semibold; meta 12–13px. Comfortable at 100% zoom; never scaled with CSS zoom or transforms.
  Small type has two sizes: `--t-fact` 12px for times, counts, states and labels (tabular digits), and
  `--t-note` 13px for previews, notes and file details, 1.6 line height where they wrap. Nothing below
  12px except the 7–8.5px extension label on file icons and the dense trace charts.
- **Shapes**: 8px controls, 12px cards, 16px attachment cards and lone images, 18px message
  bubbles, round avatars, attach and send buttons. Shortcut hints use `<kbd>` (12px).
- **Icons**: inline line icons (`components/Icon.tsx`, 1.6 stroke, no package), quiet grey in
  toolbars. An icon-only control always has an `aria-label` and a `title`.
- **File icons** (`components/FileBadge.tsx`): a small document — page with folded corner, a glyph
  for the kind (lines, grid, chart, zipper, picture, waveform, play) and the file's own extension
  (MP4, PDF, DOCX) — instead of coloured category tiles.

## Sidebar, 新建会话 and the account

- **新建会话** is a full-width row under the brand (round accent ＋ and text), as in the Claude app; on
  phones it is a round accent ＋ in the header beside 搜索, to keep the list compact. The
  same page (`#/new`, `#/new?title=…`) is reached from the empty page's button, a conversation's ⋯
  menu (first item, so phones need not go back to the list) and 快速跳转 (新建会话「typed text」, after
  the matches and before search). One name field; Enter creates and opens the conversation with the
  message box focused; Escape or 取消 return to the page it came from.
- **Account**: the footer is one row (initial, user name, ⋯). Its menu opens above it
  with 设置与智能体接入, 账户与密码 and, after a divider, 退出登录. Signing out asks first only when a draft
  or an upload would be lost, and ends only this browser's session. 管家：有整理待处理 is the row's quiet
  second line; 管家有 n 件事需要你决定 stays a link above it.

## The conversation

- **Voice** (`look.css`): reading surfaces stay crisp and calm. Your messages sit in clean cool-neutral
  elevated bubbles; agents write directly on the page under their name; an unanswered question is the only raised
  card, with a solid brand-orange reply button. Brand orange (`--ember`) is reserved exclusively for what waits for the
  reader, so the list says 等你回答 in the same colour and 继续工作 raises its 需要你回答 card. The send button uses high-contrast monochrome (`--cta-bg`) once there is something to send, and blue stays
  for links and running work. Messages that arrive while the page is open
  settle into place; history and reloads never animate, and reduced motion turns this off.
- **Header**: the conversation's companion (24px live avatar) and title sit inside a centred
  floating white capsule pill (`.conv-title-pill`) that toggles 会话说明 on click and reveals the
  message and attachment counts in its tooltip (also kept in `.header-counts` for assistive tech);
  on the right a toolbar of icon buttons: 搜索, 会话说明 (ⓘ, with a dot when there is a description
  and the number of pinned messages), 文件, 导出 / 智能体, and ⋯ (重命名, 会话说明, 归档, 删除会话 —
  destructive last, red).
- **⋯ menu** (`Menu` with `grouped`): every action has a leading icon and sits in a block with related ones;
  删除会话 stands alone. On a phone it is a bottom sheet with 新建, 搜索, 二维码 and 白板 as shortcuts on top.
  Every action stays visible without scrolling down to 320×568 and 568×320.
  Message and account menus use the same blocks; a message's shortcuts are 引用, 复制, 置顶 and 多选.
- **Task motion** (`ListMotion`): when a task's state changes, its row glides to the new group, is tinted once and rests.
  Opening, searching or switching space never animates. Off with reduced motion or when motion is not full.
- **会话说明** takes no space until opened (the header capsule pill, ⓘ, the ⋯ menu, or the intro);
  then it is a card under the header with the counts, description, 编辑/添加说明 and the pinned
  messages.
- **Stream**: the conversation uses the centre pane (column up to 1040px, also with the right panel
  open); each bubble keeps a readable line (at most 46em) and the composer lines up with the column. Few messages sit at the bottom next to the composer
  under a small intro (title, creation date, the description's first line or 添加会话说明), so a
  sparse conversation reads as intentional; many simply scroll. Away from the bottom, a floating
  回到底部 button sits over the stream (never inside it, so nothing moves); when messages arrived
  since the reader last saw the bottom, it turns into a solid accent pill reading `n 条新消息`.
  Dates are a small centred label (「今天 13:50」), not a rule.
- **Messages**: your messages in peach bubbles with dark brown text, others (智能体,
  IM) as open text with the sender line above the first bubble of a run (verified token
  name and a quiet 来源 control that appears on hover or focus) and the agent's companion avatar in
  the left gutter beside the first bubble of the run (40px, 34px on phones); consecutive bubbles in a run tighten their
  inner corner radius (`6px`) on the sender's side; copy, pin and ⋯ sit in a floating action pill
  beside/above the active bubble on hover, keyboard focus, text selection, or tap on touch screens; runs from one sender within five minutes share one
  sender line, one avatar and one time.
- **Attachments**: lone images keep roughly their shape (sized from the stored dimensions, so the
  stream never moves while they load). Multiple photos in one message form a stack. Tap the count
  to expand or collapse it. At fit-to-screen zoom, swipe across the photo to move through the group.
  The viewer shows the current position and follows the finger, with a small bounce at either end.
  A swipe from the left edge closes the viewer without changing the photo.
  File cards sit on white
  card surfaces with the file icon, the name on up to two lines, size and kind, and a round
  download button that is always visible; delete appears on hover or focus (touch screens use the
  image viewer or the drawer).
- **Composer**: a single unified white capsule (`.composer-box`) housing the round attach button
  (`+`) on the left, a dynamic placeholder (`给 {title} 发消息`), and the round send button (`↑`) on
  the right; pending uploads appear above as cards (`上传中 40% · 8.0 MB / 20 MB`, 正在校验, 已上传,
  or the error with 重试 / 移除); the limits hint stays collapsed until uploading or after a
  failure.

## Work items

- **Toolbar**: 任务 (checklist icon) with the number of open items; on phones it moves into ⋯.
- **Strip**: open items as small capsules under the header (the executor's character, title, status
  chip, executor, and 回答 → / 查看结果 → when that is the next step), at most two plus 另有 n 项 (on phones
  one that fits the width, so nothing slides or is cut off); nothing when no work is open. Clicking opens the item.
- **Panel** (`components/WorkPanel.tsx`, a side panel like 文件): list → detail → back. The list groups tasks
  as 需要处理, 进行中与等待 and 已完成的任务, and says each open state in words. The detail
  answers three questions in order:
  1. **What is happening:** the title, one status chip and the executor on a secondary line (no
     availability there), then one sentence. Availability is said only in that sentence
     (「等待 X 连接，连接后开始处理。」).
  2. **What I can do next**, by state:
     - the question and a reply box when the executor asks;
     - 更换执行者 and a secondary 连接帮助 when the executor is not connected. 连接帮助 opens a
       separate help view with the setup steps; opening a task never shows them, and nothing offers
       to start a remote executor;
     - a secondary 补充要求 while queued or running;
     - 基于第 n 轮继续… after delivery, or 继续处理补充 when additions are outstanding.

     Text boxes open on request (记录决定 is a checkbox, not a mode), and drafts are kept per task for
     the tab's life. 更换执行者 and 取消任务 (confirmation unchanged) live in the task's ⋯ menu.
  3. **Where the result and materials are:** 最新结果 (accent rule, its files once, generated
     files tagged 生成), outstanding additions, then 资料 (each file once, 出自 #n as a quiet link).
     All requirements, earlier results, the handoff and the execution history are folded.

  Sections are separated by spacing, not nested cards.
- **Stream**: a task's messages carry a small accent tag above the bubble (任务指令, 补充要求, 回答,
  执行者提问 in the warning colour, 执行结果); generated files carry the 生成 tag. Agents' sender lines
  show the token name and a quiet 来源 link that expands the attribution details.
- Status chips: neutral for 待领取 / 已取消, accent-soft for 进行中, warning for 等你回答, green for
  已交付, red for 失败.
- **Characters** identify conversations and agents. The public source uses ten geometric badges. Stable identifiers keep the same appearance preference when a user changes the display name. Use **Settings → Appearance** to change the palette or the badge. The [artwork record](../frontend/src/characters/PROVENANCE.md) documents the rendering assets for this source tree.
- **State lives in text.** Always show task progress and delivery in words. The badge identifies the participant. Its color or motion cannot confirm that an agent is connected or that a result is accepted.

## Settings: tokens and observed activity

- **Token list** (智能体访问令牌): one grouped white list, one row per access token: its companion,
  name, a role and scope summary (执行端 · 1 个会话, 记录员 · 全部会话，私密的除外, 全部会话，私密的除外（旧版令牌）)
  and, on the right, observed
  activity. A row is a button (`aria-expanded`); its details (permissions, scope, expiry, last request,
  executor check-in, machine report) and the 编辑权限 / 编辑范围 / 吊销 actions and editors open in place.
  The page says once that a row is a token, not necessarily a separate agent.
- **Scope** (2026-11-10): 创建令牌 starts on 全部会话，私密的除外 (radio; 只限选定的会话 shows the picker). A
  token's details offer 改为全部会话 / 改为只限选定, confirmed (widening names the current reach and the
  permissions it carries there). A note above the list names the tokens still limited to selected
  conversations. 私密 conversations show a lock beside the title (header and list) and are set from ⋯;
  marking one lists its explicitly granted agents, checked to be withdrawn.
- **Observed activity** comes from structured fields only (`running`, `last_check_in_at`,
  `last_used_at`, `active` on `GET /api/tokens`), in this order: 已吊销 / 已过期; 正在执行 n 个任务 or
  正在整理 (a live lease); for a token that can execute work, 上次作为执行端轮询在 3 天前 or
  从未作为执行端轮询; otherwise 最近请求在 2 小时前. Ordinary requests never count as a check-in, and
  nothing is inferred from a token's name or preset. Relative times use minutes, hours, then days.
- **Details** keep three facts apart: 最近请求 (any request), 执行端轮询 (status reports) and 最近一次领取任务
  (the last task claim, any outcome; 没有领取任务的记录 when there is none). A past claim says nothing
  about polling, a heartbeat or current availability, and does not change the row's activity.
- **这个会话里的智能体** (top of the conversation's 导出与智能体 panel, above granting): a two-line summary
  (可访问：n 个单独授权的令牌、n 个「全部会话」令牌、n 个旧版令牌 / 在这里领取过任务：「X」3 次, or 没有在这里领取任务的记录), then the
  scoped tokens that can reach the conversation as rows with the token list's role and activity wording,
  plus 在这里领取过 n 次任务，最近一次 … when they claimed tasks here. Legacy tokens fold into one line
  (n 个旧版令牌可访问全部会话). Tokens that claimed tasks here but no longer reach it are listed apart.
  Claims come from `claims` on `GET /api/conversations/{id}/agent-access`; a past claim is a record,
  not availability. Granting below never preselects a token that cannot be granted; when none can, a
  grey line says so, and a chosen token's reason is grey too (red is for failures).
- **管家** states one situation (see docs/steward.md) with the last check-in under it; exact facts are
  under 详细状态. The account row adds a quiet 管家：有整理待处理 while a pass is due and nobody holds it.

## 分享链接

In 导出与智能体, below granting: duration (1 小时 / 24 小时 default / 7 天), 包含文件 (on), 生成分享链接. The new
link is shown once in a notice with 复制链接 and says until when whoever holds it can read what. Active links
are rows (文字和文件 / 只有文字 · 到期 … · 打开 n 次 · 下载文件 n 次) with 撤销 (confirmed); ended ones fold
into 已失效. For a 私密 conversation the explanation adds that 私密 restricts agent tokens only.

## Shared components

- **快速跳转** (`components/CommandPalette.tsx`, `Ctrl+K` / `⌘K`): a modal combobox. Focus stays in
  the box (Tab does nothing, options are chosen with ↑/↓ and `aria-activedescendant`); Enter that
  commits an IME candidate does not open anything; Esc closes and returns focus, opening an option
  leaves focus to the new view. It does not open over another dialog or the image viewer.
- `.btn` (white with a hairline shadow), `.btn.primary`, `.btn.ghost`, `.btn.danger` /
  `.btn.danger-solid`, `.icon-btn`, `.chip` (filled; selected = accent), `.pill`, `.progress`;
  search fields are filled and borderless until focused.
- **Menus** (`components/Menu.tsx`): the hovered item in the accent colour (red for the
  destructive item), arrow keys, Home/End, Escape/Tab close and return focus.
- **Confirmation** (`components/Dialog.tsx`, `confirmDialog`): every destructive or hard-to-undo
  action uses the same dialog; 取消 focused for destructive actions; Escape cancels; failures are
  shown inside it; focus returns afterwards. Short failures use `notify`.
- **States & Help**: `.stream-state` for loading, empty and error (with 重试); `.inline-alert` inside
  views. Conceptual explanations, permission matrices, MCP/Webhook/Runner CLI setup guides, and
  search/OCR rules live in the in-app **Help Center** (`#/help/:topic`, `components/HelpView.tsx`,
  `src/help/docs.{zh,en}.ts`) rather than crowding operational views. Pages surface a quiet circular
  `?` trigger (`components/HelpLink.tsx`) next to headings that opens the corresponding section in a
  slide-over **Help Drawer** (`components/HelpDrawer.tsx`) with one-click deep link to the full
  guide. Binary toggles use Apple pill switches (`.apple-switch` on native checkboxes or
  `.switch-btn`).
- **Focus**: a 2px accent outline on keyboard focus; inputs show a soft ring.

## Phones (≤ 760px, or a touch screen at most 500px tall)

One column: the list until a conversation is open, then the conversation with a back chevron. The
same applies to a phone held sideways (`src/layout.ts` `PHONE_QUERY`, used by the stylesheet and the
code alike). The header keeps 搜索, 文件, 导出 / 智能体 and ⋯ (会话说明 and 任务 move into ⋯). Drawers and
panels cover the screen; the limits hint appears only while uploading or after a failure.

- **Touch** (`pointer: coarse`): every control is at least 40px tall (buttons 44px, menu items 44px),
  folds (`summary`) included; inputs are 16px so iOS does not zoom in; 快速跳转's ⌘ button is hidden.
- **Search** folds its filters behind 筛选 (with the number of filters set), so results start near
  the top.
- **Screen edges**: `viewport-fit=cover` with the safe-area insets on the headers, the sides, the
  sidebar footer, panels and the composer; the root uses `100dvh`, and `interactive-widget=
  resizes-content` lets Android shrink the page for the keyboard so the composer stays above it.
- `mobile-e2e.mjs` checks 15 screens at 390×844, 360×740 and 844×390 for overflow, input size and
  control size. It runs in Chromium's phone emulation; the iOS keyboard and the home indicator still
  need a look on a real device.
