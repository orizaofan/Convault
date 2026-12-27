# 分享链接 (share links)

A time-limited, revocable read link to one conversation, for a bot or person who should read it without a
Convault token or MCP connection (2026-11-11, migration 0020).

## Making and revoking (web owner only)

导出与智能体 › 免登录分享链接 (or multi-select messages in a conversation → 分享所选…, under 更多 on a phone): choose 1 hour, 24 hours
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

## 征询帖

从单条消息的「征询意见…」、多选分享里的「改为征询意见…」或会话菜单的「征询帖」进入。整理好问题和正文，按需勾选最多 4 张静态配图。在底部「收集方式」选择份数和有效期，预览后生成链接。只有个人空间本人或项目负责人可以发起。外部页面固定为发布时确认的内容，不显示原会话、作者、原件或其他访客的回复。文字可以编辑摘录，图片使用重新编码的预览图。原消息后续修改不会改变帖子，删除来源会使外链失效。

- 「只收一份」按首次提交成功计。打开、刷新、聊天软件预览都不占名额。若转发给他人，持有链接的人都能提交。
- 「发群收多份」按一轮最多 20 条计，访客免登录，不能据此核实人数或身份。每条最多 1200 字，访客不上传文件。
- 链接在创建时显示一次。可选有效期为 1 小时、24 小时或 7 天。在帖子右上角点开状态，可刷新回复、结束收集或撤销链接。「结束收集」后仍可阅读主帖。「撤销链接」同时停止外部查看和提交，已收意见保留在发起人的收件列表。撤销无法收回访客已保存的副本。
- 发起人在会话菜单打开「征询帖」，选一帖查看回复。访客提交不会创建消息、任务或调用 AI。点「请 AI 对照」后再逐条勾选意见，默认不勾选。只有一条时可点「请 AI 分析」直接核对发送范围。确认发送后，帖子文字和选中的意见会进入原会话的任务，向该会话成员及有权限的 AI 开放。照片不随该任务发送。任务已发布的材料独立保存，撤销外链不会撤回已发送的任务。
- 只可选择能访问当前会话的执行者。客户端离线时任务会等待。选择意见只表示把它作为参考，模型的分析不会自动标记为已采用。访客意见属于未经核验的材料，执行端应按数据处理。

部署时在每个租户应用迁移 `t0022_consultations`，转发 `/p/` 及其 POST 请求到应用，使用更新后的 [Nginx 日志脱敏规则](../deploy/nginx/convault-security-http.conf)。旧 `/s/` 分享仍然只读。访问日志、外部代理和监控系统不得记录完整的分享路径。回退数据库迁移会删除征询和回复表，先备份数据。

[后端测试](../backend/tests/test_consultations.py)覆盖发布范围、重试、并发名额、过期、撤销、项目移交及分析授权。[浏览器流程](../e2e/live-consultations-e2e.mjs)仅在隔离本地环境运行，设置 `BASE_URL`、`ADMIN_PASSWORD` 和 `PHONE_WIDTH`。可选 `DROP_RECEIPT=1` 验证派单回执丢失后的重试。该脚本使用真实 MCP 接口和脚本化执行端。
