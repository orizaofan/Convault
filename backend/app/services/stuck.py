"""Collaboration work that nobody is carrying forward, so a synthesis would wait for it silently.

A branch is stuck when a pending synthesis still depends on it and it failed, was cancelled, stopped
reporting, or has no executor able to take it. A coordinator that stops reporting holds up the same
collaboration. Everything is derived from the task records: nothing is retried, reassigned or skipped here.
"""
from __future__ import annotations

import logging
from datetime import timedelta

from sqlalchemy import func, or_, select
from sqlalchemy.orm import aliased, object_session

from .. import clock
from ..config import get_settings
from ..events import publish_event
from ..models import ApiToken, WorkItem, WorkLink, WorkRun

# An expired lease is often a restarted runner about to claim again. Wait before asking for attention.
GRACE = timedelta(minutes=10)


def _usable(token, now):
    return token.revoked_at.is_(None) & or_(token.expires_at.is_(None), token.expires_at > now)


def _interrupted(now):
    live = (select(WorkRun.id).join(ApiToken, ApiToken.id == WorkRun.executor_token_id)
            .where(WorkRun.id == WorkItem.current_run_id, WorkRun.status == "active",
                   WorkRun.lease_expires_at > now - GRACE, _usable(ApiToken, now))
            .correlate(WorkItem).exists())
    return (WorkItem.status == "in_progress") & ~live


def _awaited():
    """A pending synthesis still uses this item. Skipping a branch removes its link."""
    final = aliased(WorkItem)
    return (select(WorkLink.id).join(final, final.id == WorkLink.work_item_id)
            .where(WorkLink.source_work_item_id == WorkItem.id, WorkLink.kind == "depends_on",
                   final.status == "pending", final.collaboration["branch_ids"][0].astext.is_not(None))
            .correlate(WorkItem).exists())


def condition(db, now):
    """SQL predicate over WorkItem, shared by the task inbox, the detail view and the notices."""
    from .capacity import declined_by

    awaited = _awaited()
    executor = (select(ApiToken.id).where(ApiToken.id == WorkItem.executor_token_id, _usable(ApiToken, now))
                .correlate(WorkItem).exists())
    # Whether a decline still stands depends on later inputs and status reports, so check those few here.
    declined = [w.id for w in db.scalars(select(WorkItem).where(
        WorkItem.status == "pending", WorkItem.waiting["code"].astext == "declined", awaited))
        if w.executor_token_id and declined_by(db, w, w.executor_token_id)]
    interrupted = _interrupted(now)
    return or_(
        awaited & or_(WorkItem.status.in_(("failed", "cancelled")), interrupted,
                      (WorkItem.status == "pending") & (~executor | WorkItem.id.in_(declined))),
        WorkItem.collaboration["reviewer_user_id"].astext.is_not(None) & interrupted,
    )


def _reason(db, w, now):
    if w.status == "failed":
        return "failed"
    if w.status == "cancelled":
        return "question_expired" if (w.history or [{}])[-1].get("event") == "question_expired" else "cancelled"
    if w.status == "in_progress":
        return "interrupted"
    if not w.executor_token_id:
        return "unassigned"
    token = db.get(ApiToken, w.executor_token_id)
    if token is None or token.revoked_at or (token.expires_at and token.expires_at <= now):
        return "unavailable"
    return "declined"


def find(db, ids):
    """{work_item_id: why it is stuck and which synthesis waits for it} for the stuck items among `ids`."""
    ids = list(ids)
    if not ids:
        return {}
    now = clock.now()
    items = list(db.scalars(select(WorkItem).where(WorkItem.id.in_(ids), condition(db, now))))
    if not items:
        return {}
    finals = {}
    retained = select(func.count()).select_from(WorkLink).where(
        WorkLink.work_item_id == WorkItem.id, WorkLink.kind == "depends_on").correlate(WorkItem).scalar_subquery()
    for bid, wid, title, sources in db.execute(
            select(WorkLink.source_work_item_id, WorkItem.id, WorkItem.title, retained)
            .join(WorkItem, WorkItem.id == WorkLink.work_item_id)
            .where(WorkLink.source_work_item_id.in_([w.id for w in items]), WorkLink.kind == "depends_on",
                   WorkItem.status == "pending", WorkItem.collaboration["branch_ids"][0].astext.is_not(None))
            .order_by(WorkItem.id)):
        finals.setdefault(bid, {"synthesis_id": wid, "synthesis_title": title, "can_skip": sources > 1})
    none = {"synthesis_id": None, "synthesis_title": None, "can_skip": False}
    return {w.id: {"reason": _reason(db, w, now), **finals.get(w.id, none)} for w in items}


def notify(db, w, kind, event_id):
    """Only for collaborations: a question that timed out, or an attempt that stopped reporting."""
    from ..messaging.apple_push import queue
    from ..messaging.feishu_notify import work_notice
    from .collaboration import _summary

    if _summary(db, w) is None:
        return
    queue(db, get_settings(), w, kind, event_id)
    work_notice(db, w, kind, event_id)


def current(w, kind, event_id=None):
    """Still true at delivery time, which can be minutes after the notice was queued."""
    # Skipping a branch drops the dependency without changing the branch's own history.
    if w.parallel_group_id and not w.collaboration:
        db = object_session(w)
        if db.scalar(select(WorkItem.id).where(WorkItem.id == w.id, _awaited())) is None:
            return False
    if kind == "question_expired":
        return w.status == "cancelled" and (w.history or [{}])[-1].get("event") == "question_expired"
    run = object_session(w).get(WorkRun, w.current_run_id) if w.current_run_id else None
    return (w.status == "in_progress" and (event_id is None or w.current_run_id == event_id)
            and not (run and run.status == "active" and run.lease_expires_at > clock.now()))


def notify_interrupted(db):
    """Worker sweep: tell the user once per attempt that collaboration work stopped reporting."""
    from .work import _event

    now = clock.now()
    sent = 0
    for wid in list(db.scalars(select(WorkItem.id).where(
            WorkItem.status == "in_progress", condition(db, now)).order_by(WorkItem.id))):
        try:
            with db.begin_nested():
                # Recheck under the row lock: a claim or a delivery may have arrived meanwhile.
                w = db.scalar(select(WorkItem).where(WorkItem.id == wid, _interrupted(now)).with_for_update(
                    skip_locked=True).execution_options(populate_existing=True))
                if w is None or any(e.get("event") == "stalled" and e.get("run_id") == w.current_run_id
                                    for e in w.history or []):
                    continue
                _event(w, "stalled", {"kind": "system"}, run_id=w.current_run_id)
                publish_event(db, "work", w.conversation_id, work_item_id=w.id, action="stalled")
                notify(db, w, "stalled", w.current_run_id or w.id)
                sent += 1
        except Exception:  # noqa: BLE001 - one bad row must not block the others
            logging.getLogger(__name__).exception("stalled notice failed for work item %s", wid)
    return sent
