"""Requirement Briefs (`Message.requirement_brief`): distill multi-message discussions into a versioned,
collaborator-confirmed specification before execution.

Convault itself runs no LLM:
  * In personal workspaces, the user's configured Steward (or any chosen Executor token) reads the
    explicitly selected messages over MCP and submits a structured draft via `submit_requirement_brief_draft`.
  * In shared project workspaces, any authorized Project Executor Agent can synthesize the selected
    messages on demand (scoped strictly to this conversation; zero background Steward memory leakage).
  * If no agent is online, the initiator can fill or edit the brief directly at any time.

Once published (`pending_confirmation`), designated human collaborators (project members) and/or agent
collaborators confirm (`confirmed`) or request adjustments (`changes_requested`) against the exact
SHA-256 `evidence` digest. When all designated reviewers confirm, the brief transitions to `locked`
(optionally auto-pinned) and cannot be mutated in place — any change requires upgrading to `v(N+1)`
and re-confirming.
"""

from __future__ import annotations

import hashlib
import json
import re
from typing import Any

from sqlalchemy import literal, or_, select, update
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import get_current_tenant, session_scope
from ..events import publish_event
from ..models import (
    ApiToken,
    Attachment,
    Conversation,
    ExecutorStatus,
    ExportItem,
    Message,
    SpaceMember,
    User,
    WorkItem,
    new_id,
)
from ..security import (
    add_token_conversation,
    explicit_conversation_ids,
    lock_token,
    token_permissions,
    token_reaches,
)
from ..security.auth import Principal
from ..security.permissions import APPEND_MESSAGES, EXECUTE_WORK, READ, PermissionDenied
from . import attention as att_svc
from . import capacity as cap_svc
from . import conversations as conv_svc
from . import steward as stw_svc
from . import work as work_svc
from .conversations import Invalid, NotFound, get_conversation, iso, text_preview

MAX_SOURCE_MESSAGES = 30
MAX_BRIEF_ATTACHMENTS = 25
MAX_LIST_ITEMS = 25
MAX_ITEM_CHARS = 600
MAX_OBJECTIVE_CHARS = 2000
MAX_TITLE_CHARS = 160
MAX_HINT_CHARS = 1000
MAX_NOTE_CHARS = 1000
MAX_REVIEWERS = 16
MAX_HISTORY = 20
ERASED_EXCERPT = "（原消息已被删除）"
FORBIDDEN_PATTERNS = re.compile(r"/dl/[A-Za-z0-9_-]{8,}|\bcv[a-z]_[A-Za-z0-9_-]{16,}|Bearer\s+\S{12,}", re.I)


class RequirementConflict(Invalid):
    """The requested synthesis or confirmed dispatch basis is no longer current."""


def _locked_brief(db: Session, message_id: str) -> tuple[Message, Conversation]:
    # Match work.create/post_message: conversation first, then message, avoiding inverse locks.
    cid = db.scalar(select(Message.conversation_id).where(Message.id == message_id))
    if cid is None:
        raise NotFound("requirement brief not found")
    conv = get_conversation(db, cid, lock=True)
    m = db.scalar(select(Message).where(Message.id == message_id).with_for_update())
    if m is None or not m.requirement_brief:
        raise NotFound("requirement brief not found")
    return m, conv


def _require_writable_human(p: Principal) -> None:
    if p.kind != "user" or p.user_id is None or p.space_role == "viewer":
        raise PermissionDenied("仅可写成员可发起或修订要求确认单 / only writable workspace members can manage requirement briefs")


def _clean_line(val: str, max_len: int, field_label: str, *, allow_empty: bool = False) -> str:
    s = " ".join((val or "").replace("\r\n", "\n").split()).strip()
    if not s and not allow_empty:
        raise Invalid(f"{field_label}不能为空 / {field_label} is required")
    if len(s) > max_len:
        s = s[:max_len]
    if FORBIDDEN_PATTERNS.search(s):
        raise Invalid("要求确认单中不能包含密钥或临时下载链接 / requirement brief must not contain secrets or download links")
    return s


def _clean_text_block(val: str, max_len: int, field_label: str, *, allow_empty: bool = False) -> str:
    s = (val or "").replace("\r\n", "\n").strip()
    if not s and not allow_empty:
        raise Invalid(f"{field_label}不能为空 / {field_label} is required")
    if len(s) > max_len:
        s = s[:max_len]
    if FORBIDDEN_PATTERNS.search(s):
        raise Invalid("要求确认单中不能包含密钥或临时下载链接 / requirement brief must not contain secrets or download links")
    return s


def _clean_items(items: list[str] | None, *, required: bool = False, label: str = "条目") -> list[str]:
    out: list[str] = []
    seen: set[str] = set()
    for raw in items or []:
        if not isinstance(raw, str):
            continue
        for line in raw.replace("\r\n", "\n").split("\n"):
            cleaned = re.sub(r"^\s*(?:[-*•]|\d+[.、)])\s*", "", line).strip()
            if not cleaned:
                continue
            if FORBIDDEN_PATTERNS.search(cleaned):
                raise Invalid("要求确认单中不能包含密钥或临时下载链接 / requirement brief must not contain secrets or download links")
            item = cleaned[:MAX_ITEM_CHARS]
            if item not in seen:
                seen.add(item)
                out.append(item)
            if len(out) >= MAX_LIST_ITEMS:
                break
        if len(out) >= MAX_LIST_ITEMS:
            break
    if required and not out:
        raise Invalid(f"请至少填写一条{label} / provide at least one {label}")
    return out


def _speaker_of(db: Session, m: Message) -> str:
    if m.source_kind == "agent":
        if m.created_by_token_id:
            tok = db.get(ApiToken, m.created_by_token_id)
            if tok and tok.name:
                return tok.name
        return (m.sender or {}).get("token_name") or (m.sender or {}).get("label") or "智能体"
    if m.source_kind == "im":
        s = m.sender or {}
        return s.get("display_name") or s.get("username") or m.provider or "IM"
    return m.author_name or "成员"


def _refresh_live_sources(
    db: Session,
    source_messages: list[dict[str, Any]],
    attachment_ids: list[str],
) -> tuple[list[dict[str, Any]], list[str]]:
    """Refresh surviving source message fingerprints and prune deleted attachments on version bumps."""
    mids = [str(s.get("message_id") or "") for s in source_messages if s.get("message_id") and not s.get("erased")]
    live_msgs = {
        m.id: m
        for m in (db.scalars(select(Message).where(Message.id.in_(mids))) if mids else ())
    }
    refreshed_srcs: list[dict[str, Any]] = []
    for s in source_messages:
        mid = str(s.get("message_id") or "")
        if s.get("erased") or mid not in live_msgs:
            refreshed_srcs.append(
                {
                    "message_id": mid,
                    "seq": s.get("seq"),
                    "speaker": "",
                    "erased": True,
                    "excerpt": ERASED_EXCERPT,
                }
            )
            continue
        sm = live_msgs[mid]
        txt = sm.text or ""
        refreshed_srcs.append(
            {
                "message_id": sm.id,
                "seq": sm.seq,
                "speaker": _speaker_of(db, sm),
                "text_revision": sm.text_revision,
                "text_sha256": hashlib.sha256(txt.encode("utf-8")).hexdigest(),
                "excerpt": text_preview(txt, 140) or (f"[{len(sm.attachments)} 个附件]" if sm.attachments else ""),
            }
        )
    live_atts = (
        {
            a.id
            for a in db.scalars(
                select(Attachment).where(Attachment.id.in_(attachment_ids), Attachment.status == "bound")
            )
        }
        if attachment_ids
        else set()
    )
    return refreshed_srcs, [aid for aid in attachment_ids if aid in live_atts]


def _compute_evidence(
    db: Session,
    *,
    version: int,
    title: str,
    objective: str,
    requirements: list[str],
    exclusions: list[str],
    deliverables: list[str],
    open_questions: list[str],
    source_messages: list[dict[str, Any]],
    attachment_ids: list[str],
    use_live_sources: bool = False,
) -> str:
    att_hashes: list[list[Any]] = []
    if attachment_ids:
        by_id = {
            a.id: a
            for a in db.scalars(select(Attachment).where(Attachment.id.in_(attachment_ids)))
        }
        for aid in attachment_ids:
            a = by_id.get(aid)
            att_hashes.append([aid, a.sha256 if a else None, a.status if a else "missing"])
    if use_live_sources:
        mids = [str(s.get("message_id") or "") for s in source_messages if s.get("message_id")]
        live_by_id = {
            m.id: m
            for m in (db.scalars(select(Message).where(Message.id.in_(mids))) if mids else ())
        }
        src_fp = []
        for s in source_messages:
            mid = str(s.get("message_id") or "")
            sm = None if s.get("erased") else live_by_id.get(mid)
            if sm is None:
                src_fp.append([mid, s.get("seq"), None, "deleted"])
            else:
                txt = sm.text or ""
                src_fp.append([sm.id, sm.seq, sm.text_revision, hashlib.sha256(txt.encode("utf-8")).hexdigest()])
    else:
        src_fp = [
            [mid, s.get("seq"), None, "deleted"]
            if s.get("erased")
            else [mid, s.get("seq"), s.get("text_revision"), s.get("text_sha256")]
            for s in source_messages
            for mid in [s.get("message_id")]
        ]
    payload = [
        int(version),
        title,
        objective,
        requirements,
        exclusions,
        deliverables,
        open_questions,
        src_fp,
        att_hashes,
    ]
    return hashlib.sha256(json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")).hexdigest()


def _live_brief_evidence(db: Session, brief: dict[str, Any], *, use_live_sources: bool = True) -> str:
    return _compute_evidence(
        db,
        version=int(brief.get("version") or 1),
        title=str(brief.get("title") or ""),
        objective=str(brief.get("objective") or ""),
        requirements=list(brief.get("requirements") or []),
        exclusions=list(brief.get("exclusions") or []),
        deliverables=list(brief.get("deliverables") or []),
        open_questions=list(brief.get("open_questions") or []),
        source_messages=list(brief.get("source_messages") or []),
        attachment_ids=list(brief.get("attachment_ids") or []),
        use_live_sources=use_live_sources,
    )


def render_brief_markdown(brief: dict[str, Any]) -> str:
    """Human-readable & searchable Markdown mirror stored in `Message.text` (for search, exports, and MCP readers)."""
    ver = brief.get("version", 1)
    st = brief.get("status", "draft")
    st_label = {
        "drafting": "管家/智能体提炼中",
        "draft": "草稿待发出",
        "pending_confirmation": "待协作者确认",
        "changes_requested": "待按意见修订",
        "locked": "已确认锁定",
    }.get(st, st)
    title = brief.get("title") or "此次要求确认单"
    lines = [f"【此次要求确认单 · v{ver} · {st_label}】{title}"]
    srcs = brief.get("source_messages") or []
    if srcs:
        seqs = "、".join(
            f"#{s['seq']}(已删除)" if s.get("erased") else f"#{s['seq']}"
            for s in srcs[:10]
            if s.get("seq") is not None
        )
        more = f" 等 {len(srcs)} 条消息" if len(srcs) > 10 else f"（共 {len(srcs)} 条消息）"
        lines.append(f"来源依据：{seqs}{more}")
    if brief.get("source_deleted"):
        lines.append("⚠ 部分引用来源消息或附件已被删除，请核对并修订新版本后再确认或派单。")
    if st == "drafting":
        sum_name = (brief.get("summarizer") or {}).get("token_name") or "智能体"
        lines.append(f"正在等待「{sum_name}」提炼结构化要求草稿…")
        if brief.get("hint"):
            lines.append(f"补充侧重点：{brief['hint']}")
        return "\n".join(lines)
    if brief.get("objective"):
        lines.append(f"\n核心目标：\n{brief['objective']}")
    if brief.get("requirements"):
        lines.append("\n明确要求：")
        for i, r in enumerate(brief["requirements"], 1):
            lines.append(f"{i}. {r}")
    if brief.get("exclusions"):
        lines.append("\n排除 / 本次不做：")
        for x in brief["exclusions"]:
            lines.append(f"- {x}")
    if brief.get("deliverables"):
        lines.append("\n交付与验收标准：")
        for d in brief["deliverables"]:
            lines.append(f"- {d}")
    if brief.get("open_questions"):
        lines.append("\n待确认疑问：")
        for q in brief["open_questions"]:
            lines.append(f"- {q}")
    revs = brief.get("reviewers") or []
    resps = {
        _reviewer_key(r): r
        for r in (brief.get("responses") or [])
        if r.get("version") == ver and r.get("evidence") == brief.get("evidence")
    }
    if revs:
        parts = []
        for rv in revs:
            ans = resps.get(_reviewer_key(rv))
            mark = "✓已确认" if (ans and ans.get("decision") == "confirmed") else (
                "⚠需调整" if (ans and ans.get("decision") == "changes_requested") else "待确认"
            )
            parts.append(f"{rv['name']}({mark})")
        lines.append("\n确认状态：" + " · ".join(parts))
    return "\n".join(lines)


def _reviewer_key(r: dict[str, Any]) -> str:
    if r.get("kind") == "token":
        return f"token:{r.get('token_id')}"
    return f"user:{r.get('user_id')}"


def _resolve_reviewers(
    db: Session,
    p: Principal,
    conversation_id: str,
    raw_reviewers: list[dict[str, Any]] | None,
) -> list[dict[str, Any]]:
    ctx = get_current_tenant()
    now = clock.now()
    out: list[dict[str, Any]] = []
    seen: set[str] = set()

    for item in raw_reviewers or []:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "user").strip()
        if kind == "user":
            raw_uid = item.get("user_id")
            if raw_uid is None:
                continue
            uid = int(raw_uid)
            u = db.get(User, uid)
            if u is None or u.status != "active" or u.disabled_at is not None:
                raise Invalid("所选确认人账号不可用 / selected reviewer is unavailable")
            if ctx and ctx.is_space:
                sm = db.get(SpaceMember, (ctx.space_id, uid))
                if sm is None or sm.role == "viewer":
                    raise Invalid(f"「{u.username}」不是当前项目的可写协作成员 / {u.username} is not a writable member of this project")
            else:
                if uid != p.user_id:
                    raise Invalid("个人空间仅支持本人或已接入此会话的协作者智能体确认；多人协作请在项目空间中进行 / personal conversations only support the owner or conversation agents")
            k = f"user:{uid}"
            if k not in seen:
                seen.add(k)
                out.append({"kind": "user", "user_id": uid, "name": u.username})
        elif kind == "token":
            tid = str(item.get("token_id") or "").strip()
            if not tid:
                continue
            tok = db.get(ApiToken, tid)
            if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
                raise Invalid("所选协作者智能体不可用或已过期 / selected collaborator agent is unavailable")
            perms = set(token_permissions(db, tok))
            if READ not in perms or not (perms & {APPEND_MESSAGES, EXECUTE_WORK}):
                raise Invalid(f"智能体「{tok.name}」没有发言或执行权限，无法作为确认协作者 / agent {tok.name} cannot confirm briefs")
            if not token_reaches(db, tok, conversation_id):
                raise Invalid(f"智能体「{tok.name}」尚未授权访问此会话 / agent {tok.name} does not have access to this conversation")
            k = f"token:{tok.id}"
            if k not in seen:
                seen.add(k)
                out.append({"kind": "token", "token_id": tok.id, "name": tok.name})
        if len(out) >= MAX_REVIEWERS:
            break

    if not out:
        # Default to the initiating user so locking always records at least one explicit confirmation.
        u = db.get(User, p.user_id) if p.user_id is not None else None
        out.append({"kind": "user", "user_id": p.user_id, "name": (u.username if u else p.username) or "我"})
    return out


def _validate_and_prepare_summarizer(
    db: Session,
    p: Principal,
    conv: Conversation,
    token_id: str,
    *,
    grant_private: bool = False,
) -> ApiToken:
    now = clock.now()
    tok = lock_token(db, token_id)
    if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now) or tok.all_conversations:
        raise Invalid("所选提炼智能体令牌不可用或已过期 / selected summarizer token is unavailable")
    perms = set(token_permissions(db, tok))
    if not ({READ, EXECUTE_WORK} <= perms):
        raise Invalid(f"「{tok.name}」缺少读取与执行任务权限 / token needs read and execute_work permissions")
    if p.space_id is not None:
        if not token_reaches(db, tok, conv.id):
            raise Invalid(f"「{tok.name}」未授权访问当前项目会话 / agent cannot access this project conversation")
        return tok
    if conv.private and conv.id not in explicit_conversation_ids(db, tok):
        if not grant_private:
            raise Invalid(
                f"此会话为私密会话，「{tok.name}」尚未获得单独授权。请勾选「同时将此私密会话单独授权给提炼智能体」后再发起。"
                " / private conversation requires explicit grant confirmation"
            )
    if not token_reaches(db, tok, conv.id):
        add_token_conversation(db, tok, conv.id)
    return tok


def candidates(db: Session, p: Principal, conversation_id: str) -> dict[str, Any]:
    """Return available summarizer agents (Steward preferred in personal space) and collaborator reviewers."""
    conv = get_conversation(db, conversation_id)
    ctx = get_current_tenant()
    now = clock.now()

    summarizers: list[dict[str, Any]] = []
    seen_tok: set[str] = set()
    steward_token_id: str | None = None
    steward_paused = False

    if not (ctx and ctx.is_space):
        stw_a = stw_svc.assignment(db)
        steward_paused = bool(stw_a.paused)
        if stw_a.executor_token_id:
            stok = db.get(ApiToken, stw_a.executor_token_id)
            if (
                stok is not None
                and stok.revoked_at is None
                and (stok.expires_at is None or stok.expires_at > now)
                and not stok.all_conversations
                and {READ, EXECUTE_WORK} <= set(token_permissions(db, stok))
            ):
                steward_token_id = stok.id
                seen_tok.add(stok.id)
                explicit = explicit_conversation_ids(db, stok)
                summarizers.append(
                    {
                        "token_id": stok.id,
                        "name": stok.name,
                        "is_steward": True,
                        "steward_paused": steward_paused,
                        "presence": cap_svc.executor_presence(db, stok, now),
                        "has_webhook": bool(stok.webhook_url),
                        "in_scope": token_reaches(db, stok, conv.id),
                        "needs_private_grant": bool(conv.private and conv.id not in explicit),
                    }
                )

    for tok in work_svc.executor_candidates(db):
        if tok.id in seen_tok:
            continue
        if ctx and ctx.is_space and not token_reaches(db, tok, conv.id):
            continue
        seen_tok.add(tok.id)
        explicit = explicit_conversation_ids(db, tok) if not (ctx and ctx.is_space) else set()
        summarizers.append(
            {
                "token_id": tok.id,
                "name": tok.name,
                "is_steward": False,
                "steward_paused": False,
                "presence": cap_svc.executor_presence(db, tok, now),
                "has_webhook": bool(tok.webhook_url),
                "in_scope": token_reaches(db, tok, conv.id),
                "needs_private_grant": bool(not (ctx and ctx.is_space) and conv.private and conv.id not in explicit),
            }
        )

    human_reviewers: list[dict[str, Any]] = []
    if ctx and ctx.is_space:
        rows = db.execute(
            select(SpaceMember, User)
            .join(User, User.id == SpaceMember.user_id)
            .where(
                SpaceMember.space_id == ctx.space_id,
                SpaceMember.role != "viewer",
                User.status == "active",
                User.disabled_at.is_(None),
            )
            .order_by(User.username)
        ).all()
        for sm, u in rows:
            human_reviewers.append(
                {
                    "kind": "user",
                    "user_id": u.id,
                    "name": u.username,
                    "role": sm.role,
                    "is_self": u.id == p.user_id,
                }
            )
    elif p.user_id is not None:
        u = db.get(User, p.user_id)
        if u is not None:
            human_reviewers.append(
                {
                    "kind": "user",
                    "user_id": u.id,
                    "name": u.username,
                    "role": "owner",
                    "is_self": True,
                }
            )

    agent_reviewers: list[dict[str, Any]] = []
    for tok in db.scalars(select(ApiToken).order_by(ApiToken.name)):
        if tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
            continue
        perms = set(token_permissions(db, tok))
        if READ not in perms or not (perms & {APPEND_MESSAGES, EXECUTE_WORK}):
            continue
        if not token_reaches(db, tok, conv.id):
            continue
        agent_reviewers.append(
            {
                "kind": "token",
                "token_id": tok.id,
                "name": tok.name,
                "is_executor": EXECUTE_WORK in perms,
                "is_invitation_participant": bool(tok.invitation_id),
            }
        )

    return {
        "conversation_id": conv.id,
        "private": conv.private,
        "in_shared_space": bool(ctx and ctx.is_space),
        "steward_token_id": steward_token_id,
        "steward_paused": steward_paused,
        "summarizers": summarizers,
        "human_reviewers": human_reviewers,
        "agent_reviewers": agent_reviewers,
    }


def _notify_summarizer(db: Session, token_id: str, conv_id: str, message_id: str, seq: int) -> None:
    from .webhooks import enqueue_wake

    ctx = get_current_tenant()
    in_space = bool(ctx and ctx.is_space)
    att_svc.notify(db, token_id, conv_id, "mention", message_id, message_id, wake=in_space)
    if not in_space:
        enqueue_wake(db, token_id, "steward_requested", conversation_id=conv_id, message_id=message_id, seq=seq)


def _notify_reviewers(db: Session, conv: Conversation, m: Message, brief: dict[str, Any]) -> None:
    for rv in brief.get("reviewers") or []:
        if rv.get("kind") == "token" and rv.get("token_id"):
            att_svc.notify(db, rv["token_id"], conv.id, "mention", m.id, m.id, wake=True)


def _update_message_text(
    db: Session,
    m: Message,
    new_text: str,
    *,
    actor_token_id: str | None = None,
    suppress_wake: bool = False,
) -> None:
    db.execute(
        update(ExportItem)
        .where(ExportItem.message_id == m.id, ExportItem.text.is_(None))
        .values(text=m.text, edited_at=m.edited_at)
    )
    m.text = new_text
    m.edited_at = clock.now()
    m.text_revision += 1
    m.summary = None
    m.summary_text_revision = None
    m.summary_at = None
    m.summary_by_token_id = None
    m.summary_by_name = None
    m.summary_requested_at = None
    db.flush()
    publish_event(
        db,
        "message",
        m.conversation_id,
        seq=m.seq,
        action="edited",
        actor_token_id=actor_token_id,
        suppress_wake=suppress_wake,
    )


def create_brief(
    db: Session,
    settings: Settings,
    p: Principal,
    *,
    conversation_id: str,
    client_message_id: str,
    source_message_ids: list[str],
    summarizer_token_id: str | None = None,
    hint: str | None = None,
    reviewers: list[dict[str, Any]] | None = None,
    auto_pin: bool = True,
    auto_publish: bool = False,
    grant_private: bool = False,
    draft: dict[str, Any] | None = None,
) -> tuple[Message, bool]:
    """Create a Requirement Brief message in `conversation_id` (either waking an agent to draft it, or publishing a manual draft)."""
    _require_writable_human(p)
    conv = get_conversation(db, conversation_id, lock=True)
    if conv.archived_at is not None:
        raise Invalid("归档会话不能发起新的要求确认单，请先取消归档 / unarchive the conversation first")

    clean_cid = _clean_line(client_message_id, 100, "client_message_id")
    existing = db.scalar(
        select(Message).where(Message.conversation_id == conv.id, Message.client_message_id == clean_cid)
    )
    if existing is not None:
        return existing, False

    src_ids = list(dict.fromkeys(str(x).strip() for x in (source_message_ids or []) if str(x).strip()))
    if not 1 <= len(src_ids) <= MAX_SOURCE_MESSAGES:
        raise Invalid(f"请选择 1 到 {MAX_SOURCE_MESSAGES} 条消息进行提炼 / select 1 to {MAX_SOURCE_MESSAGES} messages")
    rows = list(
        db.scalars(
            select(Message)
            .where(Message.conversation_id == conv.id, Message.id.in_(src_ids))
            .order_by(Message.seq.asc())
        )
    )
    if len(rows) != len(src_ids):
        raise NotFound("所选的部分消息不存在或已被删除 / one or more selected messages were not found")

    source_snapshots: list[dict[str, Any]] = []
    att_ids: list[str] = []
    seen_att: set[str] = set()
    for sm in rows:
        txt = sm.text or ""
        source_snapshots.append(
            {
                "message_id": sm.id,
                "seq": sm.seq,
                "speaker": _speaker_of(db, sm),
                "text_revision": sm.text_revision,
                "text_sha256": hashlib.sha256(txt.encode("utf-8")).hexdigest(),
                "excerpt": text_preview(txt, 140) or (f"[{len(sm.attachments)} 个附件]" if sm.attachments else ""),
            }
        )
        for a in sm.attachments:
            if a.status == "bound" and a.id not in seen_att and len(att_ids) < MAX_BRIEF_ATTACHMENTS:
                seen_att.add(a.id)
                att_ids.append(a.id)

    resolved_reviewers = _resolve_reviewers(db, p, conv.id, reviewers)
    clean_hint = _clean_text_block(hint or "", MAX_HINT_CHARS, "补充提示", allow_empty=True) or None
    now = clock.now()

    creator_user = db.get(User, p.user_id) if p.user_id is not None else None
    creator_name = (creator_user.username if creator_user else p.username) or "我"

    if draft is None:
        if not summarizer_token_id:
            raise Invalid("请选择用于提炼的管家/执行端智能体，或切换到「手动直接整理」 / choose a summarizer agent or fill manually")
        tok = _validate_and_prepare_summarizer(db, p, conv, summarizer_token_id, grant_private=grant_private)
        default_title = _clean_line(
            f"{conv.title[:60]} · 此次要求",
            MAX_TITLE_CHARS,
            "标题",
        )
        is_stw = bool(p.space_id is None and stw_svc.assignment(db).executor_token_id == tok.id)
        brief: dict[str, Any] = {
            "brief_id": new_id("req"),
            "version": 1,
            "status": "drafting",
            "title": default_title,
            "hint": clean_hint,
            "objective": "",
            "requirements": [],
            "exclusions": [],
            "deliverables": [],
            "open_questions": [],
            "source_messages": source_snapshots,
            "attachment_ids": att_ids,
            "created_by": {"user_id": p.user_id, "name": creator_name},
            "summarizer": {
                "token_id": tok.id,
                "token_name": tok.name,
                "is_steward": is_stw,
                "request_id": new_id("reqrun"),
                "requested_at": iso(now),
                "drafted_at": None,
            },
            "auto_pin": bool(auto_pin),
            "auto_publish": bool(auto_publish),
            "evidence": None,
            "reviewers": resolved_reviewers,
            "responses": [],
            "locked_at": None,
            "dispatched_work_item_ids": [],
            "history": [],
        }
    else:
        title = _clean_line(str(draft.get("title") or f"{conv.title[:60]} · 此次要求"), MAX_TITLE_CHARS, "标题")
        objective = _clean_text_block(str(draft.get("objective") or ""), MAX_OBJECTIVE_CHARS, "核心目标")
        reqs = _clean_items(draft.get("requirements"), required=True, label="明确要求")
        excls = _clean_items(draft.get("exclusions"), required=False)
        delivs = _clean_items(draft.get("deliverables"), required=False)
        questions = _clean_items(draft.get("open_questions"), required=False)
        publish_now = bool(draft.get("publish", True))
        ev = _compute_evidence(
            db,
            version=1,
            title=title,
            objective=objective,
            requirements=reqs,
            exclusions=excls,
            deliverables=delivs,
            open_questions=questions,
            source_messages=source_snapshots,
            attachment_ids=att_ids,
        )
        brief = {
            "brief_id": new_id("req"),
            "version": 1,
            "status": "pending_confirmation" if publish_now else "draft",
            "title": title,
            "hint": clean_hint,
            "objective": objective,
            "requirements": reqs,
            "exclusions": excls,
            "deliverables": delivs,
            "open_questions": questions,
            "source_messages": source_snapshots,
            "attachment_ids": att_ids,
            "created_by": {"user_id": p.user_id, "name": creator_name},
            "summarizer": None,
            "auto_pin": bool(auto_pin),
            "auto_publish": False,
            "evidence": ev,
            "reviewers": resolved_reviewers,
            "responses": [],
            "locked_at": None,
            "dispatched_work_item_ids": [],
            "history": [],
        }

    rendered = render_brief_markdown(brief)
    ctx = get_current_tenant()
    m, _ = conv_svc.post_message(
        db,
        conversation_id=conv.id,
        text=rendered,
        attachment_ids=[],
        client_message_id=clean_cid,
        author_user_id=p.user_id if (ctx and ctx.is_space) else p.user_id,
        author_name=creator_name if (ctx and ctx.is_space) else None,
    )
    m.requirement_brief = brief
    db.flush()

    if brief["status"] == "drafting" and brief.get("summarizer"):
        _notify_summarizer(db, brief["summarizer"]["token_id"], conv.id, m.id, m.seq)
    elif brief["status"] == "pending_confirmation":
        _notify_reviewers(db, conv, m, brief)
    return m, True


def submit_draft(
    settings: Settings,
    p: Principal,
    *,
    message_id: str,
    request_id: str,
    title: str,
    objective: str,
    requirements: list[str],
    exclusions: list[str] | None = None,
    deliverables: list[str] | None = None,
    open_questions: list[str] | None = None,
) -> dict[str, Any]:
    """MCP tool for Steward / Executor: fill the synthesized draft for a `drafting` Requirement Brief."""
    del settings
    if p.kind != "token" or not p.token_id:
        raise PermissionDenied("only an agent token can call submit_requirement_brief_draft")
    clean_title = _clean_line(title, MAX_TITLE_CHARS, "title")
    clean_obj = _clean_text_block(objective, MAX_OBJECTIVE_CHARS, "objective")
    clean_reqs = _clean_items(requirements, required=True, label="requirements")
    clean_excls = _clean_items(exclusions, required=False)
    clean_delivs = _clean_items(deliverables, required=False)
    clean_qs = _clean_items(open_questions, required=False)

    with session_scope() as db:
        m, conv = _locked_brief(db, message_id)
        tok = db.get(ApiToken, p.token_id)
        now = clock.now()
        if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
            raise PermissionDenied("token is revoked or expired")
        perms = set(token_permissions(db, tok))
        if not ({READ, EXECUTE_WORK} <= perms) or not token_reaches(db, tok, conv.id):
            raise PermissionDenied("token lacks read + execute_work access to this conversation")

        brief = dict(m.requirement_brief)
        assigned_tid = (brief.get("summarizer") or {}).get("token_id")
        # Allow the assigned summarizer token (or the personal Steward's current executor if reassigned).
        allowed_tids = {assigned_tid} if assigned_tid else set()
        if p.space_id is None:
            stw_a = stw_svc.assignment(db)
            if stw_a.executor_token_id:
                allowed_tids.add(stw_a.executor_token_id)
        if tok.id not in allowed_tids:
            raise PermissionDenied("this requirement brief is not assigned to this token for drafting")

        if brief.get("status") != "drafting":
            raise Invalid(f"requirement brief is already in status '{brief.get('status')}' and not awaiting a draft")

        if not request_id or request_id != (brief.get("summarizer") or {}).get("request_id"):
            raise RequirementConflict("提炼请求已更新，请重新读取要求单 / synthesis request changed; read the latest brief and use its request_id")
        # The request describes a source snapshot. Do not attach an old agent result to
        # newer source revisions just because it still carries the same request_id.
        if brief.get("source_deleted") or _live_brief_evidence(db, brief) != _live_brief_evidence(db, brief, use_live_sources=False):
            raise RequirementConflict(
                "提炼来源已变化，请重新发起提炼并读取最新来源"
                " / synthesis sources changed; resummarize and read the latest sources"
            )
        ver = int(brief.get("version") or 1)
        src_msgs, att_ids = _refresh_live_sources(
            db,
            list(brief.get("source_messages") or []),
            list(brief.get("attachment_ids") or []),
        )
        ev = _compute_evidence(
            db,
            version=ver,
            title=clean_title,
            objective=clean_obj,
            requirements=clean_reqs,
            exclusions=clean_excls,
            deliverables=clean_delivs,
            open_questions=clean_qs,
            source_messages=src_msgs,
            attachment_ids=att_ids,
        )
        publish_directly = bool(brief.get("auto_publish")) and not clean_qs and not brief.get("source_deleted")
        brief.update(
            {
                "title": clean_title,
                "objective": clean_obj,
                "requirements": clean_reqs,
                "exclusions": clean_excls,
                "deliverables": clean_delivs,
                "open_questions": clean_qs,
                "source_messages": src_msgs,
                "attachment_ids": att_ids,
                "evidence": ev,
                "status": "pending_confirmation" if publish_directly else "draft",
                "summarizer": {
                    **(brief.get("summarizer") or {}),
                    "token_id": tok.id,
                    "token_name": tok.name,
                    "drafted_at": iso(now),
                },
            }
        )
        m.requirement_brief = brief
        _update_message_text(db, m, render_brief_markdown(brief), actor_token_id=tok.id, suppress_wake=True)
        if publish_directly:
            _notify_reviewers(db, conv, m, brief)
        return {
            "saved": True,
            "message_id": m.id,
            "conversation_id": conv.id,
            "seq": m.seq,
            "version": ver,
            "status": brief["status"],
            "evidence": ev,
        }


def update_brief(
    db: Session,
    settings: Settings,
    p: Principal,
    *,
    message_id: str,
    title: str | None = None,
    objective: str | None = None,
    requirements: list[str] | None = None,
    exclusions: list[str] | None = None,
    deliverables: list[str] | None = None,
    open_questions: list[str] | None = None,
    reviewers: list[dict[str, Any]] | None = None,
    auto_pin: bool | None = None,
    publish: bool = True,
    bump_version: bool = False,
    resummarize: bool = False,
    summarizer_token_id: str | None = None,
    hint: str | None = None,
    grant_private: bool = False,
) -> Message:
    """Human initiator (or space owner/admin): edit/publish a draft, or explicitly upgrade to `v(N+1)` and re-request confirmation."""
    del settings
    _require_writable_human(p)
    m, conv = _locked_brief(db, message_id)
    if conv.archived_at is not None:
        raise Invalid("归档会话不能修改要求确认单 / unarchive the conversation first")

    brief = dict(m.requirement_brief)
    creator_uid = (brief.get("created_by") or {}).get("user_id")
    if not p.can_manage_space and creator_uid is not None and creator_uid != p.user_id:
        raise PermissionDenied("仅发起人或空间管理员可编辑/修订此要求确认单 / only the creator or space admin can revise this brief")

    cur_status = brief.get("status", "draft")
    must_bump = cur_status in ("pending_confirmation", "changes_requested", "locked")
    if must_bump and not bump_version:
        raise Invalid(
            "该版本已发出或已锁定，不能直接原地篡改；请使用「修订并升级新版本」重新发起确认。"
            " / published or locked briefs cannot be edited in place; bump version to revise"
        )

    now = clock.now()
    ver = int(brief.get("version") or 1)
    if bump_version and cur_status != "drafting":
        snap = {
            "version": ver,
            "status": cur_status,
            "title": brief.get("title"),
            "objective": brief.get("objective"),
            "requirements": brief.get("requirements") or [],
            "exclusions": brief.get("exclusions") or [],
            "deliverables": brief.get("deliverables") or [],
            "open_questions": brief.get("open_questions") or [],
            "evidence": brief.get("evidence"),
            "responses": brief.get("responses") or [],
            "locked_at": brief.get("locked_at"),
            "archived_at": iso(now),
        }
        hist = [*(brief.get("history") or []), snap][-MAX_HISTORY:]
        brief["history"] = hist
        ver += 1
        brief["version"] = ver
        brief["responses"] = []
        brief["locked_at"] = None
        src_msgs, att_ids = _refresh_live_sources(
            db,
            list(brief.get("source_messages") or []),
            list(brief.get("attachment_ids") or []),
        )
        brief["source_messages"] = src_msgs
        brief["attachment_ids"] = att_ids
        brief.pop("source_deleted", None)
        if cur_status == "locked" and brief.get("auto_pin") and m.pinned_at is not None:
            m.pinned_at = None

    if reviewers is not None:
        brief["reviewers"] = _resolve_reviewers(db, p, conv.id, reviewers)
    if auto_pin is not None:
        brief["auto_pin"] = bool(auto_pin)
    if hint is not None:
        brief["hint"] = _clean_text_block(hint, MAX_HINT_CHARS, "补充提示", allow_empty=True) or None

    if resummarize:
        chosen_tid = summarizer_token_id or (brief.get("summarizer") or {}).get("token_id")
        if not chosen_tid:
            raise Invalid("请选择提炼智能体 / choose a summarizer agent")
        tok = _validate_and_prepare_summarizer(db, p, conv, chosen_tid, grant_private=grant_private)
        is_stw = bool(p.space_id is None and stw_svc.assignment(db).executor_token_id == tok.id)
        src_msgs, att_ids = _refresh_live_sources(
            db,
            list(brief.get("source_messages") or []),
            list(brief.get("attachment_ids") or []),
        )
        brief["source_messages"] = src_msgs
        brief["attachment_ids"] = att_ids
        brief.pop("source_deleted", None)
        brief["status"] = "drafting"
        brief["evidence"] = None
        brief["auto_publish"] = bool(publish)
        brief["summarizer"] = {
            "token_id": tok.id,
            "token_name": tok.name,
            "is_steward": is_stw,
            "request_id": new_id("reqrun"),
            "requested_at": iso(now),
            "drafted_at": None,
        }
        m.requirement_brief = brief
        _update_message_text(db, m, render_brief_markdown(brief), suppress_wake=True)
        _notify_summarizer(db, tok.id, conv.id, m.id, m.seq)
        return m

    new_title = _clean_line(title if title is not None else (brief.get("title") or ""), MAX_TITLE_CHARS, "标题")
    new_obj = _clean_text_block(objective if objective is not None else (brief.get("objective") or ""), MAX_OBJECTIVE_CHARS, "核心目标")
    new_reqs = _clean_items(requirements if requirements is not None else brief.get("requirements"), required=True, label="明确要求")
    new_excls = _clean_items(exclusions if exclusions is not None else brief.get("exclusions"), required=False)
    new_delivs = _clean_items(deliverables if deliverables is not None else brief.get("deliverables"), required=False)
    new_qs = _clean_items(open_questions if open_questions is not None else brief.get("open_questions"), required=False)

    src_msgs, att_ids = _refresh_live_sources(
        db,
        list(brief.get("source_messages") or []),
        list(brief.get("attachment_ids") or []),
    )
    brief.pop("source_deleted", None)
    ev = _compute_evidence(
        db,
        version=ver,
        title=new_title,
        objective=new_obj,
        requirements=new_reqs,
        exclusions=new_excls,
        deliverables=new_delivs,
        open_questions=new_qs,
        source_messages=src_msgs,
        attachment_ids=att_ids,
    )
    next_status = "pending_confirmation" if publish else "draft"
    brief.update(
        {
            "title": new_title,
            "objective": new_obj,
            "requirements": new_reqs,
            "exclusions": new_excls,
            "deliverables": new_delivs,
            "open_questions": new_qs,
            "source_messages": src_msgs,
            "attachment_ids": att_ids,
            "evidence": ev,
            "status": next_status,
        }
    )
    m.requirement_brief = brief
    _update_message_text(db, m, render_brief_markdown(brief), suppress_wake=(next_status == "pending_confirmation"))
    if next_status == "pending_confirmation":
        _notify_reviewers(db, conv, m, brief)
    return m


def respond(
    db: Session,
    p: Principal,
    *,
    message_id: str,
    decision: str,
    expected_evidence: str,
    note: str | None = None,
) -> Message:
    """Record a designated human or agent collaborator's confirmation (`confirmed`) or adjustment request (`changes_requested`)."""
    if decision not in ("confirmed", "changes_requested"):
        raise Invalid("decision must be 'confirmed' or 'changes_requested'")
    clean_note = _clean_text_block(note or "", MAX_NOTE_CHARS, "调整说明", allow_empty=(decision == "confirmed")) or None
    if decision == "changes_requested" and not clean_note:
        raise Invalid("提出调整时请填写具体需要修改的地方，避免反复猜测 / provide a short note explaining what needs adjustment")

    m, conv = _locked_brief(db, message_id)
    if conv.archived_at is not None:
        raise Invalid("归档会话不能操作确认单 / conversation is archived")

    brief = dict(m.requirement_brief)
    cur_status = brief.get("status")
    if cur_status == "locked":
        raise Invalid("此版本要求已全员确认锁定；如需改动请发起新版本修订 / this version is already locked")
    if cur_status not in ("pending_confirmation", "changes_requested"):
        raise Invalid("当前确认单尚未进入待确认状态 / brief is not awaiting confirmation yet")

    cur_evidence = brief.get("evidence")
    if not cur_evidence or (expected_evidence or "").strip() != cur_evidence:
        raise Invalid("要求确认单内容或版本刚刚发生了变化，请刷新查看最新版后再表态 / brief content changed; refresh before confirming")
    if brief.get("source_deleted") or _live_brief_evidence(db, brief) != cur_evidence:
        raise Invalid(
            "要求确认单引用的原始消息或附件已变更或被删除，请发起新版本修订后再确认"
            " / cited source message or attachment changed or was deleted; bump version to revise before confirming"
        )

    reviewers: list[dict[str, Any]] = list(brief.get("reviewers") or [])
    actor_entry: dict[str, Any] | None = None
    now = clock.now()

    if p.kind == "user":
        if p.space_role == "viewer" or p.user_id is None:
            raise PermissionDenied("只读成员不能确认要求 / viewers cannot confirm requirement briefs")
        ctx = get_current_tenant()
        if ctx and ctx.is_space:
            sm = db.get(SpaceMember, (ctx.space_id, p.user_id))
            if sm is None or sm.role == "viewer":
                raise PermissionDenied("你不是当前项目的可写成员 / not a writable member of this project")
        matched = next((r for r in reviewers if r.get("kind") == "user" and r.get("user_id") == p.user_id), None)
        if matched is None:
            raise PermissionDenied("你不在本次要求确认单的指定确认人名单中 / you are not listed as a designated reviewer on this brief")
        u = db.get(User, p.user_id)
        actor_entry = {
            "kind": "user",
            "user_id": p.user_id,
            "token_id": None,
            "name": (u.username if u else p.username) or matched["name"],
        }
    elif p.kind == "token" and p.token_id:
        tok = db.get(ApiToken, p.token_id)
        if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
            raise PermissionDenied("token is revoked or expired")
        perms = set(token_permissions(db, tok))
        if READ not in perms or not (perms & {APPEND_MESSAGES, EXECUTE_WORK}) or not token_reaches(db, tok, conv.id):
            raise PermissionDenied("token lacks permission to respond on this conversation")
        matched = next((r for r in reviewers if r.get("kind") == "token" and r.get("token_id") == tok.id), None)
        if matched is None:
            raise PermissionDenied("this token is not listed as a designated reviewer on this brief")
        actor_entry = {
            "kind": "token",
            "user_id": None,
            "token_id": tok.id,
            "name": tok.name,
        }
    else:
        raise PermissionDenied("authentication required")

    ver = int(brief.get("version") or 1)
    my_key = _reviewer_key(actor_entry)
    kept = [
        r
        for r in (brief.get("responses") or [])
        if not (r.get("version") == ver and _reviewer_key(r) == my_key)
    ]
    kept.append(
        {
            **actor_entry,
            "decision": decision,
            "note": clean_note,
            "version": ver,
            "evidence": cur_evidence,
            "at": iso(now),
        }
    )
    brief["responses"] = kept

    current_by_key = {
        _reviewer_key(r): r
        for r in kept
        if r.get("version") == ver and r.get("evidence") == cur_evidence
    }
    if any(r.get("decision") == "changes_requested" for r in current_by_key.values()):
        brief["status"] = "changes_requested"
    elif reviewers and all(
        current_by_key.get(_reviewer_key(rv), {}).get("decision") == "confirmed"
        for rv in reviewers
    ):
        brief["status"] = "locked"
        brief["locked_at"] = iso(now)
        if brief.get("auto_pin", True) and m.pinned_at is None:
            m.pinned_at = now
    else:
        brief["status"] = "pending_confirmation"

    m.requirement_brief = brief
    _update_message_text(
        db,
        m,
        render_brief_markdown(brief),
        actor_token_id=p.token_id if p.kind == "token" else None,
    )
    return m


def get_brief_for_mcp(p: Principal, message_id: str) -> dict[str, Any]:
    """Read a Requirement Brief and its source message metadata over MCP."""
    p.require(READ)
    with session_scope() as db:
        m = db.get(Message, message_id)
        if m is None or not m.requirement_brief:
            raise NotFound(f"requirement brief {message_id} not found")
        from .access import visible_conversation

        conv = visible_conversation(db, p, m.conversation_id)
        return {
            "message_id": m.id,
            "conversation_id": conv.id,
            "conversation_title": conv.title,
            "seq": m.seq,
            "pinned": m.pinned_at is not None,
            "requirement_brief": m.requirement_brief,
        }


def pending_for_token(db: Session, p: Principal) -> dict[str, list[dict[str, Any]]]:
    """Discover `drafting` briefs assigned to this token and `pending_confirmation` briefs awaiting this token's confirmation."""
    from .agents import accepting

    if p.kind != "token" or not p.token_id or not accepting(db, p):
        return {"draft_requests": [], "confirm_requests": []}
    tok = db.get(ApiToken, p.token_id)
    now = clock.now()
    if tok is None or tok.revoked_at is not None or (tok.expires_at is not None and tok.expires_at <= now):
        return {"draft_requests": [], "confirm_requests": []}
    perms = set(token_permissions(db, tok))
    if READ not in perms:
        return {"draft_requests": [], "confirm_requests": []}

    is_personal_steward = False
    if p.space_id is None:
        stw_a = stw_svc.assignment(db)
        is_personal_steward = stw_a.executor_token_id == tok.id and not stw_a.paused

    rows = db.execute(
        select(Message, Conversation)
        .join(Conversation, Conversation.id == Message.conversation_id)
        .where(
            Message.requirement_brief.is_not(None),
            Conversation.deleted_at.is_(None),
            Conversation.archived_at.is_(None),
            or_(
                (Message.requirement_brief["status"].astext == "drafting")
                & (
                    (Message.requirement_brief["summarizer"]["token_id"].astext == tok.id)
                    | literal(is_personal_steward)
                ),
                Message.requirement_brief["status"].astext.in_(["pending_confirmation", "changes_requested"])
                & Message.requirement_brief["reviewers"].contains([{"kind": "token", "token_id": tok.id}]),
            ),
        )
        .order_by(Message.created_at, Message.id)
        .execution_options(yield_per=100)
    )

    drafts: list[dict[str, Any]] = []
    confirms: list[dict[str, Any]] = []
    for m, conv in rows:
        if len(drafts) + len(confirms) >= 40:
            break
        if not token_reaches(db, tok, conv.id):
            continue
        b = m.requirement_brief or {}
        st = b.get("status")
        if b.get("source_deleted"):
            continue
        if st == "drafting" and EXECUTE_WORK in perms:
            if _live_brief_evidence(db, b) != _live_brief_evidence(db, b, use_live_sources=False):
                continue
            sum_meta = b.get("summarizer") or {}
            assigned_tid = sum_meta.get("token_id")
            reassigned_steward = False
            if is_personal_steward and assigned_tid != tok.id:
                if sum_meta.get("is_steward"):
                    reassigned_steward = True
                elif assigned_tid:
                    old_tok = db.get(ApiToken, assigned_tid)
                    reassigned_steward = bool(
                        old_tok is None
                        or old_tok.revoked_at is not None
                        or (old_tok.expires_at is not None and old_tok.expires_at <= now)
                    )
            if assigned_tid == tok.id or reassigned_steward:
                drafts.append(
                    {
                        "message_id": m.id,
                        "conversation_id": conv.id,
                        "conversation_title": conv.title,
                        "seq": m.seq,
                        "version": b.get("version", 1),
                        "hint": b.get("hint"),
                        "request_id": (b.get("summarizer") or {}).get("request_id"),
                        "source_messages": b.get("source_messages") or [],
                        "attachment_ids": b.get("attachment_ids") or [],
                        "previous_history": (b.get("history") or [])[-1:],
                        "how": (
                            "Read the source_messages in full via get_messages(conversation_id, ...), reconcile any "
                            "superseded/changed ideas so only the final agreed requirements remain, and submit via "
                            "submit_requirement_brief_draft(message_id, request_id, title, objective, requirements, exclusions, "
                            "deliverables, open_questions)."
                        ),
                    }
                )
        elif st in ("pending_confirmation", "changes_requested") and (perms & {APPEND_MESSAGES, EXECUTE_WORK}):
            matched = any(
                rv.get("kind") == "token" and rv.get("token_id") == tok.id
                for rv in (b.get("reviewers") or [])
            )
            if not matched:
                continue
            ver = b.get("version", 1)
            ev = b.get("evidence")
            already = any(
                r.get("kind") == "token"
                and r.get("token_id") == tok.id
                and r.get("version") == ver
                and r.get("evidence") == ev
                for r in (b.get("responses") or [])
            )
            if not already and ev and _live_brief_evidence(db, b) == ev:
                confirms.append(
                    {
                        "message_id": m.id,
                        "conversation_id": conv.id,
                        "conversation_title": conv.title,
                        "seq": m.seq,
                        "version": ver,
                        "title": b.get("title"),
                        "evidence": ev,
                        "how": (
                            "Inspect via get_requirement_brief(message_id) and call respond_requirement_brief("
                            "message_id, decision='confirmed' | 'changes_requested', expected_evidence=..., note=...)."
                        ),
                    }
                )
    return {"draft_requests": drafts, "confirm_requests": confirms}


def validate_dispatch(db: Session, refs: list[dict[str, Any]], expected: dict[str, str] | None) -> None:
    expected = expected or {}
    ids = {r["id"] for r in refs if r.get("type") == "message"}
    if set(expected) - ids:
        raise RequirementConflict("要求单资料已移除，请重新打开派单 / requirement brief material removed; reopen dispatch")
    for ref in refs:
        if ref.get("type") != "message":
            continue
        m = db.get(Message, ref["id"])
        b = m.requirement_brief if m else None
        if not b:
            if ref["id"] in expected:
                raise RequirementConflict("要求单已不可用，请刷新 / requirement brief unavailable; refresh")
            continue
        if (
            b.get("status") != "locked"
            or not b.get("evidence")
            or b.get("source_deleted")
            or expected.get(m.id) != b["evidence"]
            or _live_brief_evidence(db, b) != b["evidence"]
        ):
            raise RequirementConflict("要求单已变化或尚未确认，请重新打开已确认版本派单 / requirement brief changed or is not locked; reopen dispatch with current requirement_evidence")
        # Keep the immutable basis with the task, even after the brief is revised.
        ref["requirement_version"] = b["version"]
        ref["requirement_evidence"] = b["evidence"]


def record_dispatched_work(
    db: Session,
    conversation_id: str,
    brief_message_id: str,
    work_item_id: str,
) -> None:
    """Link a newly dispatched WorkItem back to its locked Requirement Brief card."""
    m = db.scalar(
        select(Message)
        .where(Message.id == brief_message_id, Message.conversation_id == conversation_id)
        .with_for_update()
    )
    if m is None or not m.requirement_brief:
        return
    brief = dict(m.requirement_brief)
    if brief.get("status") != "locked":
        raise Invalid("请等待协作者全部确认锁定后再按此要求派单 / wait until the requirement brief is confirmed and locked before dispatching")
    wids = list(brief.get("dispatched_work_item_ids") or [])
    if work_item_id not in wids:
        wids.append(work_item_id)
        brief["dispatched_work_item_ids"] = wids
        m.requirement_brief = brief
        m.edited_at = clock.now()
        # A dispatch backlink changes no source content. Bumping text_revision here
        # would invalidate already-confirmed briefs that cite this message.
        db.flush()
        publish_event(db, "message", m.conversation_id, seq=m.seq, action="edited", suppress_wake=True)


def forget_in_briefs(db: Session, ids: list[str], *, conversation_id: str | None = None) -> None:
    """Deletion hook: scrub deleted source message excerpts/speakers and deleted attachments from Requirement Briefs,
    invalidate pending/locked confirmation basis, and revoke exports containing the brief card."""
    id_set = {i for i in ids if i}
    if not id_set:
        return
    from .deletion import _revoke_exports

    stmt = select(Message).where(Message.requirement_brief.is_not(None))
    if conversation_id is not None:
        stmt = stmt.where(Message.conversation_id == conversation_id)
    else:
        stmt = stmt.join(Conversation, Conversation.id == Message.conversation_id).where(Conversation.deleted_at.is_(None))
    rows = list(db.scalars(stmt.order_by(Message.conversation_id, Message.id).with_for_update()))
    for m in rows:
        if m.id in id_set or m.conversation_id in id_set:
            continue
        b = dict(m.requirement_brief or {})
        changed = False
        new_srcs: list[dict[str, Any]] = []
        for s in b.get("source_messages") or []:
            mid = s.get("message_id")
            if mid in id_set and not s.get("erased"):
                new_srcs.append(
                    {
                        "message_id": mid,
                        "seq": s.get("seq"),
                        "speaker": "",
                        "erased": True,
                        "excerpt": ERASED_EXCERPT,
                    }
                )
                changed = True
            else:
                new_srcs.append(s)
        old_atts = list(b.get("attachment_ids") or [])
        kept_atts = [aid for aid in old_atts if aid not in id_set]
        if len(kept_atts) != len(old_atts):
            b["attachment_ids"] = kept_atts
            b["deleted_attachment_count"] = int(b.get("deleted_attachment_count") or 0) + (len(old_atts) - len(kept_atts))
            changed = True
        if not changed:
            continue
        b["source_messages"] = new_srcs
        b["source_deleted"] = True
        if b.get("status") in ("pending_confirmation", "locked"):
            if b.get("status") == "locked" and b.get("auto_pin") and m.pinned_at is not None:
                m.pinned_at = None
            b["status"] = "changes_requested"
            b["locked_at"] = None
        m.requirement_brief = b
        _update_message_text(db, m, render_brief_markdown(b), suppress_wake=True)
        _revoke_exports(db, m.conversation_id, [m.id])
