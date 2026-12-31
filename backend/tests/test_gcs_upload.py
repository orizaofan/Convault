"""No PostgreSQL, credentials or live cloud bucket required."""
import asyncio
import hashlib
from concurrent.futures import ThreadPoolExecutor
from contextlib import nullcontext
from threading import BoundedSemaphore, Event
from datetime import timedelta
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
import requests
from fastapi import FastAPI, HTTPException, Response
from fastapi.testclient import TestClient

from app import clock
from app.api import routes_recorder
from app.config import Settings
from app.db import get_current_tenant, tenant_context
from app.security.auth import Principal, optional_principal
from app.services import gcs_upload as gcs, uploads

BODY = b"video"
SHA = hashlib.sha256(BODY).hexdigest()
UPLOAD = "ups_" + "1" * 32
PATH = f"/api/upload-sessions/{UPLOAD}/gcs"
BUCKET = "convault-pilot"
SECRET = "test-session-not-for-logs"
URL = gcs.ORIGIN + f"/upload/storage/v1/b/{BUCKET}/o?uploadType=resumable&upload_id=" + SECRET


class Cloud:
    def __init__(self):
        self.calls = []
        self.name = None
        self.data = None
        self.location = URL
        self.cleanup_error = False
        self.expire_during_download = False

    def request(self, method, url, **opts):
        self.calls.append(method)
        assert url.startswith(gcs.ORIGIN + "/") and opts["allow_redirects"] is False
        params = opts.get("params", {})
        if method == "POST":
            self.name = params["name"]
            assert self.name.startswith(gcs.PREFIX)
            assert params["ifGenerationMatch"] == "0" and params["uploadType"] == "resumable"
            assert opts["headers"]["X-Upload-Content-Length"] == str(len(BODY))
            assert opts["json"]["metadata"] == {"sha256": SHA}
            return nullcontext(SimpleNamespace(status_code=200, headers={"Location": self.location}))
        assert "%2F" in url and UPLOAD not in url
        if method == "DELETE":
            assert params == {"ifGenerationMatch": "78"}
            if self.cleanup_error:
                raise requests.ConnectionError(SECRET)
            self.data = None
            return nullcontext(SimpleNamespace(status_code=204))
        if "alt" in params:
            assert params == {"alt": "media", "ifGenerationMatch": "78"} and opts["stream"]
            if self.expire_during_download:
                self.row.expires_at = clock.now() - timedelta(minutes=1)
            return nullcontext(SimpleNamespace(status_code=200, headers={},
                               iter_content=lambda _: (self.data[:2], self.data[2:])))
        info = {"bucket": BUCKET, "name": self.name, "size": "5", "generation": "78", "metadata": {"sha256": SHA}}
        return nullcontext(SimpleNamespace(status_code=404 if self.data is None else 200, json=lambda: info))


@pytest.fixture
def pilot(tmp_path, monkeypatch):
    config = Settings(gcs_upload_bucket=BUCKET, gcs_upload_user_ids="42,43", data_dir=tmp_path)
    config.resumable_dir.mkdir()
    part = uploads.part_path(config, UPLOAD)
    part.touch()
    cloud = Cloud()
    principal = Principal("user", user_id=42)
    cloud.row = SimpleNamespace(id=UPLOAD, work_run_id=None, status="pending", user_id=42, conversation_id="conv_1",
        received_bytes=0, expires_at=clock.now() + timedelta(minutes=10), declared_size=len(BODY),
        error=None, original_name="private.mp4", declared_sha256=None, writer_lease=None, writer_lease_at=None,
        token_id=None, ingest_stream_id=None)
    db = Mock()
    db.scalar.return_value = cloud.row
    monkeypatch.setattr(uploads, "session_scope", lambda: nullcontext(db))
    monkeypatch.setattr(uploads.conv_svc, "get_conversation", lambda *_: None)
    monkeypatch.setattr(gcs.google.auth, "default", lambda **_: (object(), None))
    monkeypatch.setattr(gcs, "AuthorizedSession", lambda _: nullcontext(cloud))
    app = FastAPI()
    app.include_router(routes_recorder.router)
    app.state.settings = config
    app.dependency_overrides[optional_principal] = lambda: principal
    with TestClient(app) as http:
        def post(commit=False, **changes):
            data = dict(offset=0, size_bytes=len(BODY), sha256=SHA, commit=commit)
            return http.post(PATH, json={**data, **changes})
        yield cloud, principal, config, post, part


@pytest.mark.parametrize("cleanup_error", [True, False])
def test_handoff_replay_and_cleanup(pilot, cleanup_error, caplog):
    cloud, _, _, post, part = pilot
    issued = post()
    assert issued.json() == {"already_uploaded": False, "session_url": URL}
    assert "no-store" in issued.headers["cache-control"]
    assert cloud.row.writer_lease is None
    assert post(True).status_code == 409
    cloud.data = BODY
    cloud.cleanup_error = cleanup_error
    # The phone lost the Google PUT reply. No second session should be issued.
    assert post().json() == {"already_uploaded": True}
    assert cloud.calls.count("POST") == 1
    done = post(True)
    assert done.json()["received_bytes"] == len(BODY) and part.read_bytes() == BODY
    assert cloud.calls[-1] == "DELETE" and (cloud.data is None) != cleanup_error
    calls = len(cloud.calls)
    assert post(True).status_code == 409 and len(cloud.calls) == calls
    assert SECRET not in caplog.text + done.text


def test_reject_disabled_other_owner_shared_token_and_invalid_offset(pilot):
    cloud, p, config, post, _ = pilot
    assert post(False, size_bytes=0).status_code == 422
    assert post(False, offset=1).status_code == 409
    assert post(False, sha256="xyz").status_code == 422
    p.kind = "token"
    assert post().status_code == 403
    p.kind = "user"
    for uid, space, bucket in [(43, None, BUCKET), (42, 7, BUCKET), (44, None, BUCKET), (42, None, "")]:
        p.user_id, p.space_id, config.gcs_upload_bucket = uid, space, bucket
        with pytest.raises(uploads.NotFound):
            gcs.transfer(config, p, UPLOAD, 0, len(BODY), SHA, commit=False)
    assert not cloud.calls and cloud.row.writer_lease is None


@pytest.mark.parametrize("location", [URL.replace("https:", "http:"), URL.replace(".com/", ".com.evil/"),
                                      URL.replace("/upload/", "/other/"), URL.split("?")[0], URL + "#user"])
def test_never_return_untrusted_session_url(pilot, location):
    cloud, _, _, post, _ = pilot
    cloud.location = location
    bad = post()
    assert bad.status_code == 503 and SECRET not in bad.text and cloud.row.writer_lease is None


def test_wrong_bytes_are_discarded_and_an_expired_upload_cannot_commit(pilot):
    cloud, _, _, post, part = pilot
    assert post().status_code == 200
    cloud.data = b"wrong"
    assert post(True).status_code == 503 and cloud.data is None
    assert not part.read_bytes() and cloud.row.writer_lease is None
    assert post().status_code == 200
    cloud.data = BODY
    cloud.expire_during_download = True
    with pytest.raises(uploads.Invalid):
        post(True)
    assert cloud.row.received_bytes == 0 and cloud.row.writer_lease is None
    assert not part.read_bytes() and not list(part.parent.glob("*.chunk"))


def test_offered_only_in_approved_personal_space(monkeypatch):
    from app.api import routes_admin

    monkeypatch.setattr(routes_admin, "effective_quota_bytes", lambda *_: 10_000)
    settings = Settings(gcs_upload_bucket="", gcs_upload_user_ids="")
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=settings)))

    def offered(principal):
        result = routes_admin.public_config(request, principal, None)
        assert BUCKET not in str(result) and "gcs_upload_user_ids" not in result
        return result["gcs_upload_enabled"]

    p = Principal("user", user_id=42)
    assert offered(p) is False
    settings.gcs_upload_bucket = BUCKET
    assert offered(p) is False
    settings.gcs_upload_user_ids = "142, 42"
    assert offered(p) is True
    assert offered(Principal("user", user_id=2)) is False
    assert offered(Principal("user", user_id=42, space_id=88)) is False
    assert offered(Principal("token", user_id=42)) is False


def test_multi_part_and_concurrent_writer(pilot):
    cloud, _, config, post, part = pilot
    config.upload_chunk_bytes = len(BODY)
    cloud.row.declared_size = len(BODY) * 2
    cloud.row.writer_lease = "another"
    cloud.row.writer_lease_at = clock.now()
    assert post().status_code == 409 and not cloud.calls
    assert cloud.row.writer_lease == "another"
    cloud.row.writer_lease = cloud.row.writer_lease_at = None
    names = set()
    for offset in [0, len(BODY)]:
        assert post(offset=offset).status_code == 200
        assert cloud.name not in names
        names.add(cloud.name)
        cloud.data = BODY
        assert post(True, offset=offset).json()["received_bytes"] == offset + len(BODY)
    assert part.read_bytes() == BODY + BODY


def test_metadata_mismatch_cannot_read_or_delete_other_objects(pilot):
    cloud, _, _, post, part = pilot
    assert post().status_code == 200
    cloud.data = BODY
    cloud.name = "unrelated"
    assert post(True).status_code == 503
    assert cloud.calls == ["GET", "POST", "GET"]
    assert cloud.row.writer_lease is None and not part.read_bytes()


def test_slow_cloud_request_limits_concurrency_before_lease(pilot, monkeypatch):
    cloud, _, _, post, _ = pilot
    started, release = Event(), Event()
    real_request = cloud.request

    def slow_request(*args, **kwargs):
        started.set()
        assert release.wait(10)
        return real_request(*args, **kwargs)

    monkeypatch.setattr(routes_recorder, "_GCS_SLOTS", BoundedSemaphore(1))
    monkeypatch.setattr(cloud, "request", slow_request)
    with ThreadPoolExecutor(1) as executor:
        first = executor.submit(post)
        try:
            assert started.wait(5)
            lease = cloud.row.writer_lease
            assert lease
            busy = post()
            assert busy.status_code == 503 and busy.headers["Retry-After"] == "2"
            assert cloud.row.writer_lease == lease and not cloud.calls
        finally:
            release.set()
        assert first.result(timeout=5).status_code == 200
    assert cloud.row.writer_lease is None
    assert post().status_code == 200


def test_cancelled_cloud_request_keeps_slot_and_isolates_tenant(monkeypatch):
    # Use a single worker to prove a later request gets a fresh context.
    entered, release = Event(), Event()
    seen = []
    slots = BoundedSemaphore(1)
    monkeypatch.setattr(routes_recorder, "_GCS_SLOTS", slots)

    def slow_transfer(*args, **kwargs):
        seen.append(get_current_tenant().user_id)
        entered.set()
        assert release.wait(5)
        return {"already_uploaded": True}

    monkeypatch.setattr(gcs, "transfer", slow_transfer)
    body = routes_recorder.CloudChunkIn(offset=0, size_bytes=len(BODY), sha256=SHA, commit=False)
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(settings=Settings())))

    async def request_for(uid):
        with tenant_context(uid):
            return await routes_recorder.google_chunk(UPLOAD, body, request, Response(), Principal("user", user_id=uid))

    async def exercise():
        task = asyncio.create_task(request_for(42))
        try:
            assert await asyncio.to_thread(entered.wait, 3)
            task.cancel()
            with pytest.raises(asyncio.CancelledError):
                await task
            with pytest.raises(HTTPException) as error:
                await request_for(43)
            assert error.value.status_code == 503 and seen == [42]
        finally:
            release.set()
        assert await asyncio.to_thread(slots.acquire, timeout=3)
        slots.release()
        assert await request_for(43) == {"already_uploaded": True}
        assert seen == [42, 43]

    with ThreadPoolExecutor(1) as pool:
        monkeypatch.setattr(routes_recorder, "_GCS_POOL", pool)
        asyncio.run(exercise())
