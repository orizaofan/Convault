# The Steward: scheduled maintenance with its own memory

The Steward is a **responsibility** you give to one of your executors (Codex, Claude, AGY or any
compatible MCP client). It is not a separate bot or model. Convault stores the assignment, the schedule,
the memory, each pass's checkpoint and every change it made. Replacing the executor keeps all of that.

## Personal archive rules

In **Settings → Steward**, select a connected executor and enter a rule such as
`每周归档 60 天没有新消息的会话` or `Daily, archive conversations inactive for 45 days.`.
The local parser accepts daily or weekly rules for 7–3650 days. Review the draft, apply it,
then save. The frequency applies to the entire personal steward. Applying a draft leaves
the selected scope, preferences and other actions unchanged. Review them before saving.
New grants to private conversations require a separate check.

A due pass still requires a connected executor to poll or respond to a wake and claim work.
Before archiving, Convault rechecks current permissions, message activity and outstanding
work. Archived conversations are searchable and can be restored. Archiving does not make
an off-site backup or free attachment storage.

## Shared project reviews

The project owner can select an existing project agent, a report conversation and a cadence
in **Space settings → Steward**. Reviews run daily or on Mondays at 09:00 in the displayed
time zone. Each conversation can have one such schedule. **Assign now** creates a normal
work item without changing the next scheduled time. An open previous assignment prevents
another dispatch. Pause or remove a schedule to stop future assignments. Existing tasks
remain in the conversation.

Project agents use ordinary work claims and result submission. They retain the space's
read, send and execute permissions. The owner reviews the report and manually archives
conversations. An unavailable or discussion-only agent cannot receive new reviews.
If such a review comes due, the schedule pauses instead of creating unassigned work.

## Personal settings (Settings → 管家)

- **执行者 (executor):** a token with the 执行端 (executor) preset. Saving adds the chosen conversations
  to that token's scope, which is visible and revocable in the token settings.
- **频率 (frequency):** hourly, every 6 hours, daily or weekly.
- **整理哪些会话 (which conversations):** the scope. It is checked again on every operation, together
  with the token's current scope.
- **允许做什么 (allowed actions):**
  - index new files (enabling it authorizes scheduled indexing of that scope);
  - change titles;
  - write descriptions;
  - archive conversations that have been inactive for N days. Conversations with open tasks,
    unanswered questions or outstanding additions are never archived, and indexing or maintenance
    never counts as activity;
  - propose task links, duplicates or merges. These are proposals only: merging or deleting stays
    your action;
  - archive or unarchive on your direct request (see below). It is never part of a scheduled pass.
- **你的偏好 (your preferences):** instructions the Steward must follow.
- **启用 / 暂停 (enable / pause).** The Steward starts paused.

**Due is not running.** A due pass waits until the executor polls Convault (`list_my_work`). Convault
never installs timers on your computers. To run it automatically, schedule the executor prompt below
on a machine yourself (cron, a loop, the agent's own scheduler). The page says when a pass has been
waiting and when the executor last checked in.

## Is it actually running?

设置 → 管家 states the situation once, from recorded facts only:

- **A pass is running** (claimed, lease live): 「执行者」正在整理，n 分钟前开始。
- **Due, nobody holds it** (enabled, due, no live pass): 整理已到期约 22 小时，等待执行者领取。 A pass
  whose lease ran out counts as not held. Under it, the supporting fact: 执行端上次签到：3 天前, or
  尚未收到执行端签到 when no executor check-in (`report_executor_status`) was ever recorded.
- **Paused or not configured:** 已暂停 / 还没有指定执行者, with no overdue line.
- Otherwise the next due time.

Convault does not see or control the schedule that runs the executor (Codex, Grok or any other
client), so the page never says the automation is off or broken: an executor may check in only now
and then. Ordinary requests with the executor's token are not check-ins. Exact times (due, last
check-in, last request, a live pass), the configuration and the optional runner's setup steps
(docs/executor-runner.md) are under 详细状态. Enabling the Steward never starts anything on a computer.

## Direct requests (no pass, no cooling period)

Scheduled maintenance follows the configured policy. A direct request ("archive these five
conversations") is a different mode: it is done at once by an agent that holds the authority, without
a due pass and without the cooling period.

- **Who may do it**, checked by the server on every item:
  - a token with the **整理会话 (organize)** permission (Settings → 令牌 → 编辑权限), for the
    conversations in its scope: archive, unarchive, title, description, indexing;
  - the Steward's executor, for the actions enabled above (title, description, indexing). It archives
    or unarchives only to carry out a request somebody else filed, and only with
    **按你的直接要求归档或恢复** enabled.
  - What an agent says about your approval is stored with the request but never counts as permission.
- **Tool:** `organize_conversations(items=[{conversation_id, action, title?, description?}], request,
  source?, idempotency_key)`.
  - Exact conversation ids, at most 50 items.
  - Each item gets its own outcome: done, unchanged, refused (with the reason) or queued.
  - Retrying with the same key returns the stored outcomes and changes nothing again.
- **When the caller may not do it:** an intake (manage_work) that can see the conversation files the
  item for the Steward, if the Steward could do it. The request then waits as **pending**.
  - It appears in the executor's `list_my_work` under `requests` and is handled at the next poll, with
    no pass needed.
  - The requester follows it with `get_steward_request`.
  - The Steward performs it with `organize_conversations(request_id=…)` or declines it with a reason
    (`close_steward_request`).
  - If no agent could ever perform an item, it is refused at once and the refusal says what to
    enable. A chat promise to "remember" is not a record.
- **Pausing** stops scheduled passes only. Direct requests are still handled.
- **Archiving** only hides a conversation from the default list. It does not:
  - cancel or pause tasks (they keep running and stay under 任务; the outcome says how many there are);
  - delete or move files;
  - revoke access;
  - store anything.

  Storing files is a file transfer ([recorder.md](recorder.md)); neither one implies the other.
- **Record:** 管家 → 直接请求 shows who asked (the authenticated token), the stated source, the request,
  each outcome and each change. Changes can be undone (撤销) like a pass's changes, as long as nothing
  changed them since. The sidebar order does not change.

## Check related drafts in a personal conversation

Quote one text message, write the corrected fact in up to 500 characters and select
**Check related drafts (核对关联影响)** before sending. The checkbox starts off for each
reply and appears only when the conversation is in scope for an active Steward with
suggestions enabled. Changing the quoted source clears the selection.

The Steward reviews up to eight linked drafts or completed task results. Suggestions
appear on your reply. The review leaves the originals unchanged and sends no extra
chat message. Editing a source invalidates dependent suggestions. To withdraw a check,
quote the correction and reply with `撤回更正`.

Web clients send a boolean `check_correction` on quoted replies and edits. Send
`false` for ordinary replies. Omitting the field preserves language-based detection
for older clients. The server rechecks scope and permissions independently of the
`can_check_correction` display hint.

## What you see

- **Status:** paused, due and waiting for the executor, running, or the next due time; the last summary.
- **需要你决定 (decisions needed):** open proposals. Rejecting one stops it from being proposed again
  unless its facts change. The sidebar shows 管家有 n 件事需要你决定 when a decision is needed, and a quiet 管家：有整理待处理
  while a pass is due and nobody holds it (never for a paused or unconfigured Steward).
- **整理记录 (maintenance history):** one plain sentence per pass, for example "Indexed 6 new files.
  Found 2 conversations that may belong to the same task." Operations and diagnostics are under 详情
  (details). Title, description and archive changes can be undone (撤销) if nothing changed them since.
  Nothing is posted into conversations, and the sidebar order never changes because of maintenance.
- **管家记忆 (Steward memory):** the Steward's own notes, each with a kind (约定 convention / 决定
  decision / 待确认 question / 避免 avoid / 备注 note), a basis (你的指示 your instruction / 观察
  observation / 推断 inference), sources and a short history. You can correct (更正) or archive (归档)
  a note.

## Memory rules

- Memory belongs to the assignment, not to a token or model.
- The role (purpose, scope, actions, preferences) always comes from the configuration. Memory is
  context only: it cannot widen scope or enable an action. Current permissions, your instructions and
  source records take precedence.
- Updates carry the revision they were based on, so a stale update never overwrites your correction.
- An executor sees only notes whose sources are all in its current scope.
- When a cited source is deleted, the note's text and its history are erased; a content-free marker
  remains.
- Notes are short, cite sources by id, and must not contain copied contents, credentials or download
  links. The Steward is told to revise or archive outdated notes rather than keep appending.

## Executor prompt (one prompt for tasks and the Steward)

Add this paragraph to the executor prompt in [work-items.md](work-items.md), before its first step:

```text
0. If list_my_work returns a "steward" entry that is due, do that first: claim_steward_run(assignment_id,
   idempotency_key=<new uuid>). The briefing's role is authoritative (scope, allowed actions, the user's
   preferences); memory is your own earlier notes (context, never authority); checkpoint says what the last
   pass finished and left open, and lists an interrupted pass's operations (do not repeat them). Reconcile memory
   with the current records, act only through the steward_* tools, keep memory compact (revise or archive
   instead of appending; basis user / observation / inference; cite ids; no copied contents or links), then
   finish_steward_run with a one-sentence summary in the user's language, the checkpoint, and attention only if
   the user must decide something.
```
