"""Temporary staging lifecycle: stage -> upload -> active -> (expire|revoke) -> delete -> deleted.

All state lives in `staged_objects`, so the cleanup worker resumes after a
restart. A remote copy is only marked `deleted` after the provider's delete
call succeeded (or reported not-found) AND a follow-up stat() shows it absent.
"""

from __future__ import annotations

import logging
from datetime import timedelta
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import session_scope
from ..jobs import enqueue
from ..models import Export, Job, StagedObject, WorkerHeartbeat
from ..services.conversations import Invalid, iso
from ..services.exports import archive_path, safe_component
from .base import RemoteRef, StagingError
from .registry import StagingRegistry

log = logging.getLogger(__name__)

ACTIVE_STATES = ("pending", "uploading", "active", "deleting")


def ref_for(o: StagedObject) -> RemoteRef:
    return RemoteRef(staged_id=o.id, object_name=o.object_name, remote_id=o.remote_id, version=o.remote_version)


def staged_dict(o: StagedObject, settings: Settings | None = None) -> dict[str, Any]:
    now = clock.now()
    overdue = False
    if settings is not None and o.state != "deleted":
        overdue = o.expires_at + timedelta(seconds=settings.staging_overdue_grace_seconds) < now
    return {
        "id": o.id,
        "provider": o.provider,
        "connection": o.connection,
        "artifact_kind": o.artifact_kind,
        "artifact_id": o.artifact_id,
        "object_name": o.object_name,
        "remote_id": o.remote_id,
        "remote_location": o.remote_location,
        "size_bytes": o.size_bytes,
        "sha256": o.sha256,
        "state": o.state,
        "created_at": iso(o.created_at),
        "uploaded_at": iso(o.uploaded_at),
        "expires_at": iso(o.expires_at),
        "delete_reason": o.delete_reason,
        "delete_attempts": o.delete_attempts,
        "next_attempt_at": iso(o.next_attempt_at),
        "last_error": o.last_error,
        "upload_error": o.upload_error,
        "deleted_at": iso(o.deleted_at),
        "overdue": overdue,
    }


def stage_export(
    db: Session,
    settings: Settings,
    registry: StagingRegistry,
    export_id: str,
    provider: str,
    ttl_seconds: int,
    *,
    confirm_transfer: bool,
) -> StagedObject:
    if not confirm_transfer:
        raise Invalid("transferring to a cloud staging provider requires explicit confirmation (confirm_transfer=true)")
    p = registry.get(provider)
    max_ttl = settings.staging_max_ttl_hours * 3600
    if ttl_seconds < 60 or ttl_seconds > max_ttl:
        raise Invalid(f"ttl_seconds must be between 60 and {max_ttl}")
    # Row lock: serializes with deletion revoking this export (services/deletion.py).
    exp = db.scalar(select(Export).where(Export.id == export_id).with_for_update())
    if exp is None:
        raise Invalid("export not found")
    if exp.status != "ready" or not archive_path(settings, exp.id).is_file():
        raise Invalid(f"export is not ready (status={exp.status})")
    now = clock.now()
    from ..db import get_current_tenant

    ctx = get_current_tenant()
    o = StagedObject(
        user_id=(ctx.actor_user_id if ctx.is_space else ctx.user_id) if ctx is not None else None,
        space_id=ctx.space_id if ctx is not None else None,
        provider=p.name,
        connection=p.connection,
        artifact_kind="export",
        artifact_id=exp.id,
        object_name=f"{safe_component(exp.conversation_title, 80)}_{exp.id}.zip",
        size_bytes=exp.archive_bytes or 0,
        sha256=exp.archive_sha256 or "",
        state="pending",
        created_at=now,
        expires_at=now + timedelta(seconds=ttl_seconds),
        opt_in_confirmed=True,
    )
    db.add(o)
    db.flush()
    enqueue(db, "stage_upload", {"staged_id": o.id}, max_attempts=3)
    return o


def _schedule_delete(o: StagedObject, reason: str) -> None:
    now = clock.now()
    o.state = "deleting"
    o.delete_reason = o.delete_reason or reason
    o.delete_requested_at = o.delete_requested_at or now
    o.next_attempt_at = now


def upload_staged(settings: Settings, registry: StagingRegistry, staged_id: str) -> None:
    """Job handler. Safe to re-run: object names are deterministic per staged id."""
    with session_scope() as db:
        o = db.scalar(select(StagedObject).where(StagedObject.id == staged_id).with_for_update())
        if o is None or o.state not in ("pending", "uploading"):
            return
        if o.delete_requested_at is not None or o.expires_at <= clock.now():
            _schedule_delete(o, "revoked" if o.delete_requested_at else "expired")
            return
        o.state = "uploading"
        ref, provider, artifact_id, size, sha = ref_for(o), o.provider, o.artifact_id, o.size_bytes, o.sha256

    path = archive_path(settings, artifact_id)
    error: str | None = None
    remote = None
    try:
        if not path.is_file():
            raise StagingError("source export archive no longer exists")
        remote = registry.get(provider).upload(path, ref, size, sha, "application/zip")
    except Exception as e:  # noqa: BLE001
        error = f"{type(e).__name__}: {e}"
        log.warning("staging upload %s failed: %s", staged_id, error)

    with session_scope() as db:
        o = db.scalar(select(StagedObject).where(StagedObject.id == staged_id).with_for_update())
        if o is None:
            return
        if error is not None or remote is None:
            o.upload_error = error
            _schedule_delete(o, "upload_failed")  # remove any partial remote data
            return
        o.remote_id = remote.remote_id
        o.remote_location = remote.location
        o.remote_version = remote.version
        o.uploaded_at = clock.now()
        if o.delete_requested_at is not None or o.expires_at <= clock.now():
            _schedule_delete(o, "revoked" if o.delete_requested_at else "expired")
        else:
            o.state = "active"


def request_delete(db: Session, staged_id: str, reason: str = "revoked") -> StagedObject:
    o = db.scalar(select(StagedObject).where(StagedObject.id == staged_id).with_for_update())
    if o is None:
        raise Invalid("staged object not found")
    if o.state == "deleted":
        return o
    o.delete_requested_at = o.delete_requested_at or clock.now()
    if o.state in ("pending", "active", "deleting"):
        _schedule_delete(o, reason)
    # state "uploading": upload_staged() observes delete_requested_at when it finishes;
    # if that worker died, the job lease expiry re-runs it and it schedules deletion.
    return o


def _backoff(settings: Settings, attempts: int) -> timedelta:
    secs = settings.staging_delete_backoff_base_seconds * (2 ** max(0, attempts - 1))
    return timedelta(seconds=min(secs, settings.staging_delete_backoff_max_seconds))


def run_cleanup(settings: Settings, registry: StagingRegistry, *, limit: int = 50) -> dict[str, int]:
    """Expire due objects and process due deletions. Returns counters."""
    stats = {"expired": 0, "deleted": 0, "failed": 0}
    now = clock.now()
    with session_scope() as db:
        for o in db.scalars(
            select(StagedObject)
            .where(StagedObject.state == "active", StagedObject.expires_at <= now)
            .with_for_update(skip_locked=True)
            .limit(500)
        ):
            _schedule_delete(o, "expired")
            stats["expired"] += 1

    # Claim due rows with a short lease (next_attempt_at pushed forward) so no
    # network I/O happens while holding row locks and concurrent workers don't collide.
    lease = timedelta(minutes=5)
    with session_scope() as db:
        rows = list(
            db.scalars(
                select(StagedObject)
                .where(StagedObject.state == "deleting", StagedObject.next_attempt_at <= now)
                .order_by(StagedObject.next_attempt_at)
                .with_for_update(skip_locked=True)
                .limit(limit)
            )
        )
        claimed = [(o.id, o.provider, ref_for(o)) for o in rows]
        for o in rows:
            o.next_attempt_at = now + lease

    for staged_id, provider, ref in claimed:
        error: str | None = None
        try:
            p = registry.get(provider)
            p.delete(ref)
            p.cleanup_partial(ref)
            if p.stat(ref) is not None:
                raise StagingError("object still exists after delete (provider did not confirm deletion)")
        except Exception as e:  # noqa: BLE001
            error = f"{type(e).__name__}: {e}"
        with session_scope() as db:
            o = db.scalar(select(StagedObject).where(StagedObject.id == staged_id).with_for_update())
            if o is None or o.state != "deleting":
                continue
            if error is None:
                o.state = "deleted"
                o.deleted_at = clock.now()
                o.last_error = None
                o.next_attempt_at = None
                stats["deleted"] += 1
            else:
                o.delete_attempts += 1
                o.last_error = error[:2000]
                o.next_attempt_at = clock.now() + _backoff(settings, o.delete_attempts)
                stats["failed"] += 1
                log.warning("staging delete %s failed (attempt %d): %s", staged_id, o.delete_attempts, error)
    return stats


def reconcile(settings: Settings, registry: StagingRegistry, *, orphan_min_age: timedelta = timedelta(hours=1)) -> dict[str, Any]:
    """Compare provider listings with the database.

    * Remote objects owned by this instance with no live DB row => deleted as orphans.
    * Active DB rows whose remote object vanished => marked deleted (externally).
    """
    report: dict[str, Any] = {}
    now = clock.now()
    for name, p in registry.providers.items():
        r = {"orphans_deleted": 0, "missing_marked": 0, "errors": []}
        try:
            with session_scope() as db:
                live = {
                    sid: state
                    for sid, state in db.execute(
                        select(StagedObject.id, StagedObject.state).where(StagedObject.provider == name)
                    ).all()
                }
            for obj in p.list_owned():
                state = live.get(obj.staged_id or "")
                if state in ACTIVE_STATES:
                    continue
                if obj.created_at and now - obj.created_at < orphan_min_age:
                    continue
                try:
                    ref = RemoteRef(staged_id=obj.staged_id or "", object_name=obj.extra.get("object_name", ""),
                                    remote_id=obj.remote_id, version=obj.version)
                    p.delete(ref)
                    r["orphans_deleted"] += 1
                except Exception as e:  # noqa: BLE001
                    r["errors"].append(f"orphan {obj.remote_id}: {e}")
            with session_scope() as db:
                for o in db.scalars(
                    select(StagedObject).where(StagedObject.provider == name, StagedObject.state == "active")
                    .with_for_update(skip_locked=True)
                ):
                    if p.stat(ref_for(o)) is None:
                        o.state = "deleted"
                        o.deleted_at = clock.now()
                        o.delete_reason = "missing_on_reconcile"
                        o.last_error = "remote object was not found during reconciliation (deleted outside the app?)"
                        r["missing_marked"] += 1
        except Exception as e:  # noqa: BLE001
            r["errors"].append(f"{type(e).__name__}: {e}")
        report[name] = r
    return report


def ops_status(db: Session, settings: Settings, *, caller_user_id: int | None = None) -> dict[str, Any]:
    now = clock.now()
    grace = timedelta(seconds=settings.staging_overdue_grace_seconds)
    counts = dict(db.execute(select(StagedObject.state, func.count()).group_by(StagedObject.state)).all())
    problems = list(
        db.scalars(
            select(StagedObject)
            .where(
                StagedObject.state != "deleted",
                or_(StagedObject.delete_attempts > 0, StagedObject.expires_at + grace < now),
            )
            .order_by(StagedObject.expires_at)
            .limit(100)
        )
    )
    failed_jobs = list(db.scalars(select(Job).where(Job.status == "failed").order_by(Job.id.desc()).limit(20)))
    queued = db.scalar(select(func.count()).select_from(Job).where(Job.status.in_(["queued", "running"])))
    workers = list(db.scalars(select(WorkerHeartbeat).order_by(WorkerHeartbeat.last_seen_at.desc()).limit(5)))
    from ..services.deletion import deletion_status

    def _safe_problem(o: StagedObject) -> dict[str, Any]:
        d = staged_dict(o, settings)
        if caller_user_id is not None and o.user_id is not None and o.user_id != caller_user_id:
            d["object_name"] = f"[user:{o.user_id}]"
        return d

    return {
        "now": iso(now),
        "deletion": deletion_status(db),
        "staging": {
            "counts_by_state": counts,
            "deletion_problems": [_safe_problem(o) for o in problems],
        },
        "jobs": {
            "queued_or_running": queued,
            "recent_failed": [
                {"id": j.id, "kind": j.kind, "attempts": j.attempts, "last_error": j.last_error, "finished_at": iso(j.finished_at)}
                for j in failed_jobs
            ],
        },
        "workers": [
            {"worker_id": w.worker_id, "last_seen_at": iso(w.last_seen_at),
             "healthy": (now - w.last_seen_at) < timedelta(seconds=120), "info": w.info}
            for w in workers
        ],
    }
