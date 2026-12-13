"""Minimal persistent job queue in PostgreSQL (FOR UPDATE SKIP LOCKED + leases).

A job whose worker died is re-claimed once its lease (`locked_until`) passes,
so work survives worker/application restarts.
"""

from __future__ import annotations

from datetime import timedelta
from typing import Any

from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.orm import Session, aliased

from . import clock
from .db import get_current_tenant
from .models import Job, Space, User

# Cleanup jobs are still permitted for disabled accounts / archived spaces (so disk/staged objects reclaim cleanly);
# active work jobs are skipped while a user is disabled or a space is archived.
CLEANUP_KINDS = frozenset({"purge_deleted", "sweep_uploads"})


def enqueue(
    db: Session,
    kind: str,
    payload: dict[str, Any],
    *,
    max_attempts: int = 3,
    delay_seconds: int = 0,
    user_id: int | None = None,
    space_id: int | None = None,
) -> Job:
    uid = user_id
    sid = space_id
    if uid is None and sid is None:
        ctx = get_current_tenant()
        if ctx is None:
            raise RuntimeError(f"jobs.enqueue({kind!r}) requires an active tenant context or explicit user_id/space_id")
        if ctx.is_space:
            sid = ctx.space_id
        else:
            uid = ctx.user_id
    job = Job(
        user_id=uid,
        space_id=sid,
        kind=kind,
        payload=payload,
        max_attempts=max_attempts,
        run_at=clock.now() + timedelta(seconds=delay_seconds),
    )
    db.add(job)
    db.flush()
    return job


def _reap_exhausted(db: Session, now, kinds: list[str] | None = None) -> int:
    """Fail running jobs whose lease expired after already consuming max_attempts (prevents crash loops)."""
    stmt = (
        update(Job)
        .where(
            Job.status == "running",
            Job.locked_until <= now,
            Job.attempts >= Job.max_attempts,
        )
        .values(
            status="failed",
            finished_at=now,
            locked_until=None,
            last_error="worker crashed or lease expired after max attempts",
        )
    )
    if kinds:
        stmt = stmt.where(Job.kind.in_(kinds))
    return db.execute(stmt).rowcount


def claim(db: Session, worker_id: str, lease_seconds: int, kinds: list[str] | None = None) -> Job | None:
    """Claim the next runnable job with multi-tenant round-robin fairness.

    Ordering:
      1. Fewest currently running (non-expired lease) jobs for that user_id (multi-worker fairness).
      2. Oldest most-recent finished_at for that user_id, NULLS FIRST (single-worker round-robin so a
         burst from one user cannot starve another user's queued jobs).
      3. Earliest run_at, then id (FIFO within the same user).
    """
    now = clock.now()
    _reap_exhausted(db, now, kinds)

    j_active = aliased(Job)
    same_tenant_active = or_(
        and_(Job.space_id.is_not(None), j_active.space_id == Job.space_id),
        and_(Job.space_id.is_(None), j_active.space_id.is_(None), j_active.user_id == Job.user_id),
    )
    active_filters = [
        same_tenant_active,
        j_active.status == "running",
        j_active.locked_until > now,
    ]
    j_recent = aliased(Job)
    same_tenant_recent = or_(
        and_(Job.space_id.is_not(None), j_recent.space_id == Job.space_id),
        and_(Job.space_id.is_(None), j_recent.space_id.is_(None), j_recent.user_id == Job.user_id),
    )
    recent_filters = [
        same_tenant_recent,
        j_recent.status.in_(("done", "failed")),
        j_recent.finished_at.is_not(None),
    ]
    if kinds:
        active_filters.append(j_active.kind.in_(kinds))
        recent_filters.append(j_recent.kind.in_(kinds))

    active_count = select(func.count(j_active.id)).where(*active_filters).correlate(Job).scalar_subquery()
    last_done = select(func.max(j_recent.finished_at)).where(*recent_filters).correlate(Job).scalar_subquery()

    # Only run jobs for active users or active spaces; disabled users / archived spaces may still run cleanup kinds.
    eligible_user = (
        select(User.id)
        .where(
            Job.space_id.is_(None),
            User.id == Job.user_id,
            User.status == "active",
            or_(User.disabled_at.is_(None), Job.kind.in_(CLEANUP_KINDS)),
        )
        .exists()
    )
    eligible_space = (
        select(Space.id)
        .where(
            Job.space_id.is_not(None),
            Space.id == Job.space_id,
            Space.status == "active",
            or_(Space.archived_at.is_(None), Job.kind == "build_export", Job.kind.in_(CLEANUP_KINDS)),
        )
        .exists()
    )

    stmt = (
        select(Job)
        .where(
            or_(eligible_user, eligible_space),
            or_(
                (Job.status == "queued") & (Job.run_at <= now),
                (Job.status == "running") & (Job.locked_until <= now) & (Job.attempts < Job.max_attempts),
            ),
        )
        .order_by(active_count.asc(), last_done.asc().nulls_first(), Job.run_at.asc(), Job.id.asc())
        .with_for_update(skip_locked=True)
        .limit(1)
    )
    if kinds:
        stmt = stmt.where(Job.kind.in_(kinds))
    job = db.scalar(stmt)
    if job is None:
        return None
    job.status = "running"
    job.attempts += 1
    job.locked_by = worker_id
    job.locked_until = now + timedelta(seconds=lease_seconds)
    db.flush()
    return job


def release_held(db: Session, worker_id: str, *, kinds: list[str] | None = None) -> int:
    """At worker start: running jobs still leased to this worker id belong to a dead predecessor."""
    now = clock.now()
    conds = [Job.status == "running", Job.locked_by == worker_id]
    if kinds is not None:
        conds.append(Job.kind.in_(kinds or [""]))
    failed = db.execute(
        update(Job)
        .where(*conds, Job.attempts >= Job.max_attempts)
        .values(
            status="failed",
            finished_at=now,
            locked_until=None,
            last_error="worker restarted after max attempts",
        )
    ).rowcount
    requeued = db.execute(
        update(Job)
        .where(*conds, Job.attempts < Job.max_attempts)
        .values(status="queued", locked_until=None, run_at=now)
    ).rowcount
    return failed + requeued


def complete(db: Session, job_id: int, *, worker_id: str | None = None) -> None:
    job = db.get(Job, job_id)
    if job is None:
        return
    if worker_id is not None and (job.status != "running" or job.locked_by != worker_id):
        return
    job.status = "done"
    job.finished_at = clock.now()
    job.locked_until = None


def fail(db: Session, job_id: int, error: str, *, worker_id: str | None = None) -> Job | None:
    job = db.scalar(select(Job).where(Job.id == job_id).with_for_update())
    if job is None:
        return
    if worker_id is not None and (job.status != "running" or job.locked_by != worker_id):
        return
    job.last_error = error[:4000]
    job.locked_until = None
    if job.attempts >= job.max_attempts:
        job.status = "failed"
        job.finished_at = clock.now()
    else:
        job.status = "queued"
        job.run_at = clock.now() + timedelta(seconds=min(30 * 2 ** (job.attempts - 1), 1800))
    return job


def prune_old(db: Session, days: int = 14) -> int:
    """Delete finished done/failed job rows older than `days` so `core.jobs` stays bounded."""
    cutoff = clock.now() - timedelta(days=days)
    return db.execute(
        delete(Job).where(Job.status.in_(("done", "failed")), Job.finished_at.is_not(None), Job.finished_at < cutoff)
    ).rowcount
