"""HTTP, storage and MCP failure correlation without credentials or file contents."""

import io
import json
import logging
import re
import subprocess
import zipfile
from concurrent.futures import ThreadPoolExecutor
from unittest.mock import patch

import pytest

from app.api import routes_admin, routes_recorder
from app.db import session_scope
from app.models import Attachment
from app.services import attachments
from app.storage.blobs import MinioBlobStore

from . import samples
from .content_samples import docx
from .conftest import make_token, new_conversation, send, upload
from .test_minio_blobs import FakeS3Client, FakeS3Error

SECRET = "TRACE_PRIVATE_MARKER"


def bound(client, pdf=False):
    cid = new_conversation(client, SECRET)["id"]
    att = upload(client, cid, SECRET + (".pdf" if pdf else ".txt"),
                 samples.pdf() if pdf else SECRET.encode(), "application/pdf" if pdf else "text/plain")
    aid = att["id"]
    send(client, cid, "", [aid])
    with session_scope() as db:
        key = db.get(Attachment, aid).storage_key
    url = client.post(f"/api/attachments/{aid}/download-url", json={}).json()["url"]
    return aid, key, url


def events(caplog):
    return [json.loads(r.getMessage()) for r in caplog.records if r.name == "app.request_trace"]


def failure(caplog, response, status, stage):
    assert response.status_code == status
    rid = response.headers["X-Request-ID"]
    assert re.fullmatch("[a-f0-9]{32}", rid)
    matches = [e for e in events(caplog) if e["request_id"] == rid]
    assert len(matches) == 1, matches
    event = matches[0]
    assert event["stage"] == stage and event["status"] == status
    assert event["duration_ms"] >= 0
    assert SECRET not in json.dumps(event)
    return event


def test_download_id_isolation_and_redaction(client, app, caplog):
    a, key, url = bound(client)
    b, key_b, _ = bound(client)
    url += "/" + SECRET + ".pdf?token=" + SECRET
    headers = {"X-Request-ID": "a" * 32, "Referer": SECRET}
    assert client.get(url, headers=headers).status_code == 200
    app.state.store.local_path(key).unlink()
    app.state.store.local_path(key_b).unlink()
    with ThreadPoolExecutor(4) as pool:
        responses = list(pool.map(lambda i: client.get(
            url if i % 2 else f"/api/attachments/{b}/content", headers=headers), range(8)))
    ids = set()
    for i, response in enumerate(responses):
        e = failure(caplog, response, 410, "local_stat")
        assert e["attachment_suffix"] == (a if i % 2 else b)[-12:]
        assert e["route"] == ("/dl/{token}/{filename}" if i % 2 else "/api/attachments/{attachment_id}/content")
        assert e["reason"] == "path_missing"
        ids.add(e["request_id"])
    assert len(ids) == 8 and "a" * 32 not in ids
    assert all(s not in json.dumps(events(caplog)) for s in (a, b, key, key_b, "cvd_", SECRET))
    assert client.get("/readyz").status_code == 200 and len(events(caplog)) == 8


def test_minio_failure_stages(client, app, tmp_path, caplog):
    aid, key, url = bound(client)
    fake = FakeS3Client(bucket_exists=False)
    store = MinioBlobStore(endpoint_url=None, bucket="convault-blobs", tmp_dir=tmp_path / "tmp",
                           access_key="", secret_key="", client=fake, auto_create_bucket=False)
    app.state.store = store
    e = failure(caplog, client.get(url), 503, "bucket_check")
    assert e["storage_status"] == 404 and e["storage_code"] == "NoSuchBucket"
    fake.buckets.add(store.bucket)
    e = failure(caplog, client.get(url), 410, "head_object")
    assert e["storage_code"] == "NoSuchKey" and e["attachment_suffix"] == aid[-12:]
    fake.objects[store.bucket, key] = (SECRET.encode(), {})
    # SDK clients generate exception subclasses from service metadata.
    from botocore.exceptions import ClientError
    sdk_error = type("PrivateError", (ClientError,), {})(
        {"Error": {"Code": "AccessDenied", "Message": SECRET}, "ResponseMetadata": {"HTTPStatusCode": 403}},
        "GetObject")
    for method, stage, headers, error, http in (
        ("get_object", "get_object", {}, sdk_error, 503),
        ("head_object", "head_object", {}, FakeS3Error(503, "SlowDown", SECRET), 503),
        ("head_object", "head_object", {}, FakeS3Error(404, "NoSuchBucket", SECRET), 410),
        ("get_object", "get_object", {}, FakeS3Error(403, "AccessDenied", SECRET), 503),
        ("get_object", "get_object", {}, TimeoutError(SECRET), 503),
        ("get_object", "get_range", {"Range": "bytes=0-0"}, FakeS3Error(404, "NoSuchKey", SECRET), 410),
        ("get_object", "get_range", {"Range": "bytes=0-0"}, FakeS3Error(403, SECRET, SECRET), 503),
    ):
        with patch.object(fake, method, side_effect=error):
            if method == "get_object":
                assert client.head(url).status_code == 200
            e = failure(caplog, client.get(url, headers=headers), http, stage)
            assert e["range"] == bool(headers) and e["blob_backend"] == "minio"
            if isinstance(error, ClientError):
                assert e["error_type"] == "ClientError" and e["storage_code"] == "AccessDenied"
            elif isinstance(error, FakeS3Error):
                code = error.response["Error"]["Code"]
                assert e.get("storage_code") == (code if code != SECRET else None)
                assert e["storage_status"] == error.response["ResponseMetadata"]["HTTPStatusCode"]
            else:
                assert e["error_type"] == "TimeoutError"
    assert client.get(url, headers={"Range": "bytes=0-0"}).status_code == 206
    assert key not in json.dumps(events(caplog))


def test_preview_failure_differentiation(client, app, caplog):
    aid, key, _ = bound(client, pdf=True)
    path = f"/api/attachments/{aid}/pdf"
    with patch.object(attachments, "_run_preview", side_effect=subprocess.TimeoutExpired(SECRET, 15)):
        e = failure(caplog, client.get(path), 503, "pdf_render")
        assert e["reason"] == "timeout"
    with patch.object(attachments, "_render_slots") as slots:
        slots.acquire.return_value = False
        assert failure(caplog, client.get(path), 503, "pdf_render")["reason"] == "busy"
    with patch.object(app.state.store, "materialize", side_effect=OSError(SECRET)):
        e = failure(caplog, client.get(path + "/pages/1"), 503, "pdf_io")
        assert e["reason"] == "storage_error"
    app.state.store.local_path(key).unlink()
    assert failure(caplog, client.get(path), 410, "materialize")["attachment_suffix"] == aid[-12:]


def test_ready_and_gcs_failures(client, app, caplog):
    with patch.object(routes_admin, "session_scope", side_effect=RuntimeError(SECRET)):
        failure(caplog, client.get("/readyz"), 503, "database_check")
    with patch.object(app.state.store, "check_ready", side_effect=OSError(SECRET)):
        resp = client.get("/readyz")
        assert SECRET not in resp.text
        failure(caplog, resp, 503, "storage_check")
    path = f"/api/upload-sessions/{SECRET}/gcs"
    body = {"offset": 0, "size_bytes": 1, "sha256": "0" * 64, "commit": False}
    with patch.object(routes_recorder, "_GCS_SLOTS") as slots:
        slots.acquire.return_value = False
        resp = client.post(path, json=body)
        failure(caplog, resp, 503, "gcs_admission")
        assert resp.headers["Retry-After"] == "2"
    gcs = routes_recorder.gcs_upload
    with patch.object(gcs, "transfer", side_effect=gcs.CloudUnavailable(SECRET)):
        failure(caplog, client.post(path, json=body), 503, "gcs_transfer")


def test_mcp_http_success_with_missing_attachment(client, app, caplog):
    aid, key, _ = bound(client)
    token = make_token(client)["token"]
    app.state.store.local_path(key).unlink()

    def call(name, **kwargs):
        return client.post("/mcp", headers={"Authorization": "Bearer " + token,
                           "Accept": "application/json, text/event-stream"},
                           json={"jsonrpc": "2.0", "id": 7, "method": "tools/call",
                                 "params": {"name": name, "arguments": {"attachment_id": aid, **kwargs}}})

    for name, issue, kwargs in (("get_attachment", "inline_read_failed", {"include_text": True}),
                                ("read_attachment", "missing", {})):
        resp = call(name, **kwargs)
        assert resp.status_code == 200
        assert not resp.json()["result"].get("isError"), resp.json()["result"].keys()
        e, = [v for v in events(caplog) if v["request_id"] == resp.headers["X-Request-ID"]]
        assert e["issue"] == issue and e["tool"] == name and e["status"] == 200
        assert e["route"] == "/mcp" and e["attachment_suffix"] == aid[-12:]
        assert e["event"] == "mcp_attachment_issue"
    assert all(x not in json.dumps(events(caplog)) for x in (SECRET, key, aid, token, "cvd_"))


def test_work_reader_issues_do_not_log_inputs_or_untrusted_errors(client, anon, caplog):
    from app.services import attachment_reader
    from .test_work_attachments import claim

    _, token, aids, lease, read = claim(client, anon, [(SECRET + ".txt", SECRET.encode(), "text/plain")])
    for issue in ("reader_unavailable", "busy_retry_same_read", "checksum_mismatch", SECRET):
        with patch.object(attachment_reader, "read", return_value={"issue": issue}):
            assert read(0)["available"] is False
        event = events(caplog)[-1]
        assert event["tool"] == "read_work_attachment" and event["status"] == 200
        assert event["issue"] == (issue if issue != SECRET else "other")
        assert event["attachment_suffix"] == aids[0][-12:]
    assert all(v not in json.dumps(events(caplog)) for v in (SECRET, lease["lease_token"], token["token"], aids[0]))


def test_public_link_and_invite_gone(client, caplog):
    from .test_sharing import share, rel

    cid = new_conversation(client, SECRET)["id"]
    send(client, cid, SECRET)
    link = share(client, cid, hours=1)
    client.delete(f"/api/share-links/{link['id']}")
    failure(caplog, client.get(rel(link["url"])), 410, "public_link")
    failure(caplog, client.get("/api/org-invites/" + SECRET), 410, "invitation")
    assert "cvs_" not in json.dumps(events(caplog))


def test_uvicorn_access_uses_template_and_generated_id(app, client, caplog):
    logger = logging.getLogger("uvicorn.access")

    @app.get("/api/test-log/{name}")
    def example(name: str):
        logger.info('%s - "%s %s HTTP/%s" %d', "192.0.2.3", "GET", "/api/test-log/" + name + "?token=" + name,
                    "1.1", 200)
        return {}

    # Uvicorn may have configured both this logger and its parent before this test.
    # Capture here once, without forwarding the same record to another pytest handler.
    with (
        caplog.at_level(logging.INFO, logger=logger.name),
        patch.object(logger, "handlers", [caplog.handler]),
        patch.object(logger, "propagate", False),
    ):
        res = client.get("/api/test-log/" + SECRET)
    line, = [r.getMessage() for r in caplog.records if r.name == logger.name]
    assert res.headers["X-Request-ID"] in line
    assert "/api/test-log/{name}" in line and SECRET not in line and "192.0.2.3" not in line


@pytest.mark.parametrize("kind", ["text", "office", "archive"])
def test_missing_preview_identifies_attachment(client, app, caplog, kind):
    z = io.BytesIO()
    with zipfile.ZipFile(z, "w") as archive:
        archive.writestr("file.txt", SECRET)
    ext, body, mime = {
        "text": ("txt", SECRET.encode(), "text/plain"),
        "office": ("docx", docx([SECRET]), "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
        "archive": ("zip", z.getvalue(), "application/zip"),
    }[kind]
    cid = new_conversation(client, SECRET)["id"]
    aid = upload(client, cid, SECRET + "." + ext, body, mime)["id"]
    send(client, cid, "", [aid])
    with session_scope() as db:
        app.state.store.local_path(db.get(Attachment, aid).storage_key).unlink()
    resp = client.get(f"/api/attachments/{aid}/{kind}")
    stage = "read_head" if kind == "text" else "materialize"
    assert failure(caplog, resp, 410, stage)["attachment_suffix"] == aid[-12:]
