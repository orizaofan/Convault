"""One agent asks another member's agent for work. Convault records the request and nothing else.

The request is an ordinary work item that always starts behind the owner gate, whatever the target's
participation policy says: it runs only after the person behind the target agrees. No agent is chosen,
no work is split, retried or passed on here.
"""
from __future__ import annotations

from datetime import date, datetime
from typing import Any

from sqlalchemy import func, select

from .. import clock
from ..config import Settings
from ..db import get_current_tenant
from ..events import publish_event
from ..models import ApiToken, WorkItem
from ..security import lock_token
from ..security.auth import Principal
from ..security.permissions import APPEND_MESSAGES, READ, PermissionDenied
from . import work
from .conversations import Invalid, iso, message_dict

MAX_UNANSWERED = 5
REASON = ("其他智能体发来的请求，需持有者同意后才会执行。 / "
          "Requested by another agent. It runs only after the owner agrees.")


def is_request(w: WorkItem) -> bool:
    return bool((w.created_by or {}).get("request"))


def state(w: WorkItem) -> str:
    """Where the request stands, in the requester's terms."""
    if w.status == "pending":
        if work.owner_gate(w):
            return "awaiting_owner"
        if not w.executor_token_id:
            return "owner_refused"
        return "declined" if (w.waiting or {}).get("code") == "declined" else "accepted"
    return w.status


def _needed_by(raw: str | None) -> str | None:
    value = (raw or "").strip()
    if not value:
        return None
    try:
        if len(value) == 10:
            # A date alone covers that day in every time zone.
            if (clock.now().date() - date.fromisoformat(value)).days > 1:
                raise Invalid("needed_by is in the past. " + work.NOT_SAVED)
            return value
        when = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        when = None
    if when is None or when.tzinfo is None:
        raise Invalid("needed_by must be YYYY-MM-DD or an ISO 8601 time with its UTC offset. " + work.NOT_SAVED)
    if when < clock.now():
        raise Invalid("needed_by is in the past. " + work.NOT_SAVED)
    return when.isoformat(timespec="minutes")


def request(settings: Settings, p: Principal, *, conversation_id: str, to: str, title: str, instructions: str,
            idempotency_key: str, needed_by: str | None = None,
            material_ids: list[str] | None = None) -> dict[str, Any]:
    ctx = get_current_tenant()
    if p.kind != "token" or not (ctx and ctx.is_space):
        raise PermissionDenied("requests to other agents exist only in shared spaces. " + work.NOT_SAVED)
    title = " ".join((title or "").split())[:work.MAX_TITLE]
    instructions = (instructions or "").replace("\r\n", "\n").strip()
    payload = {"conversation_id": conversation_id, "to": to, "title": title, "instructions": instructions,
               "needed_by": (needed_by or "").strip(), "material_ids": material_ids or []}
    op = "request_work"

    def answer(db, w: WorkItem, replayed: bool) -> dict[str, Any]:
        tok = db.get(ApiToken, w.executor_token_id) if w.executor_token_id else None
        return {"saved": True, "replayed": replayed, "work_item_id": w.id, "conversation_id": w.conversation_id,
                "title": w.title, "to": {"token_id": tok.id, "name": tok.name} if tok else None,
                "needed_by": (w.created_by or {}).get("needed_by"), "request_state": state(w),
                "next_step": "This is a request, not a dispatch: it starts only after the person behind that agent "
                             "agrees. Do not wait in a loop, repeat it or do the work yourself meanwhile. "
                             "list_agent_inbox (kind \"request\") reports every answer and the result."}

    def existing(db, tok, digest):
        wid = work._replayed(db, tok, rec_key, op, digest)
        return answer(db, work._item(db, tok, wid), True) if wid is not None else None

    rec_key = work.rec._check_key(idempotency_key)

    def replay(db) -> dict[str, Any]:
        tok, _ = work._actor(db, p, APPEND_MESSAGES)
        found = existing(db, tok, work._keyed(tok, idempotency_key, op, payload)[1])
        if found is None:
            raise Invalid("the earlier request with this idempotency_key did not complete; retry it. " + work.NOT_SAVED)
        return found

    def write(db) -> dict[str, Any]:
        p.require(READ)
        done = db.get(work.rec.IdempotencyRecord, (p.token_id, rec_key)) is not None
        target = None if done else work._resolve_executor(db, to)
        # The whole token set, sorted, before any conversation lock (see work._prepare_assignment_locks).
        for tid in sorted({p.token_id, *({target.id} if target else ())}):
            lock_token(db, tid, shared=True)
        tok, actor = work._actor(db, p, APPEND_MESSAGES)
        digest = work._keyed(tok, idempotency_key, op, payload)[1]
        if (found := existing(db, tok, digest)) is not None:
            return found
        if not title or not instructions:
            raise Invalid("title and instructions are required. " + work.NOT_SAVED)
        due = _needed_by(needed_by)
        if target.id == tok.id:
            raise Invalid("this is your own connection; do the work in the conversation instead. " + work.NOT_SAVED)
        part = work._shared_participation_info(db, target.id)
        if part is None or part["owner_user_id"] is None:
            raise Invalid(f"no person answers for {target.name!r} in this space, so nobody could agree. "
                          "Ask a member to create the task. " + work.NOT_SAVED)
        work._conversation(db, tok, conversation_id, lock=True)
        unanswered = db.scalar(select(func.count()).select_from(WorkItem).where(
            WorkItem.status == "pending", WorkItem.owner_approval.is_not(None),
            WorkItem.created_by["request"].astext == "true", WorkItem.created_by["token_id"].astext == tok.id))
        if unanswered >= MAX_UNANSWERED:
            raise Invalid(f"{unanswered} of your requests still wait for an owner (limit {MAX_UNANSWERED}). "
                          "Wait for answers first. " + work.NOT_SAVED)
        refs = work._materials(db, conversation_id, material_ids)
        w = WorkItem(conversation_id=conversation_id, title=title, objective=instructions.split("\n\n")[0][:500],
                     status="pending", history=[],
                     created_by={**actor, "request": True, **({"needed_by": due} if due else {})})
        db.add(w)
        db.flush()
        work._event(w, "created", actor)
        work._assign(db, w, target.id, actor, tok, grant_access=False)
        text = instructions + (f"\n\n希望完成时间 / Needed by: {due}" if due else "")
        m = work._post(db, settings, w, tok, "instruction", text, refs=refs)
        signals, _ = work._apply_inbound_signals_and_gate(db, settings, p, w, m, texts=(title, instructions), refs=refs)
        # Not the target's policy but the nature of a request: always held, even in "open" mode.
        w.owner_approval = {"code": "awaiting_agent_owner", "reason": REASON, "agent_id": part["agent_id"],
                            "owner_user_id": part["owner_user_id"], "executor_token_id": w.executor_token_id,
                            "risk_signals": work._item_risk_signals(db, w, extra=signals), "at": iso(clock.now())}
        w.waiting = dict(w.owner_approval)
        work._remember(db, tok, rec_key, op, digest, w.id)
        db.flush()
        publish_event(db, "work", w.conversation_id, work_item_id=w.id, action="created")
        return {**answer(db, w, False), "message_id": m.id, "seq": message_dict(m)["seq"]}

    return work._write(write, replay)


def tell_requester(db, w: WorkItem, action: str | None) -> None:
    """An inbox entry for the asking agent. Only an outcome wakes it."""
    from .attention import notify

    if not is_request(w):
        return
    outcome = action in ("completed", "failed", "cancelled", "declined", "unassigned", "question")
    agreed = action == "continued" and (w.history or [{}])[-1].get("event") == "owner_approved"
    if outcome or agreed:
        notify(db, w.created_by.get("token_id"), w.conversation_id, "request", w.id,
               w.latest_result_message_id if action in ("completed", "failed") else None, wake=outcome)
