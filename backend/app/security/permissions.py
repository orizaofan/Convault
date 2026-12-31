"""Token permissions (stored in api_tokens.scopes).

  read                 list and read conversations, messages, attachments (its conversations only)
  export               create exports and download them
  create_conversations Recorder: create a conversation; the token is granted exactly that one
  append_messages      Recorder: append a message to one of its conversations
  upload_attachments   Recorder: upload original files into one of its conversations
  manage_work          Intake: create work items in its conversations, add instructions, answer,
                       continue, reassign or cancel them, and assign them to an executor
  execute_work         Executor: be assigned work items, claim them, report progress, ask the user,
                       submit results. Being assigned a work item adds exactly that item's
                       conversation to this token's scope (visible and revocable in Settings);
                       its permissions never change.
  organize             Organize its conversations on request: archive / unarchive, change titles
                       and descriptions, request content indexing (services/organize.py). Never
                       deletes, never changes messages, files, tasks or access; every change is
                       recorded and can be undone in the web app.

Nothing else exists for tokens: no editing or deleting content, no credentials, no settings.
Personal tokens retain their stored permissions. Shared-space tokens, including existing tokens,
use SHARED_SPACE_PERMISSIONS and reach every live conversation in that space. Personal legacy
all-conversation tokens remain read-only.
"""

from __future__ import annotations

READ = "read"
EXPORT = "export"
CREATE_CONVERSATIONS = "create_conversations"
APPEND_MESSAGES = "append_messages"
UPLOAD_ATTACHMENTS = "upload_attachments"
MANAGE_WORK = "manage_work"
EXECUTE_WORK = "execute_work"
ORGANIZE = "organize"

READ_EXPORT = (READ, EXPORT)
WRITE = (CREATE_CONVERSATIONS, APPEND_MESSAGES, UPLOAD_ATTACHMENTS, MANAGE_WORK, EXECUTE_WORK, ORGANIZE)
WORK = (MANAGE_WORK, EXECUTE_WORK)
ALL = READ_EXPORT + WRITE
# Shared workspaces use one fixed collaboration role, independent of personal scopes.
SHARED_SPACE_PERMISSIONS = (READ, APPEND_MESSAGES, UPLOAD_ATTACHMENTS, EXECUTE_WORK)
SHARED_SPACE_TOOLS = frozenset({
    "whoami", "reply_work_item",
    "list_conversation_agents",
    "list_agent_inbox", "acknowledge_agent_inbox", "follow_conversation",
    "list_my_workspaces", "list_conversations", "search_content", "get_conversation", "get_messages",
    "sync_conversation", "get_attachment", "read_attachment", "append_message", "store_text_file", "begin_attachment_upload",
    "get_attachment_upload", "complete_attachment_upload", "renew_upload_capability",
    "start_file_transfer", "continue_file_transfer", "get_file_transfer", "cancel_attachment_upload",
    "find_work_items", "get_work_item", "list_my_work", "report_executor_status", "assess_work_item",
    "decline_work_item", "claim_work_item", "read_work_history", "read_work_attachment", "report_work_progress", "release_work_item", "write_handoff_note",
    "request_user_input", "submit_work_result", "submit_collaboration_plan", "return_branch_for_revision",
    "request_work", "get_requirement_brief", "submit_requirement_brief_draft", "respond_requirement_brief",
})


def in_shared_space() -> bool:
    from ..db import get_current_tenant

    ctx = get_current_tenant()
    return bool(ctx and ctx.is_space)


# Read-only principals (the web user has every permission).
USER_PERMISSIONS = frozenset(ALL)

LABELS = {
    READ: "读取",
    EXPORT: "导出",
    CREATE_CONVERSATIONS: "创建会话",
    APPEND_MESSAGES: "追加消息",
    UPLOAD_ATTACHMENTS: "上传附件",
    MANAGE_WORK: "管理任务",
    EXECUTE_WORK: "执行任务",
    ORGANIZE: "整理会话",
}


def may_start_empty(perms) -> bool:  # noqa: ANN001
    """A scoped token may start with no conversation if it gains them itself: by creating them, or
    by being assigned work in them."""
    return CREATE_CONVERSATIONS in set(perms or ()) or EXECUTE_WORK in set(perms or ())


class PermissionDenied(Exception):
    """The token is valid but lacks the permission (HTTP 403 / MCP tool error)."""


def normalize(perms) -> list[str]:  # noqa: ANN001
    out = [p for p in ALL if p in set(perms or [])]
    unknown = set(perms or []) - set(ALL)
    if unknown:
        raise ValueError(f"unknown permission(s): {', '.join(sorted(unknown))}")
    if not out:
        raise ValueError("a token needs at least one permission")
    if UPLOAD_ATTACHMENTS in out and APPEND_MESSAGES not in out:
        raise ValueError("upload_attachments requires append_messages (uploads are attached to a message)")
    for w in WORK + (ORGANIZE,):
        if w in out and READ not in out:
            raise ValueError(f"{w} requires read (work items consist of the conversation's records)")
    return out


def validate_shared_request(permissions=None, *, scoped=False):
    """An obsolete request must never silently receive broader access."""
    if scoped or (permissions is not None and set(permissions) != set(SHARED_SPACE_PERMISSIONS)):
        from ..services.conversations import Invalid
        raise Invalid("共享空间使用固定协作权限，请刷新或升级客户端 / "
                      "Shared spaces require the full collaboration role. Refresh or upgrade your client.")
