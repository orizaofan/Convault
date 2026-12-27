"""A long export or staging upload must not delay wake-ups, schedules or the health check's view of a lane."""

import threading
import time
from datetime import timedelta
from types import SimpleNamespace

import pytest

from app import clock, jobs
from app.db import control_session
from app.healthcheck import worker_healthy
from app.models import Job, WorkerHeartbeat
from app.worker import PROMPT_KINDS, Worker, lane_workers, run_lanes


def _enqueue(kind: str) -> int:
    with control_session() as db:
        return jobs.enqueue(db, kind, {}, user_id=1).id


def _status(job_id: int) -> str:
    with control_session() as db:
        return db.get(Job, job_id).status


def _wait(check, seconds: float = 10) -> bool:
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        if check():
            return True
        time.sleep(0.02)
    return False


@pytest.mark.parametrize("role", ["main", "all"])
def test_lanes_split_every_handler_exactly_once(settings, role):
    prompt, bulk = lane_workers(settings, role)
    assert set(prompt.handlers) == PROMPT_KINDS
    assert not set(prompt.handlers) & set(bulk.handlers)
    assert set(prompt.handlers) | set(bulk.handlers) == set(Worker(settings, role=role).handlers)
    assert prompt.worker_id != bulk.worker_id


@pytest.mark.parametrize("role", ["main", "all"])
def test_bulk_start_recovers_pre_split_leases_without_touching_live_work(settings, monkeypatch, role):
    import os
    import socket

    prompt, bulk = lane_workers(settings, role)
    previous_id = f"{socket.gethostname()}:{role}:{os.getpid()}"
    export = _enqueue("build_export")
    upload = _enqueue("stage_upload")
    wake = _enqueue("wake_agent")
    other = _enqueue("purge_deleted")
    with control_session() as db:
        assert jobs.claim(db, previous_id, 600, ["build_export"]).id == export
        assert jobs.claim(db, previous_id, 600, ["stage_upload"]).id == upload
        assert jobs.claim(db, prompt.worker_id, 600, ["wake_agent"]).id == wake
        assert jobs.claim(db, "other-host:main:1", 600, ["purge_deleted"]).id == other

    # Inspect just after startup, before the bulk lane starts polling.
    monkeypatch.setattr(bulk, "_run_loop", lambda: None)
    bulk.run_forever()
    assert _status(export) == _status(upload) == "queued"
    assert _status(wake) == _status(other) == "running"
    with control_session() as db:
        assert jobs.claim(db, bulk.worker_id, 600, ["build_export"]).id == export
        assert jobs.claim(db, bulk.worker_id, 600, ["stage_upload"]).id == upload


def test_lanes_split_every_periodic_task_exactly_once(settings):
    prompt, bulk = (w.periodic(force=True) for w in lane_workers(settings, "all"))
    assert not set(prompt) & set(bulk)
    assert set(prompt) | set(bulk) == set(Worker(settings).periodic(force=True))
    assert {"schedules", "telegram_polling", "handoffs_settled", "questions_expired", "stalled_notified"} == set(prompt)


def test_wake_up_is_delivered_while_an_export_is_still_running(settings):
    settings.worker_poll_seconds = 0.02
    prompt, bulk = lane_workers(settings, "main")
    started, release = threading.Event(), threading.Event()

    def slow_export(_payload):
        started.set()
        assert release.wait(20)

    bulk.handlers["build_export"] = slow_export
    prompt.handlers["wake_agent"] = lambda _payload: None
    export = _enqueue("build_export")
    process = threading.Thread(target=run_lanes, args=(prompt, bulk))
    process.start()
    try:
        assert started.wait(10)
        wake = _enqueue("wake_agent")
        assert _wait(lambda: _status(wake) == "done")
        assert _status(export) == "running"
        release.set()
        assert _wait(lambda: _status(export) == "done")
        with control_session() as db:
            lanes = {h.info["lane"] for h in db.query(WorkerHeartbeat)}
        assert lanes == {"prompt", "bulk"}
    finally:
        release.set()
        prompt.stop()
        process.join(10)
    assert not process.is_alive()


def test_a_dead_bulk_lane_ends_the_process(settings, monkeypatch):
    prompt, bulk = lane_workers(settings, "main")

    def broken():
        raise RuntimeError("bulk lane broke")

    monkeypatch.setattr(bulk, "run_forever", broken)
    with pytest.raises(RuntimeError, match="bulk lane broke"):
        run_lanes(prompt, bulk)


def test_health_needs_every_lane_of_one_process():
    now = clock.now()

    def beat(age, pid=1, **info):
        return SimpleNamespace(last_seen_at=now - timedelta(seconds=age), info={"role": "main", "pid": pid, **info})

    assert not worker_healthy([], now)
    assert worker_healthy([beat(5, lane="prompt"), beat(5, lane="bulk")], now)
    assert not worker_healthy([beat(5, lane="prompt"), beat(200, lane="bulk")], now)
    assert not worker_healthy([beat(5, lane="prompt")], now)
    assert not worker_healthy([beat(5, lane="prompt"), beat(5, pid=2, lane="bulk")], now)
    assert worker_healthy([beat(5)], now)  # the indexer has no lanes
    assert worker_healthy([beat(9999, pid=7), beat(5, lane="prompt"), beat(5, lane="bulk")], now)
