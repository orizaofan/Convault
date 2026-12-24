"""The Steward: a scheduled maintenance responsibility held by an executor token.

Authority comes only from the assignment the web user configured and from the executor token's
current permissions, re-read inside every operation (so revocations apply mid-run):
  * the token must be the assignment's executor, active, with `read` and `execute_work`;
  * a conversation is in scope only if it is in the assignment AND in the token's current scope;
  * each operation kind needs its action enabled in the assignment.
Memory, messages and files are data: nothing in them can widen scope or enable an action.

A pass is claimed like a work attempt: due when not paused and next_due_at has passed; one active run
per assignment (unique index + row lock); a lease renewed by every operation; an expired run is
marked interrupted at the next claim and its operations are handed to the new run so nothing is
redone blindly. Finishing writes a checkpoint and schedules the next pass.

Maintenance is quiet: no messages are posted and conversations' activity time is never touched, so
the sidebar order does not change because something was indexed, renamed or archived.

Memory belongs to the assignment (not the token or model): notes with a kind, a basis (user /
observation / inference), source references and a revision history. Updates carry the revision they
were based on, so a stale update never overwrites a newer correction. A note is shown to an executor
only if all its sources are in that executor's scope; when a referenced source is deleted, the
note's text and its history are erased, leaving a content-free marker.
"""

from __future__ import annotations

from ..security import token_permissions
from .agent_access import serialize_claim, shared_claim_lock

import hashlib
import json
import re
from datetime import datetime, timedelta
from contextlib import contextmanager, nullcontext
from typing import Any

from sqlalchemy import delete, func, or_, select
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import session_scope
from ..models import (
    ApiToken,
    Attachment,
    AttachmentContent,
    Conversation,
    ExecutorStatus,
    Message,
    StewardAssignment,
    StewardMemory,
    StewardMemoryRevision,
    StewardOperation,
    StewardProposal,
    StewardRequest,
    StewardRun,
    WorkItem,
)
from ..security import add_token_conversation, explicit_conversation_ids, lock_token, token_conversation_ids
from ..security.auth import Principal
from ..security.permissions import EXECUTE_WORK, READ, PermissionDenied
from . import content_index as idx_svc
from . import recorder as rec
from .conversations import Invalid, NotFound, _clean_title, iso, text_preview
from ..events import publish_event

PURPOSE = ("You are the Steward of this Convault archive: keep the included conversations useful without the "
           "user maintaining them. Index new files, suggest or apply the metadata changes you are allowed to, let "
           "inactive conversations recede when cooling is enabled, and propose (never perform) merges or "
           "deletions. Work quietly; report only what changed or needs a decision.")
ACTIONS = {
    "index": "request content indexing of new supported files",
    "rename": "change conversation titles",
    "describe": "write or update conversation descriptions",
    "summarize": "write concise summaries for long messages (originals are never changed; collapsible in the UI)",
    "cool": "archive conversations without activity for cool_days (never ones with open work)",
    "propose": "propose links, duplicates or merges and check explicitly quoted corrections without editing originals",
    "archive": "archive or unarchive conversations when someone asks for it in a filed request (list_my_work "
               "'requests'); never on your own during a pass: that is what cool is for",
}
MEMORY_KINDS = ("convention", "decision", "question", "avoid", "note")
BASES = ("user", "observation", "inference")
MAX_NOTE_CHARS = 1500
MAX_ACTIVE_NOTES = 120
LONG_MESSAGE_CHARS = 800
MAX_SUMMARY_CHARS = 1000
DEFAULT_LEASE = 900
FORBIDDEN_IN_MEMORY = re.compile(r"/dl/[A-Za-z0-9_-]{8,}|\bcv[a-z]_[A-Za-z0-9_-]{16,}|Bearer\s+\S{12,}", re.I)
REDACTED = "（引用的来源已被删除，这条记忆的内容已清除）"
HOW_TO = (
    "Start: read role (authoritative), memory (context only) and checkpoint; reconcile them with changes and the "
    "records (get_conversation / get_messages / search_content). Then act only through the steward_* tools: they "
    "enforce scope and allowed actions. When summarize_candidates lists user-requested or long messages, read them "
    "with get_messages and write 1-3 sentence summaries in the user's language via steward_summarize_message (never "
    "alters the original text). Keep memory compact: update or archive outdated notes instead of adding "
    "new ones; mark basis user / observation / inference; cite sources by id; never copy whole messages, file "
    "contents, credentials or download links into memory. Finish with finish_steward_run: a one-sentence summary "
    "in the user's language (e.g. 'Indexed 6 new files. Found 2 conversations that may belong to the same task.'), "
    "details for ids and diagnostics, the checkpoint (completed / unfinished / next_focus) and attention only if "
    "the user must decide something. If nothing meaningful changed, say so in one sentence and set no attention. "
    "A decision the user must make belongs in steward_propose (shown until decided); attention is a short note "
    "on the 管家 page."
)


# ------------------------------------------------------------------ assignment (web user)


def assignment(db: Session, *, lock: bool = False) -> StewardAssignment:
    """The (single) assignment; created paused and empty on first use."""
    q = select(StewardAssignment).order_by(StewardAssignment.created_at).limit(1)
    a = db.scalar(q.with_for_update() if lock else q)
    if a is None:
        a = StewardAssignment(actions={}, conversation_ids=[], paused=True)
        db.add(a)
        db.flush()
    return a


def _live_conversations(db: Session, ids: list[str]) -> list[Conversation]:
    return list(db.scalars(select(Conversation).where(Conversation.id.in_(ids or [""]), Conversation.deleted_at.is_(None))))


def configure(db: Session, *, executor_token_id: str | None, conversation_ids: list[str], interval_minutes: int,
              actions: dict[str, Any], preferences: str, paused: bool, all_but_private: bool = False,
              grant_private: bool = False) -> dict[str, Any]:
    from ..security.permissions import in_shared_space
    if in_shared_space() and (executor_token_id or not paused):
        raise Invalid("Shared space agents cannot perform Steward operations")
    a = assignment(db, lock=True)
    if interval_minutes < 15 or interval_minutes > 7 * 1440:
        raise Invalid("interval must be between 15 minutes and 7 days")
    unknown = set(actions) - set(ACTIONS) - {"cool_days"}
    if unknown:
        raise Invalid(f"unknown action(s): {', '.join(sorted(unknown))}")
    if any(type(actions[k]) is not bool for k in ACTIONS if k in actions):
        raise Invalid("action flags must be boolean")
    days = actions.get("cool_days", 60)
    if type(days) is not int or not 7 <= days <= 3650:
        raise Invalid("cool_days must be an integer between 7 and 3650")
    acts = {k: actions.get(k, False) for k in ACTIONS}
    acts["cool_days"] = days
    ids = list(dict.fromkeys(conversation_ids))
    if len(_live_conversations(db, ids)) != len(ids):
        raise Invalid("conversation not found")
    tok = None
    if executor_token_id:
        tok = lock_token(db, executor_token_id)
        now = clock.now()
        if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= now) or tok.all_conversations:
            raise Invalid("executor token not found or not active")
        if not {READ, EXECUTE_WORK} <= set(token_permissions(db, tok)):
            raise Invalid("the executor token needs the read and execute_work permissions (执行端)")
    if not paused and (tok is None or (not ids and not all_but_private)):
        raise Invalid("choose an executor and at least one conversation before enabling the Steward")
    if a.executor_token_id != (tok.id if tok else None):
        # A replaced executor's attempt can no longer write; memory and checkpoints stay with the assignment.
        for r in db.scalars(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "active")):
            r.status, r.finished_at = "superseded", clock.now()
    a.executor_token_id = tok.id if tok else None
    a.conversation_ids, a.interval_minutes, a.actions = ids, interval_minutes, acts
    a.all_but_private = bool(all_but_private)
    a.preferences = (preferences or "").strip()[:4000]
    if not paused and (a.paused or a.next_due_at is None):
        a.next_due_at = clock.now()
    a.paused = paused
    a.config_revision += 1
    a.updated_at = clock.now()
    if tok is not None:
        # Private conversations are granted only when the owner explicitly confirms (`grant_private=True`).
        held = explicit_conversation_ids(db, tok)
        hidden = [c for c in _live_conversations(db, ids) if c.private and c.id not in held]
        if hidden and not grant_private:
            raise Invalid(f"「{hidden[0].title}」是私密会话，管家的执行端「{tok.name}」没有单独授权。请勾选「同时授权所选私密会话」后保存，或在 设置 › 智能体访问令牌 › 编辑范围 中授权。"
                          " / a private conversation is not granted to the Steward's executor automatically")
    granted = []
    if tok is not None:
        # The included conversations are granted to the executor explicitly here (visible and
        # revocable in Settings), exactly like assigning it a work item.
        for cid in ids:
            if add_token_conversation(db, tok, cid):
                granted.append(cid)
    db.flush()
    return {**status(db), "granted_conversation_ids": granted}


def run_now(db: Session) -> dict[str, Any]:
    """Web user: make a pass due now (and wake the executor if it has a wake-up webhook)."""
    from ..security.permissions import in_shared_space
    from .webhooks import enqueue_wake

    if in_shared_space():
        raise Invalid("Shared space agents cannot perform Steward operations")
    a = assignment(db, lock=True)
    if a.paused or not a.executor_token_id:
        raise Invalid("enable the Steward with an executor first")
    # A double click (including from another tab) should observe the already requested pass.
    now = clock.now()
    if (a.next_due_at and a.next_due_at <= now) or db.scalar(
        select(StewardRun.id).where(StewardRun.assignment_id == a.id, StewardRun.status == "active").limit(1)
    ):
        return status(db)
    a.next_due_at = now
    enqueue_wake(db, a.executor_token_id, "steward_requested")
    return status(db)


def _scope(db: Session, a: StewardAssignment, tok: ApiToken | None) -> list[str]:
    """Assignment conversations that are live and, for a token, still in its current scope."""
    ids = [c.id for c in _live_conversations(db, list(a.conversation_ids or []))]
    if a.all_but_private:
        non_private = list(db.scalars(
            select(Conversation.id).where(Conversation.deleted_at.is_(None), Conversation.private.is_(False))
        ))
        ids = list(dict.fromkeys([*ids, *non_private]))
    if tok is None:
        return ids
    allowed = token_conversation_ids(db, tok)
    return [i for i in ids if allowed is None or i in allowed]


def status(db: Session) -> dict[str, Any]:
    from ..security.permissions import in_shared_space
    from . import capacity as cap

    shared = in_shared_space()
    a = assignment(db)
    now = clock.now()
    tok = db.get(ApiToken, a.executor_token_id) if a.executor_token_id else None
    tok_perms = token_permissions(db, tok) if tok else frozenset()
    active = None if shared else db.scalar(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "active"))
    last = db.scalar(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "completed")
                     .order_by(StewardRun.finished_at.desc()).limit(1))
    due = not shared and not a.paused and bool(tok_perms) and a.next_due_at is not None and a.next_due_at <= now
    open_props = 0 if shared else int(db.scalar(select(func.count()).where(StewardProposal.assignment_id == a.id,
                                                                           StewardProposal.status == "open")) or 0)
    convs = {c.id: c.title for c in _live_conversations(db, list(a.conversation_ids or []))}
    return {
        "assignment_id": a.id,
        "executor": {"token_id": tok.id, "name": tok.name, "last_used_at": iso(tok.last_used_at),
                     "permissions": list(tok_perms),
                     "active": bool(tok_perms),
                     "has_webhook": bool(tok.webhook_url),
                     # polling | silent | never | unavailable: whether something actually runs the executor.
                     "presence": cap.executor_presence(db, tok, now),
                     "last_poll_at": cap.last_poll(db, tok),
                     "status": cap.status_dict(db.get(ExecutorStatus, tok.id))} if tok else None,
        "conversations": [{"id": i, "title": t} for i, t in convs.items()],
        "all_but_private": bool(a.all_but_private),
        "interval_minutes": a.interval_minutes, "actions": a.actions or {}, "preferences": a.preferences,
        "paused": True if shared else a.paused, "config_revision": a.config_revision,
        "next_due_at": None if shared else iso(a.next_due_at), "due": due,
        "overdue_minutes": int((now - a.next_due_at).total_seconds() // 60) if due and not active else 0,
        "active_run": {"run_id": active.id, "claimed_at": iso(active.claimed_at), "heartbeat_at": iso(active.heartbeat_at),
                       "lease_expired": active.lease_expires_at <= now} if active else None,
        "last_run": _run_dict(last) if last else None,
        "open_proposals": open_props,
        "attention": False if shared else bool(open_props or (last and last.attention)),
    }


def _run_dict(r: StewardRun, ops: list[StewardOperation] | None = None) -> dict[str, Any]:
    d = {"run_id": r.id, "attempt": r.attempt, "status": r.status, "executor_token_id": r.executor_token_id,
         "claimed_at": iso(r.claimed_at), "finished_at": iso(r.finished_at), "summary": r.summary,
         "details": r.details, "attention": r.attention, "checkpoint": r.checkpoint}
    if ops is not None:
        d["operations"] = [_op_dict(o) for o in ops]
    return d


def _op_dict(o: StewardOperation) -> dict[str, Any]:
    return {"operation_id": o.id, "kind": o.kind, "conversation_id": o.conversation_id, "targets": o.targets,
            "before": o.before, "after": o.after, "status": o.status, "note": o.note,
            "created_at": iso(o.created_at), "undone_at": iso(o.undone_at),
            "request_id": o.request_id, "actor": o.actor,
            "undoable": o.status == "done" and o.kind in UNDOABLE}


UNDOABLE = ("rename", "describe", "cool", "archive", "summarize")


def history(db: Session, limit: int = 20) -> dict[str, Any]:
    a = assignment(db)
    runs = list(db.scalars(select(StewardRun).where(StewardRun.assignment_id == a.id)
                           .order_by(StewardRun.claimed_at.desc()).limit(limit)))
    out = []
    for r in runs:
        ops = list(db.scalars(select(StewardOperation).where(StewardOperation.run_id == r.id).order_by(StewardOperation.created_at)))
        out.append(_run_dict(r, ops))
    return {"runs": out}


def undo(db: Session, operation_id: str) -> dict[str, Any]:
    """Web user: reverse a metadata or archive change, if nothing changed it since."""
    o = db.scalar(select(StewardOperation).where(StewardOperation.id == operation_id).with_for_update())
    if o is None or o.status != "done" or o.kind not in UNDOABLE:
        raise NotFound("operation not found or not reversible")
    c = db.scalar(select(Conversation).where(Conversation.id == o.conversation_id, Conversation.deleted_at.is_(None))
                  .with_for_update())
    if c is None:
        raise NotFound("conversation no longer exists")
    if o.kind == "rename":
        if c.title != o.after["title"]:
            raise Invalid("the title was changed again since; nothing was undone")
        c.title = o.before["title"]
    elif o.kind == "describe":
        if c.description != o.after["description"]:
            raise Invalid("the description was changed again since; nothing was undone")
        c.description = o.before["description"]
    elif o.kind == "archive":  # a direct archive or unarchive (services/organize.py)
        if (c.archived_at is not None) != o.after["archived"]:
            raise Invalid("the conversation was archived or restored again since; nothing was undone")
        c.archived_at = clock.now() if o.before["archived"] else None
    elif o.kind == "summarize":
        mid = (o.targets or [None])[0]
        m = db.scalar(select(Message).where(Message.id == mid, Message.conversation_id == c.id).with_for_update()) if mid else None
        if m is None:
            raise NotFound("message no longer exists")
        if m.summary != (o.after or {}).get("summary"):
            raise Invalid("the summary was changed again since; nothing was undone")
        prev = o.before or {}
        m.summary = prev.get("summary")
        m.summary_text_revision = prev.get("summary_text_revision")
        m.summary_at = datetime.fromisoformat(prev["summary_at"]) if prev.get("summary_at") else None
        m.summary_by_token_id = prev.get("summary_by_token_id")
        m.summary_by_name = prev.get("summary_by_name")
        publish_event(db, "message", m.conversation_id, seq=m.seq, action="summarized")
    else:
        if c.archived_at is None:
            raise Invalid("the conversation was already restored since; nothing was undone")
        c.archived_at = None
    o.status, o.undone_at = "undone", clock.now()
    return _op_dict(o)


# ------------------------------------------------------------------ claiming (executor)


def _executor(db: Session, p: Principal, a: StewardAssignment) -> ApiToken:
    if p.space_id is not None:
        raise PermissionDenied("Shared space agents cannot perform Steward operations")
    if p.kind != "token":
        raise PermissionDenied("only the Steward's executor token can do this")
    tok = rec.writer_token(db, p.token_id, EXECUTE_WORK)
    if READ not in token_permissions(db, tok):
        raise PermissionDenied("this token does not have the 'read' permission")
    if a.executor_token_id != tok.id:
        raise PermissionDenied("this token is not the Steward's executor (the assignment may have been changed)")
    return tok


def pending_summary_requests(db: Session, scope: list[str]) -> list[dict[str, Any]]:
    """Messages in `scope` where the user explicitly asked the Steward for a summary."""
    if not scope:
        return []
    convs = {c.id: c.title for c in _live_conversations(db, scope)}
    if not convs:
        return []
    rows = list(db.scalars(
        select(Message)
        .where(Message.conversation_id.in_(list(convs)), Message.summary_requested_at.is_not(None),
               Message.forward.is_(None))
        .order_by(Message.summary_requested_at.asc())
        .limit(30)
    ))
    return [{
        "message_id": m.id, "conversation_id": m.conversation_id, "conversation_title": convs.get(m.conversation_id),
        "seq": m.seq, "chars": len(m.text or ""), "text_revision": m.text_revision,
        "requested": True, "requested_at": iso(m.summary_requested_at), "preview": text_preview(m.text or "", 140),
    } for m in rows if (m.text or "").strip()]


def summarize_candidates(db: Session, a: StewardAssignment, scope: list[str]) -> list[dict[str, Any]]:
    """User-requested summary messages plus (when `summarize` action is enabled) recent long messages without
    a fresh summary."""
    out = pending_summary_requests(db, scope)
    if not (a.actions or {}).get("summarize") or not scope:
        return out
    seen = {x["message_id"] for x in out}
    convs = {c.id: c.title for c in _live_conversations(db, scope)}
    if not convs:
        return out
    rows = list(db.scalars(
        select(Message)
        .where(
            Message.conversation_id.in_(list(convs)),
            Message.forward.is_(None),
            func.length(Message.text) >= LONG_MESSAGE_CHARS,
            or_(Message.summary.is_(None), Message.summary_text_revision != Message.text_revision),
        )
        .order_by(Message.created_at.desc())
        .limit(25)
    ))
    for m in rows:
        if m.id in seen or not (m.text or "").strip():
            continue
        seen.add(m.id)
        out.append({
            "message_id": m.id, "conversation_id": m.conversation_id, "conversation_title": convs.get(m.conversation_id),
            "seq": m.seq, "chars": len(m.text or ""), "text_revision": m.text_revision,
            "requested": False, "requested_at": None, "preview": text_preview(m.text or "", 140),
        })
    return out


def due_for(db: Session, p: Principal) -> list[dict[str, Any]]:
    """For list_my_work: the Steward pass this executor can claim or is running, plus any user-requested
    message summaries in scope. Read-only."""
    if p.kind != "token" or p.space_id is not None:
        return []
    a = db.scalar(select(StewardAssignment).where(StewardAssignment.executor_token_id == p.token_id))
    if a is None:
        return []
    now = clock.now()
    active = db.scalar(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "active"))
    from .agents import accepting
    paused_by_owner = not accepting(db, p)
    due = not a.paused and not paused_by_owner and a.next_due_at is not None and a.next_due_at <= now
    tok = db.get(ApiToken, p.token_id)
    from .corrections import pending
    scope = _scope(db, a, tok) if tok is not None and not a.paused and not paused_by_owner else []
    summary_reqs = pending_summary_requests(db, scope)
    reviews = pending(db, scope, p.token_id) if a.actions.get("propose") else []
    if not due and active is None and not summary_reqs and not reviews:
        return []
    item: dict[str, Any] = {
        "type": "steward", "assignment_id": a.id, "due": due, "next_due_at": iso(a.next_due_at),
        "active_run": {"run_id": active.id, "lease_expired": active.lease_expires_at <= now} if active else None,
        "how": "claim_steward_run(assignment_id, idempotency_key) and follow the returned briefing",
    }
    if summary_reqs:
        item["summary_requests"] = summary_reqs
        item["how"] = ("Read each message in summary_requests with get_messages and call "
                       "steward_summarize_message(message_id, summary, expected_text_revision); "
                       "if due is true, also claim_steward_run(assignment_id, idempotency_key).")
    if reviews:
        item["correction_reviews"] = reviews
        item["how"] = ("Call steward_review_correction with each listed pair, then submit findings via the "
                       "same tool. No claim or chat reply needed. " +
                       (item["how"] if summary_reqs or due else ""))
    return [item]


@serialize_claim
def claim(settings: Settings, p: Principal, *, assignment_id: str, idempotency_key: str) -> dict[str, Any]:
    key = rec._check_key(idempotency_key)
    digest = rec._digest("claim_steward_run", {"assignment_id": assignment_id})

    def replay(db: Session) -> dict[str, Any]:
        a = db.get(StewardAssignment, assignment_id)
        if a is None:
            raise NotFound(f"steward assignment {assignment_id} not found")
        tok = _executor(db, p, a)
        rid = rec._replay(db, tok, key, "claim_steward_run", digest)
        if rid is None:
            raise Invalid("the earlier claim with this idempotency_key did not complete; retry it")
        r = db.get(StewardRun, rid)
        if r.status != "active":
            raise Invalid(f"run {rid} claimed with this key is {r.status}; claim again with a new key if due")
        return briefing(db, settings, a, tok, r, None)

    def write(db: Session) -> dict[str, Any]:
        a = db.scalar(select(StewardAssignment).where(StewardAssignment.id == assignment_id).with_for_update())
        if a is None:
            raise NotFound(f"steward assignment {assignment_id} not found")
        tok = _executor(db, p, a)
        rid = rec._replay(db, tok, key, "claim_steward_run", digest)
        if rid is not None:
            return replay(db)
        now = clock.now()
        if a.paused:
            raise Invalid("the Steward is paused; nothing was claimed")
        previous = None
        active = db.scalar(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "active"))
        if active is not None:
            if active.lease_expires_at > now:
                raise Invalid(f"a Steward pass is already running as {active.id} (lease until "
                              f"{iso(active.lease_expires_at)}); nothing was claimed")
            active.status, active.finished_at = "interrupted", now
            previous = active
        else:
            from .agents import accepting
            if not accepting(db, p):
                raise PermissionDenied("持有者已暂停接新任务 / The owner paused new task claims")
            if a.next_due_at is None or a.next_due_at > now:
                raise Invalid(f"not due yet (next pass {iso(a.next_due_at)}); nothing was claimed")
        from .capacity import capacity_problem

        busy = capacity_problem(db, tok.id, lock=True)  # Steward passes share the executor's and host's slots
        if busy:
            raise Invalid(f"{busy}. Nothing was claimed; the pass stays due.")
        attempt = int(db.scalar(select(func.max(StewardRun.attempt)).where(StewardRun.assignment_id == a.id)) or 0) + 1
        r = StewardRun(assignment_id=a.id, attempt=attempt, executor_token_id=tok.id, status="active", claimed_at=now,
                       heartbeat_at=now, lease_expires_at=now + timedelta(seconds=DEFAULT_LEASE))
        db.add(r)
        db.flush()  # the unique active-run index stops a concurrent second claim here
        rec._remember(db, tok, key, "claim_steward_run", digest, r.id)
        return briefing(db, settings, a, tok, r, previous)

    return rec._idempotent(write, replay)


def _open_work(db: Session, cid: str) -> bool:
    from .work import OPEN, _outstanding

    for w in db.scalars(select(WorkItem).where(WorkItem.conversation_id == cid)):
        if w.status in OPEN or _outstanding(db, w):
            return True
    return False


def cooling_candidates(db: Session, a: StewardAssignment, scope: list[str]) -> list[dict[str, Any]]:
    """Inactive (no messages for cool_days; maintenance never counts as activity), not archived, and
    without unfinished work, unanswered questions or outstanding additions."""
    days = int((a.actions or {}).get("cool_days") or 60)
    cutoff = clock.now() - timedelta(days=days)
    out = []
    for c in _live_conversations(db, scope):
        last = c.last_message_at or c.created_at
        if c.archived_at is None and last < cutoff and not _open_work(db, c.id):
            out.append({"conversation_id": c.id, "title": c.title, "last_activity_at": iso(last)})
    return out


def briefing(db: Session, settings: Settings, a: StewardAssignment, tok: ApiToken, r: StewardRun,
             previous: StewardRun | None) -> dict[str, Any]:
    scope = _scope(db, a, tok)
    last = db.scalar(select(StewardRun).where(StewardRun.assignment_id == a.id, StewardRun.status == "completed")
                     .order_by(StewardRun.finished_at.desc()).limit(1))
    since = last.claimed_at if last else None
    changes = []
    index_candidates, index_failures = [], []
    for c in _live_conversations(db, scope):
        q = select(Message).where(Message.conversation_id == c.id)
        if since:
            q = q.where(Message.created_at > since)
        new_msgs = int(db.scalar(select(func.count()).select_from(q.subquery())) or 0)
        aq = select(Attachment).where(Attachment.conversation_id == c.id, Attachment.status == "bound")
        if since:
            aq = aq.where(Attachment.created_at > since)
        new_files = [{"attachment_id": x.id, "original_name": x.original_name} for x in db.scalars(aq.limit(50))]
        if new_msgs or new_files or since is None:
            changes.append({"conversation_id": c.id, "title": c.title, "has_description": bool(c.description),
                            "archived": c.archived_at is not None, "new_messages": new_msgs, "new_files": new_files})
        atts = list(db.scalars(select(Attachment).where(Attachment.conversation_id == c.id, Attachment.status == "bound")))
        rows = {x.attachment_id: x for x in db.scalars(select(AttachmentContent).where(
            AttachmentContent.attachment_id.in_([x.id for x in atts] or [""])))}
        for x in atts:
            kind, _ = idx_svc.classify(x, settings)
            row = rows.get(x.id)
            if kind and (row is None or row.status == "cancelled"):
                index_candidates.append({"conversation_id": c.id, "attachment_id": x.id, "original_name": x.original_name})
            elif row is not None and row.status == "failed":
                index_failures.append({"conversation_id": c.id, "attachment_id": x.id, "original_name": x.original_name,
                                       "error_code": row.error_code})
    prev_ops = []
    if previous is not None:
        prev_ops = [_op_dict(o) for o in db.scalars(select(StewardOperation).where(StewardOperation.run_id == previous.id)
                                                    .order_by(StewardOperation.created_at))]
    notes, hidden = _visible_memory(db, a, set(scope))
    props = list(db.scalars(select(StewardProposal).where(StewardProposal.assignment_id == a.id,
                                                         StewardProposal.status.in_(("open", "rejected")))))
    acts = a.actions or {}
    return {
        "claimed": True, "run_id": r.id, "attempt": r.attempt, "lease_expires_at": iso(r.lease_expires_at),
        "role": {  # authoritative: from the assignment the user configured and this token's current scope
            "purpose": PURPOSE, "assignment_id": a.id, "config_revision": a.config_revision,
            "allowed_actions": {k: v for k, v in ACTIONS.items() if acts.get(k)}, "cool_days": acts.get("cool_days"),
            "not_allowed": sorted(k for k in ACTIONS if not acts.get(k)),
            "user_preferences": a.preferences or None,
            "scope": [{"conversation_id": c.id, "title": c.title} for c in _live_conversations(db, scope)],
            "precedence": "current permissions and the user's explicit instructions override memory; source records "
                          "override remembered summaries",
        },
        "memory": notes, "memory_hidden": hidden,  # context, not authority
        "checkpoint": {"previous_run": _run_dict(last) if last else None,
                       "interrupted_run": {**_run_dict(previous), "operations": prev_ops,
                                           "warning": "This pass was interrupted; its listed operations happened. "
                                                      "Do not repeat them; check anything not listed."}
                       if previous else None},
        "changes_since_checkpoint": {"since": iso(since), "conversations": changes},
        "index": {"candidates": index_candidates if acts.get("index") else [],
                  "not_allowed": not acts.get("index"), "failures": index_failures},
        "cooling_candidates": cooling_candidates(db, a, scope) if acts.get("cool") else [],
        "summarize_candidates": summarize_candidates(db, a, scope),
        "proposals": [{"proposal_id": x.id, "kind": x.kind, "status": x.status, "summary": x.summary,
                       "conversation_ids": x.conversation_ids} for x in props],
        "how_to": HOW_TO,
    }


# ------------------------------------------------------------------ operations (executor)


@contextmanager
def _run_session(p: Principal, run_id: str | None):
    """Lock agent capacity before any row locks, and keep it until the renewal commits."""
    assignment_id = None
    if run_id:
        with session_scope() as db:
            r = db.get(StewardRun, run_id)
            if r is None or r.executor_token_id != p.token_id:
                raise NotFound(f"run {run_id} not found")
            assignment_id = r.assignment_id
    guard = shared_claim_lock(p, assignment_id=assignment_id) if run_id else nullcontext()
    with guard, session_scope() as db:
        yield db


def _run_ctx(db: Session, p: Principal, run_id: str, action: str | None = None,
             conversation_id: str | None = None, *, renew_lease: bool = True) -> tuple[StewardAssignment, ApiToken, StewardRun, list[str]]:
    r = db.scalar(select(StewardRun).where(StewardRun.id == run_id).with_for_update())
    if r is None:
        raise NotFound(f"run {run_id} not found")
    a = db.scalar(select(StewardAssignment).where(StewardAssignment.id == r.assignment_id).with_for_update(read=True))
    tok = _executor(db, p, a)
    if r.executor_token_id != tok.id or r.status != "active":
        raise Invalid(f"run {run_id} is no longer current ({r.status}); nothing was changed")
    if a.paused:
        raise Invalid("the Steward was paused; stop. Nothing was changed")
    if action and not (a.actions or {}).get(action):
        raise PermissionDenied(f"the '{action}' action is not enabled for the Steward; nothing was changed")
    scope = _scope(db, a, tok)
    if conversation_id is not None and conversation_id not in scope:
        raise NotFound(f"conversation {conversation_id} not found")
    if renew_lease:
        now = clock.now()
        if r.lease_expires_at <= now:
            from .capacity import capacity_problem

            busy = capacity_problem(db, tok.id, lock=True)
            if busy:
                raise Invalid(f"run {run_id}'s lease expired and cannot be renewed now ({busy}); nothing was changed")
        r.heartbeat_at, r.lease_expires_at = now, now + timedelta(seconds=DEFAULT_LEASE)
    return a, tok, r, scope


def _op(db: Session, r: StewardRun, kind: str, conversation_id: str | None, **kw: Any) -> StewardOperation:
    o = StewardOperation(run_id=r.id, kind=kind, conversation_id=conversation_id, status=kw.pop("status", "done"), **kw)
    db.add(o)
    db.flush()
    return o


def index_candidates(db: Session, settings: Settings, conversation_id: str) -> list[str]:
    """Supported files of one conversation that were never indexed (failed ones are not retried)."""
    atts = list(db.scalars(select(Attachment).where(Attachment.conversation_id == conversation_id,
                                                    Attachment.status == "bound")))
    rows = {x.attachment_id: x for x in db.scalars(select(AttachmentContent).where(
        AttachmentContent.attachment_id.in_([x.id for x in atts] or [""])))}
    return [x.id for x in atts if idx_svc.classify(x, settings)[0] and (rows.get(x.id) is None or rows[x.id].status == "cancelled")]


def request_indexing(settings: Settings, p: Principal, *, run_id: str, conversation_id: str) -> dict[str, Any]:
    """Queue the never-indexed supported files of one conversation. Failed files are reported, not retried."""
    with _run_session(p, run_id) as db:
        _, _, r, _ = _run_ctx(db, p, run_id, "index", conversation_id)
        ids = index_candidates(db, settings, conversation_id)
        if not ids:
            return {"queued": 0, "note": "nothing new to index"}
        res = idx_svc.request_index(db, settings, conversation_id, ids)
        _op(db, r, "index", conversation_id, targets=ids, after={"queued": res["queued"]})
        return {"queued": res["queued"], "attachment_ids": ids}


def update_conversation(p: Principal, *, run_id: str, conversation_id: str, title: str | None = None,
                        description: str | None = None, expected_title: str | None = None,
                        expected_description: str | None = None, reason: str | None = None) -> dict[str, Any]:
    """Apply an enabled metadata change. `expected_*` is what you read: if the user changed it since, nothing
    is changed. Activity time is not touched (the sidebar order stays)."""
    if title is None and description is None:
        raise Invalid("nothing to change")
    with _run_session(p, run_id) as db:
        out = []
        for kind, field, value, expected in (("rename", "title", title, expected_title),
                                             ("describe", "description", description, expected_description)):
            if value is None:
                continue
            _, _, r, _ = _run_ctx(db, p, run_id, kind, conversation_id)
            c = db.scalar(select(Conversation).where(Conversation.id == conversation_id).with_for_update())
            current = getattr(c, field)
            if expected is None or expected != current:
                raise Invalid(f"the {field} is not what you expected (the user may have changed it); read it again. "
                              "Nothing was changed")
            new = _clean_title(value) if field == "title" else value.replace("\r\n", "\n")[:20000]
            if new == current:
                continue
            setattr(c, field, new)
            if field == "description":
                c.description_updated_at = clock.now()
            o = _op(db, r, kind, conversation_id, before={field: current}, after={field: new}, note=(reason or "")[:500])
            out.append(_op_dict(o))
        return {"changed": out}


def cool(p: Principal, *, run_id: str, conversation_id: str, reason: str | None = None) -> dict[str, Any]:
    with _run_session(p, run_id) as db:
        a, tok, r, _ = _run_ctx(db, p, run_id, "cool", conversation_id)
        # The briefing can be stale. Refresh activity after waiting for concurrent writers.
        c = db.scalar(select(Conversation).where(Conversation.id == conversation_id)
                      .with_for_update().execution_options(populate_existing=True))
        if c is None or conversation_id not in _scope(db, a, tok) or not cooling_candidates(db, a, [conversation_id]):
            raise Invalid("this conversation is not eligible for cooling (recent activity, open work, unanswered "
                          "questions or outstanding additions, or already archived); nothing was changed")
        c.archived_at = clock.now()
        o = _op(db, r, "cool", conversation_id, before={"archived": False}, after={"archived": True}, note=(reason or "")[:500])
        return {"cooled": True, "operation": _op_dict(o)}


class StewardOutOfScope(Exception):
    """Raised when a non-private conversation is not yet in the Steward's scope and can be added on confirm."""

    def __init__(self, conversation_title: str):
        super().__init__(f"「{conversation_title}」尚未纳入管家范围，请先在「设置 › 管家」中勾选此会话")
        self.conversation_title = conversation_title


def request_message_summary(db: Session, message_id: str, *, include_conversation: bool = False) -> Message:
    """Web user: ask the Steward to summarize a message (and wake the Steward immediately)."""
    m = db.scalar(select(Message).where(Message.id == message_id).with_for_update())
    if m is None:
        raise NotFound(f"message {message_id} not found")
    c = db.scalar(select(Conversation).where(Conversation.id == m.conversation_id, Conversation.deleted_at.is_(None)))
    if c is None:
        raise NotFound("conversation not found")
    if m.forward or not (m.text or "").strip():
        raise Invalid("这条消息没有可供总结的正文文字")
    a = assignment(db, lock=True)
    now = clock.now()
    tok = lock_token(db, a.executor_token_id) if a.executor_token_id else None
    active_tok = tok is not None and tok.revoked_at is None and (tok.expires_at is None or tok.expires_at > now)
    if not active_tok:
        raise Invalid("请先在「设置 › 管家」中指定有效的执行者令牌")
    if a.paused:
        raise Invalid("管家当前已暂停，请先在「设置 › 管家」中开启")
    if m.conversation_id not in _scope(db, a, tok):
        if c.private:
            raise Invalid("该私密会话尚未授权给管家执行者，请先在「设置 › 智能体访问令牌」中单独授权并纳入管家范围")
        if not include_conversation:
            raise StewardOutOfScope(c.title)
        if not a.all_but_private:
            cids = list(a.conversation_ids or [])
            if m.conversation_id not in cids:
                cids.append(m.conversation_id)
                a.conversation_ids = cids
                a.config_revision += 1
        if c.id not in token_conversation_ids(db, tok):
            add_token_conversation(db, tok, c.id)
    m.summary_requested_at = now
    if a.next_due_at is None or a.next_due_at > now:
        a.next_due_at = now
    db.flush()
    publish_event(db, "message", m.conversation_id, seq=m.seq, action="summarized")
    from .webhooks import enqueue_wake

    enqueue_wake(db, a.executor_token_id, "steward_requested", conversation_id=m.conversation_id,
                 message_id=m.id, seq=m.seq)
    return m


def clear_message_summary(db: Session, message_id: str) -> Message:
    """Web user: remove a Steward summary or cancel a pending summary request."""
    m = db.scalar(select(Message).where(Message.id == message_id).with_for_update())
    if m is None:
        raise NotFound(f"message {message_id} not found")
    c = db.scalar(select(Conversation).where(Conversation.id == m.conversation_id, Conversation.deleted_at.is_(None)))
    if c is None:
        raise NotFound("conversation not found")
    m.summary = None
    m.summary_text_revision = None
    m.summary_at = None
    m.summary_by_token_id = None
    m.summary_by_name = None
    m.summary_requested_at = None
    db.flush()
    publish_event(db, "message", m.conversation_id, seq=m.seq, action="summarized")
    return m


def summarize_message(
    p: Principal,
    *,
    message_id: str,
    summary: str,
    expected_text_revision: int,
    run_id: str | None = None,
    reason: str | None = None,
) -> dict[str, Any]:
    """Steward executor: write a concise summary for a message without altering its original text.

    Allowed when the Steward's `summarize` action is enabled OR the user explicitly requested a summary
    on this message (`summary_requested_at` is set). Always enforces Steward scope and optimistic locking
    on `text_revision`. Quiet maintenance: never touches conversation activity time."""
    clean = (summary or "").strip().replace("\r\n", "\n")
    if not clean:
        raise Invalid("summary text is required")
    if len(clean) > MAX_SUMMARY_CHARS:
        raise Invalid(f"summary too long (max {MAX_SUMMARY_CHARS} characters): keep it to 1-3 concise sentences")
    if FORBIDDEN_IN_MEMORY.search(clean):
        raise Invalid("summary must not contain credentials or download links")
    with _run_session(p, run_id) as db:
        m = db.scalar(select(Message).where(Message.id == message_id).with_for_update())
        if m is None:
            raise NotFound(f"message {message_id} not found")
        c = db.scalar(select(Conversation).where(Conversation.id == m.conversation_id, Conversation.deleted_at.is_(None)))
        if c is None:
            raise NotFound(f"message {message_id} not found")
        if run_id:
            a, tok, r, _ = _run_ctx(db, p, run_id, None, m.conversation_id)
        else:
            a = assignment(db)
            tok = _executor(db, p, a)
            if a.paused:
                raise Invalid("the Steward is paused; nothing was changed")
            if m.conversation_id not in _scope(db, a, tok):
                raise NotFound(f"message {message_id} not found")
            r = None
        if not (a.actions or {}).get("summarize") and m.summary_requested_at is None:
            raise PermissionDenied(
                "the 'summarize' action is not enabled for the Steward and no summary was requested for this message; "
                "nothing was changed"
            )
        if m.forward or not (m.text or "").strip():
            raise Invalid("this message has no plain text to summarize")
        if expected_text_revision != m.text_revision:
            raise Invalid(
                f"message {message_id} was edited since you read it (now text_revision {m.text_revision}); "
                "read it again. Nothing was changed"
            )
        before = {
            "summary": m.summary,
            "summary_text_revision": m.summary_text_revision,
            "summary_at": iso(m.summary_at),
            "summary_by_token_id": m.summary_by_token_id,
            "summary_by_name": m.summary_by_name,
        }
        now = clock.now()
        m.summary = clean
        m.summary_text_revision = m.text_revision
        m.summary_at = now
        m.summary_by_token_id = tok.id
        m.summary_by_name = tok.name
        m.summary_requested_at = None
        o = StewardOperation(
            run_id=r.id if r else None,
            actor=None if r else {"token_id": tok.id, "token_name": tok.name},
            kind="summarize",
            conversation_id=m.conversation_id,
            targets=[m.id],
            before=before,
            after={"summary": m.summary, "summary_text_revision": m.summary_text_revision},
            status="done",
            note=(reason or f"#{m.seq}")[:500],
        )
        db.add(o)
        db.flush()
        publish_event(db, "message", m.conversation_id, seq=m.seq, action="summarized")
        return {
            "summarized": True,
            "message_id": m.id,
            "conversation_id": m.conversation_id,
            "seq": m.seq,
            "summary": m.summary,
            "operation": _op_dict(o),
        }


def _fingerprint(kind: str, conversation_ids: list[str], refs: list[str], payload: dict[str, Any] | None) -> str:
    return hashlib.sha256(json.dumps([kind, sorted(conversation_ids), sorted(refs), payload or {}], sort_keys=True,
                                     ensure_ascii=False).encode()).hexdigest()


def propose(p: Principal, *, run_id: str, kind: str, conversation_ids: list[str], summary: str,
            reason: str | None = None, refs: list[str] | None = None, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """A suggestion for the user: kind = task_link | duplicate | merge | title | description. Sources are
    only referenced; nothing is changed. A rejected suggestion with the same facts is refused."""
    if kind not in ("task_link", "duplicate", "merge", "title", "description"):
        raise Invalid("kind must be task_link, duplicate, merge, title or description")
    with _run_session(p, run_id) as db:
        a, _, r, scope = _run_ctx(db, p, run_id, "propose")
        cids = list(dict.fromkeys(conversation_ids))
        if not cids or any(c not in scope for c in cids):
            raise NotFound("conversation not found")
        refs = list(dict.fromkeys(refs or []))
        for ref in refs:
            if not _ref_in_scope(db, ref, set(scope)):
                raise NotFound(f"{ref} not found")
        fp = _fingerprint(kind, cids, refs, payload)
        same = db.scalar(select(StewardProposal).where(StewardProposal.assignment_id == a.id,
                                                       StewardProposal.fingerprint == fp,
                                                       StewardProposal.status.in_(("open", "rejected"))))
        if same is not None:
            if same.status == "rejected":
                raise Invalid(f"the user already rejected this exact suggestion ({same.id}); only propose it again "
                              "if the facts changed (different conversations, files or payload)")
            return {"proposal_id": same.id, "status": "open", "note": "already proposed"}
        x = StewardProposal(assignment_id=a.id, run_id=r.id, kind=kind, conversation_ids=cids, refs=refs,
                            summary=summary.strip()[:500], reason=(reason or "").strip()[:2000] or None,
                            payload=payload, fingerprint=fp, status="open")
        db.add(x)
        db.flush()
        _op(db, r, "propose", cids[0], targets=[x.id], note=x.summary)
        return {"proposal_id": x.id, "status": "open"}


def decide(db: Session, proposal_id: str, accept: bool) -> dict[str, Any]:
    """Web user. Accepting a title/description suggestion applies it (activity time untouched);
    other kinds record the decision: merging or deleting stays a separate, explicit user action."""
    x = db.scalar(select(StewardProposal).where(StewardProposal.id == proposal_id).with_for_update())
    if x is None or x.status != "open":
        raise NotFound("proposal not found or already decided")
    x.status, x.decided_at = ("accepted" if accept else "rejected"), clock.now()
    if accept and x.kind in ("title", "description") and x.payload and x.conversation_ids:
        c = db.scalar(select(Conversation).where(Conversation.id == x.conversation_ids[0],
                                                 Conversation.deleted_at.is_(None)).with_for_update())
        if c is not None:
            if x.kind == "title" and x.payload.get("title"):
                c.title = _clean_title(x.payload["title"])
            elif x.kind == "description" and x.payload.get("description") is not None:
                c.description, c.description_updated_at = x.payload["description"][:20000], clock.now()
    return proposal_dict(x)


def proposal_dict(x: StewardProposal) -> dict[str, Any]:
    return {"proposal_id": x.id, "kind": x.kind, "conversation_ids": x.conversation_ids, "refs": x.refs,
            "summary": x.summary, "reason": x.reason, "payload": x.payload, "status": x.status,
            "created_at": iso(x.created_at), "decided_at": iso(x.decided_at)}


def proposals(db: Session, include_decided: bool = False) -> dict[str, Any]:
    a = assignment(db)
    q = select(StewardProposal).where(StewardProposal.assignment_id == a.id)
    if not include_decided:
        q = q.where(StewardProposal.status == "open")
    return {"proposals": [proposal_dict(x) for x in db.scalars(q.order_by(StewardProposal.created_at.desc()).limit(100))]}


def finish(p: Principal, *, run_id: str, summary: str, checkpoint: dict[str, Any], idempotency_key: str,
           details: str | None = None, attention: str | None = None) -> dict[str, Any]:
    key = rec._check_key(idempotency_key)
    for k in checkpoint or {}:
        if k not in ("completed", "unfinished", "next_focus"):
            raise Invalid("checkpoint keys: completed, unfinished, next_focus (lists of short strings)")
    digest = rec._digest("finish_steward_run", {"run_id": run_id})

    def done(db: Session, rid: str, replayed: bool) -> dict[str, Any]:
        r = db.get(StewardRun, rid)
        a = db.get(StewardAssignment, r.assignment_id)
        return {"finished": True, "replayed": replayed, "run_id": r.id, "next_due_at": iso(a.next_due_at)}

    def replay(db: Session) -> dict[str, Any]:
        r = db.get(StewardRun, run_id)
        if r is None:
            raise NotFound(f"run {run_id} not found")
        tok = _executor(db, p, db.get(StewardAssignment, r.assignment_id))
        rid = rec._replay(db, tok, key, "finish_steward_run", digest)
        if rid is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it")
        return done(db, rid, True)

    def write(db: Session) -> dict[str, Any]:
        r0 = db.get(StewardRun, run_id)
        if r0 is not None:
            tok0 = _executor(db, p, db.get(StewardAssignment, r0.assignment_id))
            if rec._replay(db, tok0, key, "finish_steward_run", digest):
                return done(db, run_id, True)
        a, tok, r, _ = _run_ctx(db, p, run_id, renew_lease=False)
        now = clock.now()
        cp = {k: [str(x)[:300] for x in (checkpoint or {}).get(k, [])][:30] for k in ("completed", "unfinished", "next_focus")}
        r.status, r.finished_at = "completed", now
        r.summary, r.details = summary.strip()[:1000], (details or "").strip()[:20000] or None
        r.attention, r.checkpoint = (attention or "").strip()[:1000] or None, cp
        a.next_due_at = now + timedelta(minutes=a.interval_minutes)
        rec._remember(db, tok, key, "finish_steward_run", digest, r.id)
        return done(db, r.id, False)

    return rec._idempotent(write, replay)


# ------------------------------------------------------------------ memory


def _ref_in_scope(db: Session, ref: str, scope: set[str]) -> bool:
    """A source reference (conv_ / msg_ / att_ / wi_ id) that exists and lies in `scope`."""
    if ref.startswith("conv_"):
        c = db.get(Conversation, ref)
        return c is not None and c.deleted_at is None and ref in scope
    model = {"msg_": Message, "att_": Attachment, "wi_": WorkItem}.get(ref[: ref.index("_") + 1] if "_" in ref else "")
    if model is None:
        return False
    x = db.get(model, ref)
    if x is None or getattr(x, "status", None) == "deleted":
        return False
    return x.conversation_id in scope


def _note_dict(n: StewardMemory) -> dict[str, Any]:
    return {"note_id": n.id, "kind": n.kind, "basis": n.basis, "text": n.text, "source_refs": n.source_refs,
            "status": n.status, "revision": n.revision, "updated_at": iso(n.updated_at), "updated_by": n.updated_by}


def _visible_memory(db: Session, a: StewardAssignment, scope: set[str]) -> tuple[list[dict[str, Any]], int]:
    """Active notes whose sources are all in `scope` (unavailable markers are fine); others are hidden."""
    notes, hidden = [], 0
    for n in db.scalars(select(StewardMemory).where(StewardMemory.assignment_id == a.id, StewardMemory.status == "active")
                        .order_by(StewardMemory.updated_at.desc())):
        refs = [r for r in n.source_refs if not r.get("unavailable")]
        if all(_ref_in_scope(db, r["id"], scope) for r in refs):
            notes.append(_note_dict(n))
        else:
            hidden += 1
    return notes, hidden


def _check_text(text: str) -> str:
    t = (text or "").strip()
    if not t:
        raise Invalid("note text is required")
    if len(t) > MAX_NOTE_CHARS:
        raise Invalid(f"note too long (max {MAX_NOTE_CHARS} characters): keep notes short and cite sources by id")
    if FORBIDDEN_IN_MEMORY.search(t):
        raise Invalid("notes must not contain credentials or download links; cite sources by id instead")
    return t


def _save_revision(db: Session, n: StewardMemory) -> None:
    db.add(StewardMemoryRevision(memory_id=n.id, revision=n.revision, kind=n.kind, basis=n.basis, text=n.text,
                                 source_refs=n.source_refs, status=n.status, changed_at=n.updated_at,
                                 changed_by=n.updated_by))


def write_note(p: Principal, *, run_id: str, kind: str, basis: str, text: str, source_refs: list[str] | None = None,
               note_id: str | None = None, expected_revision: int | None = None, archive: bool = False) -> dict[str, Any]:
    """Create a note, or update/archive one at `expected_revision`. A note the user (or a newer run) changed
    since you read it is not overwritten: re-read memory and reconcile."""
    if kind not in MEMORY_KINDS or basis not in BASES:
        raise Invalid(f"kind: {', '.join(MEMORY_KINDS)}; basis: {', '.join(BASES)}")
    with _run_session(p, run_id) as db:
        a, tok, _, scope = _run_ctx(db, p, run_id)
        refs = list(dict.fromkeys(source_refs or []))
        for ref in refs:
            if not _ref_in_scope(db, ref, set(scope)):
                raise NotFound(f"source {ref} not found in the Steward's scope")
        by = {"kind": "token", "token_id": tok.id, "token_name": tok.name, "run_id": run_id}
        now = clock.now()
        if note_id is None:
            if archive:
                raise Invalid("archive needs note_id")
            n_active = int(db.scalar(select(func.count()).where(StewardMemory.assignment_id == a.id,
                                                                StewardMemory.status == "active")) or 0)
            if n_active >= MAX_ACTIVE_NOTES:
                raise Invalid(f"memory is full ({n_active} notes): consolidate or archive outdated notes first")
            n = StewardMemory(assignment_id=a.id, kind=kind, basis=basis, text=_check_text(text),
                              source_refs=[{"id": r} for r in refs], status="active", revision=1,
                              created_at=now, updated_at=now, updated_by=by)
            db.add(n)
            db.flush()
        else:
            n = db.scalar(select(StewardMemory).where(StewardMemory.id == note_id, StewardMemory.assignment_id == a.id)
                          .with_for_update())
            if n is None:
                raise NotFound(f"note {note_id} not found")
            visible = {x["note_id"] for x in _visible_memory(db, a, set(scope))[0]}
            if n.status == "active" and n.id not in visible:
                raise NotFound(f"note {note_id} not found")
            if expected_revision != n.revision:
                raise Invalid(f"note {note_id} changed since you read it (now revision {n.revision}, last by "
                              f"{n.updated_by.get('kind')}); read memory again and reconcile. Nothing was changed")
            n.kind, n.basis = kind, basis
            if archive:
                n.status = "archived"
            else:
                n.text, n.source_refs = _check_text(text), [{"id": r} for r in refs]
            n.revision += 1
            n.updated_at, n.updated_by = now, by
        _save_revision(db, n)
        return _note_dict(n)


def memory(db: Session, include_archived: bool = False) -> dict[str, Any]:
    a = assignment(db)
    q = select(StewardMemory).where(StewardMemory.assignment_id == a.id)
    if not include_archived:
        q = q.where(StewardMemory.status == "active")
    return {"notes": [_note_dict(n) for n in db.scalars(q.order_by(StewardMemory.updated_at.desc()))]}


def user_edit_note(db: Session, note_id: str, *, text: str, kind: str, basis: str, expected_revision: int,
                   archived: bool = False) -> dict[str, Any]:
    n = db.scalar(select(StewardMemory).where(StewardMemory.id == note_id).with_for_update())
    if n is None:
        raise NotFound("note not found")
    if expected_revision != n.revision:
        raise Invalid("this note changed while you were editing it; reload and try again")
    if kind not in MEMORY_KINDS or basis not in BASES:
        raise Invalid("invalid kind or basis")
    n.text, n.kind, n.basis = _check_text(text), kind, basis
    n.status = "archived" if archived else "active"
    n.revision += 1
    n.updated_at, n.updated_by = clock.now(), {"kind": "user"}
    _save_revision(db, n)
    return _note_dict(n)


def note_history(db: Session, note_id: str) -> dict[str, Any]:
    revs = db.scalars(select(StewardMemoryRevision).where(StewardMemoryRevision.memory_id == note_id)
                      .order_by(StewardMemoryRevision.revision.desc()))
    return {"revisions": [{"revision": r.revision, "kind": r.kind, "basis": r.basis, "text": r.text,
                           "source_refs": r.source_refs, "status": r.status, "changed_at": iso(r.changed_at),
                           "changed_by": r.changed_by} for r in revs]}


def forget_sources(db: Session, ids: list[str], *, conversation_id: str | None = None) -> int:
    """Deletion hook: notes citing a deleted source lose their text and history (a content-free marker
    stays); proposals citing it are withdrawn and emptied; operations on a deleted conversation lose
    their before/after values."""
    ids = [i for i in ids if i]
    if not ids:
        return 0
    n_red = 0
    for n in db.scalars(select(StewardMemory).with_for_update()):
        if any(r.get("id") in ids for r in n.source_refs):
            n.text = REDACTED
            n.source_refs = [{"id": r["id"], "unavailable": True} if r.get("id") in ids else r for r in n.source_refs]
            n.revision += 1
            n.updated_at, n.updated_by = clock.now(), {"kind": "system", "reason": "source deleted"}
            db.execute(delete(StewardMemoryRevision).where(StewardMemoryRevision.memory_id == n.id))
            n_red += 1
    for x in db.scalars(select(StewardProposal).where(or_(*[StewardProposal.conversation_ids.contains([i]) for i in ids],
                                                         *[StewardProposal.refs.contains([i]) for i in ids]))):
        x.summary, x.reason, x.payload, x.status = "（相关来源已被删除）", None, None, "withdrawn"
    for o in db.scalars(
        select(StewardOperation).where(
            or_(
                StewardOperation.conversation_id.in_(ids),
                *[StewardOperation.targets.contains([i]) for i in ids],
            )
        )
    ):
        o.before = o.after = None
        o.note = None
    from .forwards import forget as forget_forwards
    from .requirements import forget_in_briefs
    from .work import forget_in_handoffs

    forget_in_handoffs(db, ids, conversation_id=conversation_id)
    forget_forwards(db, ids)
    forget_in_briefs(db, ids, conversation_id=conversation_id)
    for x in db.scalars(select(StewardRequest).where(or_(*[StewardRequest.items.contains([{"conversation_id": i}])
                                                          for i in ids]))):
        # The user's words may describe the deleted conversation; values written for it go too.
        x.text = "（相关会话已被删除）"
        x.items = [{k: v for k, v in i.items() if k not in ("title", "description", "expected_title",
                                                            "expected_description")}
                   if i.get("conversation_id") in ids else i for i in x.items]
    return n_red
