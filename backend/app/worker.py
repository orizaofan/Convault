"""Background worker: DB-backed jobs + periodic, restart-safe maintenance.

Run:  python -m app.worker [--role all|main|indexer]

Roles: `main` runs exports, uploads to staging, deletion purges and maintenance; `indexer` runs
only content-index jobs (text extraction / OCR, services/content_index.py), so a long OCR run never
delays an export or a purge; `all` (the default, and what the tests use) runs everything. The
compose file runs one `worker` (main) and one `indexer` container with its own CPU/memory limits.

A `main` or `all` process runs two lanes side by side, so a multi-gigabyte export or staging upload
never holds up an agent wake-up, a notification, a schedule or Telegram intake:
  - `prompt`: notifications (PROMPT_KINDS), schedules, handoffs, question expiry, Telegram polling
  - `bulk`: everything else, including all cleanup, so cleanup still never overlaps an export build

All durable state is in PostgreSQL (jobs, exports, staged_objects), so a
restarted worker simply resumes: expired job leases are re-claimed and due
staging deletions are picked up by `next_attempt_at`.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import socket
import threading
import time
import traceback
from collections.abc import Callable

from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert

from . import clock, jobs, logging_setup
from .config import Settings, get_settings
from . import schema_guard
from .db import control_session, init_engine, session_scope, space_context, tenant_context
from .models import Space, User, WorkerHeartbeat
from .services import attachments as att_svc
from .services import content_index as idx_svc
from .services import deletion as del_svc
from .services import recorder as rec_svc
from .services import exports as exp_svc
from .services import schedules as sched_svc
from .services import webhooks as wh_svc
from .messaging import apple_push, feishu_notify
from .staging import service as stg
from .staging.registry import StagingRegistry, build_registry
from .storage.blobs import build_blob_store

log = logging.getLogger("app.worker")
ROLES = ("all", "main", "indexer")
LANES = ("prompt", "bulk")
PROMPT_KINDS = frozenset({wh_svc.JOB_KIND, feishu_notify.JOB_KIND, apple_push.JOB_KIND})


class Worker:
    def __init__(self, settings: Settings, staging: StagingRegistry | None = None, worker_id: str | None = None,
                 role: str = "all", lane: str | None = None):
        if role not in ROLES:
            raise ValueError(f"unknown worker role {role!r}")
        if lane is not None and (lane not in LANES or role == "indexer"):
            raise ValueError(f"unknown worker lane {lane!r} for role {role!r}")
        self.settings = settings
        self.role = role
        self.lane = lane  # None: this worker does the work of both lanes
        self.store = build_blob_store(settings, read_only=(role == "indexer"))
        # The indexer touches no staging provider (and needs none of their credentials).
        self.staging = staging or (StagingRegistry() if role == "indexer" else build_registry(settings))
        self.worker_id = worker_id or f"{socket.gethostname()}:{os.getpid()}:{threading.get_ident()}"
        self._stop = threading.Event()
        self._busy_until = 0.0
        self._last: dict[str, float] = {}
        self.apple_push = apple_push.Delivery(settings)
        self.handlers: dict[str, Callable[[dict], None]] = {
            "build_export": lambda p: exp_svc.build_export(self.settings, self.store, p["export_id"]),
            "stage_upload": lambda p: stg.upload_staged(self.settings, self.staging, p["staged_id"]),
            "purge_deleted": lambda p: self._purge(),
            "sweep_uploads": lambda p: rec_svc.sweep_uploads(self.settings, self.store),
            apple_push.JOB_KIND: self.apple_push.deliver,
            feishu_notify.JOB_KIND: lambda p: feishu_notify.deliver(self.settings, p),
            wh_svc.JOB_KIND: lambda p: wh_svc.deliver_wake_job(self.settings, p),
            idx_svc.JOB_KIND: lambda p: log.info("index %s: %s", p["attachment_id"], idx_svc.index_attachment(
                self.settings, self.store, p["attachment_id"], p["run_id"])),
        }
        if role == "main":
            del self.handlers[idx_svc.JOB_KIND]
        elif role == "indexer":
            self.handlers = {idx_svc.JOB_KIND: self.handlers[idx_svc.JOB_KIND]}
        if lane is not None:
            self.handlers = {k: h for k, h in self.handlers.items() if (k in PROMPT_KINDS) == (lane == "prompt")}
        # An extraction may run for index_file_timeout_seconds; its lease must outlast it.
        self.lease = (settings.index_file_timeout_seconds + 300 if role == "indexer"
                      else max(settings.job_lease_seconds, settings.index_file_timeout_seconds + 300) if role == "all"
                      else settings.job_lease_seconds)

    def _purge(self) -> None:
        stats = del_svc.purge_deleted(self.settings, self.store)
        if stats["errors"]:
            raise RuntimeError(f"purge incomplete, will retry: {stats}")

    def _active_tenants(self, *, include_disabled: bool = False) -> list[tuple[int | None, int | None, str]]:
        """List active tenant `(user_id, space_id, schema)` tuples for both personal users and shared spaces."""
        from .db import space_schema_for, tenant_schema_for

        out: list[tuple[int | None, int | None, str]] = []
        with control_session() as db:
            qu = select(User.id, User.tenant_schema).where(User.status == "active")
            if not include_disabled:
                qu = qu.where(User.disabled_at.is_(None))
            for uid, sc in db.execute(qu.order_by(User.id)).all():
                out.append((int(uid), None, sc or tenant_schema_for(int(uid))))
            qs = select(Space.id, Space.tenant_schema).where(Space.status == "active")
            if not include_disabled:
                qs = qs.where(Space.archived_at.is_(None))
            for sid, sc in db.execute(qs.order_by(Space.id)).all():
                out.append((None, int(sid), sc or space_schema_for(int(sid))))
        return out

    @staticmethod
    def _tenant_ctx(uid: int | None, sid: int | None, schema: str):
        if sid is not None:
            return space_context(sid, schema)
        return tenant_context(uid, schema)

    # ------------------------------------------------------------- jobs
    def run_one_job(self) -> bool:
        from .db import space_schema_for, tenant_schema_for

        with control_session() as db:
            job = jobs.claim(db, self.worker_id, self.lease, list(self.handlers))
            if job is None:
                return False
            job_id, user_id, space_id, kind, payload = job.id, job.user_id, job.space_id, job.kind, dict(job.payload)
        if space_id is not None:
            schema = space_schema_for(space_id)
        else:
            assert user_id is not None
            schema = tenant_schema_for(user_id)
        log.info("job %s %s (tenant %s) start", job_id, kind, schema)
        try:
            with self._tenant_ctx(user_id, space_id, schema):
                self._busy_until = time.monotonic() + self.lease
                try:
                    self.handlers[kind](payload)
                finally:
                    self._busy_until = 0.0
        except Exception as e:  # noqa: BLE001
            log.warning("job %s %s (tenant %s) failed: %s", job_id, kind, schema, e)
            err_msg = f"{type(e).__name__}: {e}\n{traceback.format_exc(limit=5)}"
            with control_session() as cdb:
                failed_job = jobs.fail(cdb, job_id, err_msg, worker_id=self.worker_id)
                will_retry = bool(failed_job and failed_job.status == "queued")
            if kind == "build_export" and failed_job is not None:
                try:
                    with self._tenant_ctx(user_id, space_id, schema), session_scope() as db:
                        exp_svc.record_build_failure(db, self.settings, payload["export_id"], e, retry=will_retry)
                except Exception:  # noqa: BLE001
                    log.warning("record_build_failure skipped for inactive tenant %s", schema)
            return True
        with control_session() as db:
            jobs.complete(db, job_id, worker_id=self.worker_id)
        log.info("job %s %s (tenant %s) done", job_id, kind, schema)
        return True

    def drain(self, max_jobs: int = 100) -> int:
        n = 0
        while n < max_jobs and self.run_one_job():
            n += 1
        return n

    # --------------------------------------------------------- periodic
    def _due(self, name: str, interval: float) -> bool:
        now = time.monotonic()
        if now - self._last.get(name, -1e18) >= interval:
            self._last[name] = now
            return True
        return False

    def periodic(self, force: bool = False) -> dict:
        s = self.settings
        out: dict = {}
        if force or self._due("heartbeat", 15):
            self.heartbeat()
        enabled_tenants = self._active_tenants(include_disabled=False)
        prompt, bulk = self.lane != "bulk", self.lane != "prompt"
        if bulk and self.role != "main" and (force or self._due("index_reconcile", 60)):
            total_failed = 0
            for uid, sid, sc in enabled_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        with session_scope() as db:
                            total_failed += idx_svc.reconcile(db)
                except Exception:  # noqa: BLE001 — isolate per-tenant failures
                    log.exception("index_reconcile failed for tenant %s", sc)
            out["index_rows_failed"] = total_failed
        if self.role == "indexer":
            return out
        if bulk and (force or self._due("space_cleanup", 5)):
            from .services.space_cleanup import cleanup_pending_spaces
            out["space_cleanup"] = cleanup_pending_spaces(s, self.store)
        if prompt and (force or self._due("telegram_polling", 5)):
            try:
                from .messaging.ingest import poll_telegram_connections
                from .messaging.registry import build_adapters

                out["telegram_polling"] = poll_telegram_connections(s, self.store, build_adapters())
            except Exception:  # noqa: BLE001
                log.exception("telegram_polling failed")
        if prompt and (force or self._due("schedules", 20)):
            sched_totals: dict[str, int] = {"triggered": 0, "skipped": 0, "disabled": 0}
            for uid, sid, sc in enabled_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        for k, v in sched_svc.run_due(s).items():
                            sched_totals[k] = sched_totals.get(k, 0) + v
                except Exception:  # noqa: BLE001 — isolate per-tenant failures
                    log.exception("schedules.run_due failed for tenant %s", sc)
            out["schedules"] = sched_totals
        if prompt and (force or self._due("handoff_settlement", 5)):
            from .services import work as work_svc

            settled_total = 0
            for uid, sid, sc in enabled_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        with session_scope() as db:
                            settled_total += work_svc.settle_due_handoffs(db)
                except Exception:  # noqa: BLE001 — isolate per-tenant failures
                    log.exception("work.settle_due_handoffs failed for tenant %s", sc)
            out["handoffs_settled"] = settled_total
        if prompt and (force or self._due("question_expiry", 30)):
            from .services import work as work_svc

            expired_questions = 0
            for uid, sid, sc in enabled_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        with session_scope() as db:
                            expired_questions += work_svc.settle_due_questions(db, ttl_hours=s.work_question_ttl_hours)
                except Exception:  # noqa: BLE001 — isolate per-tenant failures
                    log.exception("work.settle_due_questions failed for tenant %s", sc)
            out["questions_expired"] = expired_questions
        if prompt and (force or self._due("stalled_work", 60)):
            from .services import stuck

            stalled = 0
            for uid, sid, sc in enabled_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        with session_scope() as db:
                            stalled += stuck.notify_interrupted(db)
                except Exception:  # noqa: BLE001 — isolate per-tenant failures
                    log.exception("stuck.notify_interrupted failed for tenant %s", sc)
            out["stalled_notified"] = stalled
        if bulk and (force or self._due("staging_cleanup", s.staging_cleanup_interval_seconds)):
            with tenant_context(None):
                out["staging_cleanup"] = stg.run_cleanup(s, self.staging)
        if bulk and (force or self._due("maintenance", s.maintenance_interval_seconds)):
            all_tenants = self._active_tenants(include_disabled=True)
            exp_total = ab_total = tr_total = 0
            rec_totals: dict[str, int] = {}
            del_totals: dict[str, int] = {}
            for uid, sid, sc in all_tenants:
                try:
                    with self._tenant_ctx(uid, sid, sc):
                        with session_scope() as db:
                            exp_svc.reconcile_exhausted(db, s)
                            exp_total += exp_svc.expire_exports(db, s)
                        with session_scope() as db:
                            ab_total += att_svc.sweep_abandoned_staged(db, s, self.store)
                        with session_scope() as db:
                            from .services import traces as trace_svc

                            tr_total += trace_svc.prune_old(db)
                        for k, v in rec_svc.sweep_uploads(s, self.store).items():
                            rec_totals[k] = rec_totals.get(k, 0) + v
                        for k, v in del_svc.purge_deleted(s, self.store).items():
                            del_totals[k] = del_totals.get(k, 0) + v
                except Exception:  # noqa: BLE001 — isolate per-tenant maintenance failures
                    log.exception("maintenance failed for tenant %s", sc)
            with control_session() as db:
                out["jobs_pruned"] = jobs.prune_old(db)
            out["exports_expired"] = exp_total
            out["abandoned_uploads"] = ab_total
            out["traces_pruned"] = tr_total
            out["recorder_uploads"] = rec_totals
            out["deletion_purge"] = del_totals
            out["partials_removed"] = self.store.sweep_partials(s.partial_upload_max_age_minutes * 60)
            for p in s.exports_dir.glob("*.zip.part"):
                try:
                    if time.time() - p.stat().st_mtime > s.job_lease_seconds * 2:
                        p.unlink(missing_ok=True)
                except FileNotFoundError:
                    pass
        if bulk and (force or self._due("staging_reconcile", s.staging_reconcile_interval_seconds)):
            with tenant_context(None):
                out["staging_reconcile"] = stg.reconcile(s, self.staging)
        return out

    def heartbeat(self) -> None:
        info = {"pid": os.getpid(), "role": self.role, "staging_providers": list(self.staging.providers),
                **({"lane": self.lane} if self.lane else {})}
        with control_session() as db:
            db.execute(
                pg_insert(WorkerHeartbeat)
                .values(worker_id=self.worker_id, started_at=clock.now(), last_seen_at=clock.now(), info=info)
                .on_conflict_do_update(index_elements=["worker_id"],
                                       set_={"last_seen_at": clock.now(), "info": info})
            )

    def _busy_heartbeat(self) -> None:
        # Periodic maintenance can't run during a synchronous job. Only report
        # liveness within its lease so a stalled handler still becomes stale.
        while not self._stop.wait(15):
            if time.monotonic() < self._busy_until:
                try:
                    self.heartbeat()
                except Exception:
                    log.exception("worker heartbeat failed")

    def run_forever(self) -> None:
        log.info("worker %s (%s) started (providers: %s)", self.worker_id, self.role,
                 ", ".join(self.staging.providers) or "none")
        # Jobs this worker id still holds were claimed by its previous run (same container, same
        # pid): that process is gone, so make them claimable now instead of after the lease.
        with control_session() as db:
            handled_kinds = list(self.handlers)
            jobs.release_held(db, self.worker_id, kinds=handled_kinds)
            # Before the split, both lanes leased work under today's prompt id.
            # Only release bulk kinds there: the live prompt lane may already be running.
            if self.lane == "bulk":
                jobs.release_held(db, f"{socket.gethostname()}:{self.role}:{os.getpid()}", kinds=handled_kinds)
            legacy_id = f"{socket.gethostname()}:{os.getpid()}"
            if legacy_id != self.worker_id:
                jobs.release_held(db, legacy_id, kinds=handled_kinds)
        pulse = threading.Thread(target=self._busy_heartbeat, name="job-heartbeat", daemon=True)
        pulse.start()
        try:
            self._run_loop()
        finally:
            self.stop()
            pulse.join(timeout=2)
            self.apple_push.close()

    def _run_loop(self) -> None:
        while not self._stop.is_set():
            try:
                self.periodic()
                worked = self.drain(10)
            except Exception:  # noqa: BLE001 — keep the loop alive (e.g. DB restart)
                log.exception("worker loop error")
                worked = 0
            if not worked:
                self._stop.wait(self.settings.worker_poll_seconds)

    def stop(self) -> None:
        self._stop.set()


def lane_workers(settings: Settings, role: str) -> tuple[Worker, Worker]:
    """The two lanes of one process. Each has its own id (job leases, heartbeat), storage and staging clients."""
    host, pid = socket.gethostname(), os.getpid()
    return (Worker(settings, worker_id=f"{host}:{role}:{pid}", role=role, lane="prompt"),
            Worker(settings, worker_id=f"{host}:{role}-bulk:{pid}", role=role, lane="bulk"))


def run_lanes(prompt: Worker, bulk: Worker) -> None:
    """Run both lanes until either stops. A lane that dies takes the process down, so it is restarted whole."""
    failed: list[BaseException] = []

    def run_bulk() -> None:
        try:
            bulk.run_forever()
        except BaseException as e:  # noqa: BLE001 — re-raised below, in the main thread
            failed.append(e)
        finally:
            prompt.stop()

    t = threading.Thread(target=run_bulk, name="bulk-lane")
    t.start()
    try:
        prompt.run_forever()
    finally:
        bulk.stop()
        t.join()  # like a single worker, let the current job finish (or the container's stop timeout end it)
    if failed:
        raise failed[0]


def main() -> None:
    ap = argparse.ArgumentParser(prog="python -m app.worker")
    ap.add_argument("--role", choices=ROLES, default="all")
    role = ap.parse_args().role
    settings = get_settings()
    logging_setup.install(settings.log_level)
    if role != "indexer":  # the indexer mounts the files read-only
        settings.ensure_dirs()
    schema_guard.check(init_engine(settings.database_url))  # fail closed on a newer database
    if role == "indexer":
        workers = (Worker(settings, worker_id=f"{socket.gethostname()}:{role}:{os.getpid()}", role=role),)
    else:
        workers = lane_workers(settings, role)

    def stop(*_: object) -> None:
        for w in workers:
            w.stop()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    if role != "indexer":
        run_lanes(*workers)
    elif settings.task_reader_socket:
        from .services import attachment_reader
        with attachment_reader.serve(settings, workers[0].store):
            workers[0].run_forever()
    else:
        workers[0].run_forever()


if __name__ == "__main__":
    main()
