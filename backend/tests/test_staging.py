"""Phase 4: temporary staging lifecycle with a controllable clock (local provider)."""

from __future__ import annotations

import hashlib
import os
from datetime import timedelta
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import clock as clock_mod
from app.db import session_scope
from app.main import create_app
from app.models import Attachment, Job, StagedObject
from app.staging import service as stg
from app.staging.base import RemoteRef, TransientStagingError
from app.staging.local import LocalStagingProvider
from app.staging.registry import StagingRegistry
from app.worker import Worker

from . import samples
from .conftest import login, new_conversation, send, upload


class FlakyLocal(LocalStagingProvider):
    """Local provider with injectable failures."""

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.fail_deletes = 0
        self.lie_on_delete = False
        self.fail_uploads = 0
        self.delete_calls = 0

    def delete(self, ref: RemoteRef) -> None:
        self.delete_calls += 1
        if self.fail_deletes > 0:
            self.fail_deletes -= 1
            raise TransientStagingError("simulated provider outage (503)")
        if self.lie_on_delete:
            return  # claims success, object remains
        super().delete(ref)

    def upload(self, local_path, ref, size, sha256, content_type):
        if self.fail_uploads > 0:
            self.fail_uploads -= 1
            # leave a partial object behind like an interrupted multipart upload
            p = self._path(ref)
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(b"partial")
            raise TransientStagingError("simulated upload interruption")
        return super().upload(local_path, ref, size, sha256, content_type)


@pytest.fixture
def env(settings):
    fake = clock_mod.FakeClock()
    clock_mod.set_clock(fake)
    provider = FlakyLocal(settings.staging_local_dir, settings.staging_instance_id)
    registry = StagingRegistry({"local": provider})
    app = create_app(settings, staging=registry, init_db=False)
    with TestClient(app) as c:
        login(c)
        yield {"c": c, "clock": fake, "p": provider, "reg": registry, "settings": settings,
               "worker": Worker(settings, staging=registry, worker_id="w1")}


def ready_export(env) -> tuple[dict, dict]:
    c = env["c"]
    conv = new_conversation(c, "要暂存的会话")
    a = upload(c, conv["id"], "资料.pdf", samples.pdf())
    send(c, conv["id"], "资料", [a["id"]])
    e = c.post(f"/api/conversations/{conv['id']}/exports").json()
    env["worker"].drain()
    e = c.get(f"/api/exports/{e['export_id']}").json()
    assert e["status"] == "ready"
    return e, a


def stage(env, export_id, ttl=3600) -> dict:
    r = env["c"].post("/api/staging", json={"export_id": export_id, "provider": "local", "ttl_seconds": ttl, "confirm_transfer": True})
    assert r.status_code == 202, r.text
    env["worker"].drain()
    return env["c"].get(f"/api/staging/{r.json()['id']}").json()


def remote_path(env, staged: dict) -> Path:
    return env["p"].root / staged["remote_id"]


def test_requires_explicit_opt_in_and_known_provider(env):
    e, _ = ready_export(env)
    c = env["c"]
    r = c.post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 3600})
    assert r.status_code == 400 and "confirm" in r.json()["detail"]
    r = c.post("/api/staging", json={"export_id": e["export_id"], "provider": "gdrive", "ttl_seconds": 3600, "confirm_transfer": True})
    assert r.status_code == 400 and "not available" in r.json()["detail"]
    r = c.post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 10**9, "confirm_transfer": True})
    assert r.status_code in (400, 422)
    with session_scope() as db:
        assert db.query(StagedObject).count() == 0


def test_stage_download_expire_delete_primary_intact(env, settings):
    e, att = ready_export(env)
    c = env["c"]
    s = stage(env, e["export_id"], ttl=3600)
    assert s["state"] == "active" and s["sha256"] == e["archive"]["sha256"]
    assert remote_path(env, s).is_file()

    d = c.post(f"/api/staging/{s['id']}/download").json()
    assert d["kind"] == "proxy" and d["url"].startswith("http://testserver/dl/")
    body = c.get(d["url"].replace("http://testserver", "")).content
    assert hashlib.sha256(body).hexdigest() == e["archive"]["sha256"]

    env["clock"].advance(seconds=3601)
    # Past TTL the copy is no longer served, even before cleanup ran.
    assert c.get(d["url"].replace("http://testserver", "")).status_code in (401, 410)
    assert c.post(f"/api/staging/{s['id']}/download").status_code == 409
    stats = env["worker"].periodic(force=True)["staging_cleanup"]
    assert stats == {"expired": 1, "deleted": 1, "failed": 0}
    s2 = c.get(f"/api/staging/{s['id']}").json()
    assert s2["state"] == "deleted" and s2["delete_reason"] == "expired" and s2["deleted_at"]
    assert not remote_path(env, s).exists()
    assert env["p"].stat(stg.ref_for(_row(s["id"]))) is None

    # Primary attachment untouched.
    with session_scope() as db:
        key = db.get(Attachment, att["id"]).storage_key
    assert (settings.blobs_dir / key).is_file()
    assert hashlib.sha256(c.get(f"/api/attachments/{att['id']}/content").content).hexdigest() == att["sha256"]


def _row(staged_id: str) -> StagedObject:
    with session_scope() as db:
        o = db.get(StagedObject, staged_id)
        db.expunge(o)
        return o


def test_delete_retry_backoff_and_ops_view(env):
    e, _ = ready_export(env)
    c, w, clk = env["c"], env["worker"], env["clock"]
    s = stage(env, e["export_id"], ttl=600)
    env["p"].fail_deletes = 2
    clk.advance(seconds=601)
    w.periodic(force=True)
    o = _row(s["id"])
    assert o.state == "deleting" and o.delete_attempts == 1 and "503" in o.last_error
    assert o.next_attempt_at - clk.now() == timedelta(seconds=30)
    assert remote_path(env, s).is_file()  # not reported deleted

    w.periodic(force=True)  # not due yet -> no new attempt
    assert _row(s["id"]).delete_attempts == 1

    clk.advance(seconds=31)
    w.periodic(force=True)
    o = _row(s["id"])
    assert o.delete_attempts == 2 and o.next_attempt_at - clk.now() == timedelta(seconds=60)
    ops = c.get("/api/ops/status").json()
    assert [p["id"] for p in ops["staging"]["deletion_problems"]] == [s["id"]]

    clk.advance(seconds=61)
    w.periodic(force=True)
    o = _row(s["id"])
    assert o.state == "deleted" and o.last_error is None and not remote_path(env, s).exists()
    assert c.get("/api/ops/status").json()["staging"]["deletion_problems"] == []


def test_unconfirmed_delete_is_not_reported_as_deleted(env):
    e, _ = ready_export(env)
    s = stage(env, e["export_id"], ttl=60)
    env["p"].lie_on_delete = True
    env["clock"].advance(seconds=61)
    env["worker"].periodic(force=True)
    o = _row(s["id"])
    assert o.state == "deleting" and "still exists" in o.last_error


def test_cleanup_survives_worker_restart(env, settings):
    e, _ = ready_export(env)
    s = stage(env, e["export_id"], ttl=60)
    env["p"].fail_deletes = 1
    env["clock"].advance(seconds=61)
    env["worker"].periodic(force=True)
    assert _row(s["id"]).state == "deleting"
    del env["worker"]  # worker process "dies"

    # Simulate a crash *during* a claimed attempt: lease pushed forward, never finished.
    with session_scope() as db:
        o = db.get(StagedObject, s["id"])
        o.next_attempt_at = clock_mod.now() + timedelta(minutes=5)

    # Brand-new worker + brand-new provider instance: all state comes from the DB.
    p2 = LocalStagingProvider(settings.staging_local_dir, settings.staging_instance_id)
    w2 = Worker(settings, staging=StagingRegistry({"local": p2}), worker_id="w2")
    w2.periodic(force=True)
    assert _row(s["id"]).state == "deleting"  # lease not expired yet
    env["clock"].advance(minutes=6)
    w2.periodic(force=True)
    assert _row(s["id"]).state == "deleted"
    assert not (p2.root / s["remote_id"]).exists()


def test_upload_failure_cleans_partial_remote(env):
    e, _ = ready_export(env)
    env["p"].fail_uploads = 1
    r = env["c"].post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 3600, "confirm_transfer": True})
    sid = r.json()["id"]
    env["worker"].drain()
    o = _row(sid)
    assert o.state == "deleting" and o.delete_reason == "upload_failed" and "interruption" in o.upload_error
    partial = env["p"]._path(stg.ref_for(o))
    assert partial.exists()
    env["worker"].periodic(force=True)
    assert _row(sid).state == "deleted" and not partial.exists()


def test_revoke_before_expiry(env):
    e, _ = ready_export(env)
    s = stage(env, e["export_id"], ttl=3600)
    r = env["c"].delete(f"/api/staging/{s['id']}")
    assert r.json()["state"] == "deleting" and r.json()["delete_reason"] == "revoked"
    env["worker"].periodic(force=True)
    assert _row(s["id"]).state == "deleted" and not remote_path(env, s).exists()


def test_already_missing_remote_counts_as_deleted(env):
    e, _ = ready_export(env)
    s = stage(env, e["export_id"], ttl=60)
    remote_path(env, s).unlink()
    env["clock"].advance(seconds=61)
    env["worker"].periodic(force=True)
    assert _row(s["id"]).state == "deleted"


def test_reconcile_orphans_and_missing(env):
    e, _ = ready_export(env)
    keep = stage(env, e["export_id"], ttl=7200)
    vanish = stage(env, e["export_id"], ttl=7200)
    remote_path(env, vanish).unlink()
    orphan = env["p"].root / "stg_orphan" / "leftover.zip"
    orphan.parent.mkdir(parents=True)
    orphan.write_bytes(b"orphan")
    old = (clock_mod.now() - timedelta(hours=3)).timestamp()
    os.utime(orphan, (old, old))
    report = stg.reconcile(env["settings"], env["reg"])
    assert report["local"]["orphans_deleted"] == 1 and report["local"]["missing_marked"] == 1
    assert not orphan.exists() and remote_path(env, keep).is_file()
    assert _row(vanish["id"]).state == "deleted" and _row(vanish["id"]).delete_reason == "missing_on_reconcile"


def test_stage_job_reclaimed_after_worker_crash(env):
    e, _ = ready_export(env)
    r = env["c"].post("/api/staging", json={"export_id": e["export_id"], "provider": "local", "ttl_seconds": 3600, "confirm_transfer": True})
    sid = r.json()["id"]
    from app import jobs

    with session_scope() as db:  # worker claims the job ... and dies
        assert jobs.claim(db, "dead-worker", lease_seconds=600) is not None
    env["worker"].drain()
    assert _row(sid).state == "pending"
    env["clock"].advance(seconds=601)
    env["worker"].drain()
    assert _row(sid).state == "active"
    with session_scope() as db:
        assert db.query(Job).filter(Job.kind == "stage_upload").one().attempts == 2


def test_provider_listing_and_test_endpoint(env):
    c = env["c"]
    items = {p["provider"]: p for p in c.get("/api/staging/providers").json()["items"]}
    assert items["local"]["configured"] and not items["gdrive"]["configured"] and not items["oss"]["configured"]
    assert c.post("/api/staging/providers/local/test").json()["ok"] is True
    assert c.post("/api/staging/providers/oss/test").json()["ok"] is False
