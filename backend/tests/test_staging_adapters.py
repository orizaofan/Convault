"""Unit tests of the Google Drive / Alibaba OSS / S3 adapters against IN-MEMORY FAKES.

These check request construction and error semantics of our adapter code.
They are NOT live integration tests; see test_staging_live.py for those.
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.parse
import uuid
from pathlib import Path

import pytest

from app.config import Settings
from app.staging.base import PermanentStagingError, RemoteRef, TransientStagingError


def _file(tmp_path: Path, data: bytes = b"zip-bytes" * 1000) -> tuple[Path, int, str]:
    p = tmp_path / "a.zip"
    p.write_bytes(data)
    return p, len(data), hashlib.sha256(data).hexdigest()


# ------------------------------------------------------------- Google Drive


class FakeResp:
    def __init__(self, status: int, body=None, headers=None, raw: bytes = b""):
        self.status_code = status
        self._body = body
        self.headers = headers or {}
        self.text = json.dumps(body) if body is not None else ""
        self._raw = raw

    def json(self):
        return self._body

    def iter_content(self, n):
        yield self._raw


class FakeDrive:
    """Tiny model of Drive v3 semantics relevant to the adapter."""

    def __init__(self):
        self.files: dict[str, dict] = {}
        self.blobs: dict[str, bytes] = {}
        self.sessions: dict[str, dict] = {}
        self.calls: list[tuple[str, str]] = []

    def _match(self, q: str, f: dict) -> bool:
        for parent in re.findall(r"'([^']+)' in parents", q):
            if parent not in f.get("parents", []):
                return False
        for k, v in re.findall(r"appProperties has \{ key='([^']+)' and value='([^']+)' \}", q):
            if (f.get("appProperties") or {}).get(k) != v:
                return False
        if "trashed=false" in q and f.get("trashed"):
            return False
        m = re.search(r"name='([^']+)'", q)
        if m and f.get("name") != m.group(1):
            return False
        return True

    def request(self, method, url, params=None, json=None, data=None, headers=None, timeout=None, stream=False):  # noqa: A002
        self.calls.append((method, url))
        params = params or {}
        if url.endswith("/about"):
            return FakeResp(200, {"user": {"emailAddress": "me@example.com"}})
        if method == "GET" and url.endswith("/drive/v3/files") and "/upload/" not in url:
            return FakeResp(200, {"files": [f for f in self.files.values() if self._match(params.get("q", ""), f)]})
        if method == "POST" and url.endswith("/drive/v3/files") and "/upload/" not in url:
            fid = uuid.uuid4().hex
            self.files[fid] = {"id": fid, **json}
            return FakeResp(200, {"id": fid})
        if method == "POST" and "/upload/drive/v3/files" in url:
            sid = uuid.uuid4().hex
            self.sessions[sid] = {"meta": __import__("json").loads(data), "buf": b"", "size": int(headers["X-Upload-Content-Length"])}
            return FakeResp(200, {}, headers={"Location": f"https://upload.example/session/{sid}"})
        if method == "PUT" and "/session/" in url:
            s = self.sessions[url.rsplit("/", 1)[1]]
            s["buf"] += data
            if len(s["buf"]) < s["size"]:
                return FakeResp(308)
            fid = uuid.uuid4().hex
            meta = s["meta"]
            self.files[fid] = {"id": fid, "name": meta["name"], "parents": meta["parents"], "appProperties": meta["appProperties"],
                               "size": str(len(s["buf"])), "sha256Checksum": hashlib.sha256(s["buf"]).hexdigest(), "trashed": False}
            self.blobs[fid] = s["buf"]
            return FakeResp(200, self.files[fid])
        m = re.search(r"/drive/v3/files/([^/?]+)$", url)
        if m:
            fid = m.group(1)
            if fid not in self.files:
                return FakeResp(404, {"error": "notFound"})
            if method == "GET":
                if params.get("alt") == "media":
                    return FakeResp(200, raw=self.blobs[fid])
                return FakeResp(200, self.files[fid])
            if method == "DELETE":
                del self.files[fid]  # permanent deletion (not trash)
                self.blobs.pop(fid, None)
                return FakeResp(204)
        raise AssertionError(f"unexpected call {method} {url}")


def drive(settings: Settings, fake: FakeDrive):
    from app.staging.gdrive import GoogleDriveProvider

    return GoogleDriveProvider(settings, session=fake)


def test_gdrive_upload_tags_private_folder_and_permanent_delete(settings, tmp_path):
    fake = FakeDrive()
    p = drive(settings, fake)
    path, size, sha = _file(tmp_path, b"x" * (9 * 1024 * 1024))  # > one 8 MiB chunk
    ref = RemoteRef(staged_id="stg_1", object_name="export.zip")
    obj = p.upload(path, ref, size, sha, "application/zip")
    f = fake.files[obj.remote_id]
    folder = p.folder_id()
    assert f["parents"] == [folder] and fake.files[folder]["mimeType"] == "application/vnd.google-apps.folder"
    assert f["appProperties"]["convault_app"] == "convault" and f["appProperties"]["convault_staged_id"] == "stg_1"
    assert not any("permissions" in u for _, u in fake.calls), "never creates sharing permissions"
    assert p.stat(RemoteRef("stg_1", "export.zip", obj.remote_id)).size_bytes == size
    assert b"".join(p.open_stream(RemoteRef("stg_1", "export.zip", obj.remote_id))) == path.read_bytes()
    assert p.signed_url(ref, 60, "x") is None and p.capabilities().download_methods == ["proxy"]
    p.delete(RemoteRef("stg_1", "export.zip", obj.remote_id))
    assert obj.remote_id not in fake.files
    assert p.stat(RemoteRef("stg_1", "export.zip", obj.remote_id)) is None
    p.delete(RemoteRef("stg_1", "export.zip", obj.remote_id))  # idempotent on 404


def test_gdrive_refuses_to_delete_unrelated_files(settings):
    fake = FakeDrive()
    p = drive(settings, fake)
    fake.files["user-doc"] = {"id": "user-doc", "name": "taxes.pdf", "parents": [p.folder_id()], "appProperties": {}}
    with pytest.raises(PermanentStagingError):
        p.delete(RemoteRef("stg_x", "taxes.pdf", "user-doc"))
    assert "user-doc" in fake.files
    assert [o.remote_id for o in p.list_owned()] == []


def test_gdrive_partial_lookup_and_trashed_orphans(settings, tmp_path):
    fake = FakeDrive()
    p = drive(settings, fake)
    path, size, sha = _file(tmp_path)
    obj = p.upload(path, RemoteRef("stg_2", "e.zip"), size, sha, "application/zip")
    fake.files[obj.remote_id]["trashed"] = True  # someone moved it to trash: still occupies storage
    assert [o.remote_id for o in p.list_owned()] == [obj.remote_id]
    p.delete(RemoteRef("stg_2", "e.zip"))  # no remote id recorded -> found via appProperties
    assert obj.remote_id not in fake.files


def test_gdrive_error_mapping(settings):
    class Failing(FakeDrive):
        def request(self, method, url, **kw):
            if url.endswith("/about"):
                return FakeResp(503, {"error": "backendError"})
            return FakeResp(403, {"error": "insufficientPermissions"})

    p = drive(settings, Failing())
    with pytest.raises(TransientStagingError):
        p.test_access()
    with pytest.raises(PermanentStagingError):
        p.stat(RemoteRef("s", "n", "id"))


# -------------------------------------------------------------- Alibaba OSS


def _oss2():
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        import oss2
    return oss2


class FakeOSSBucket:
    bucket_name = "test-bucket"

    def __init__(self, versioned=False):
        self.objects: dict[str, dict] = {}  # key -> {versions: {vid: (data, headers)}}
        self.versioned = versioned
        self.deleted_calls: list[tuple[str, dict | None]] = []
        self.fail_status: int | None = None

    def _maybe_fail(self):
        if self.fail_status:
            oss2 = _oss2()
            raise oss2.exceptions.ServerError(self.fail_status, {}, b"", {"Code": "X", "Message": "boom"})

    def put(self, key, data, headers):
        vid = uuid.uuid4().hex if self.versioned else None
        self.objects.setdefault(key, {})[vid] = (data, headers)
        return vid

    def put_object(self, key, data, headers=None):
        self._maybe_fail()
        return type("R", (), {"versionid": self.put(key, data, headers or {})})()

    def head_object(self, key, params=None, headers=None):
        self._maybe_fail()
        oss2 = _oss2()
        versions = self.objects.get(key, {})
        vid = (params or {}).get("versionId")
        if not versions or (vid is not None and vid not in versions):
            raise oss2.exceptions.NotFound(404, {}, b"", {"Code": "NoSuchKey"})
        v = vid if vid is not None else list(versions)[-1]
        return type("H", (), {"content_length": len(versions[v][0]), "versionid": v})()

    def delete_object(self, key, params=None, headers=None):
        self._maybe_fail()
        self.deleted_calls.append((key, params))
        vid = (params or {}).get("versionId")
        if vid:
            self.objects.get(key, {}).pop(vid, None)
            if not self.objects.get(key):
                self.objects.pop(key, None)
        elif self.versioned:
            pass  # would only add a delete marker: object versions remain
        else:
            self.objects.pop(key, None)

    def sign_url(self, method, key, expires, slash_safe=False, params=None, headers=None):
        return f"https://{self.bucket_name}.oss.example/{key}?Expires={expires}&Signature=sig&{urllib.parse.urlencode(params or {})}"


@pytest.fixture
def oss_env(monkeypatch, settings):
    oss2 = _oss2()
    bucket = FakeOSSBucket(versioned=True)

    def fake_resumable(b, key, filename, store=None, headers=None, **kw):
        vid = b.put(key, Path(filename).read_bytes(), headers)
        return type("R", (), {"versionid": vid})()

    monkeypatch.setattr(oss2, "resumable_upload", fake_resumable)
    monkeypatch.setattr(oss2, "MultipartUploadIterator", lambda b, prefix="": iter(()))
    from app.staging.oss import AliyunOSSProvider

    return AliyunOSSProvider(settings, bucket=bucket), bucket


def test_oss_private_upload_signed_url_and_version_delete(oss_env, tmp_path):
    p, bucket = oss_env
    path, size, sha = _file(tmp_path)
    ref = RemoteRef("stg_9", "导出 export.zip")
    obj = p.upload(path, ref, size, sha, "application/zip")
    assert obj.remote_id.startswith("convault-staging/default/stg_9/") and obj.version
    (data, headers), = bucket.objects[obj.remote_id].values()
    assert headers["x-oss-object-acl"] == "private" and headers["x-oss-meta-convault-sha256"] == sha
    url = p.signed_url(RemoteRef("stg_9", ref.object_name, obj.remote_id, obj.version), 300, "x.zip")
    assert "Expires=300" in url and "versionId" in url
    full = RemoteRef("stg_9", ref.object_name, obj.remote_id, obj.version)
    p.delete(full)
    assert bucket.deleted_calls[-1] == (obj.remote_id, {"versionId": obj.version})
    assert p.stat(full) is None and obj.remote_id not in bucket.objects  # physically gone, not just a delete marker
    p.delete(full)  # NoSuchKey/NoSuchVersion => success


def test_oss_error_mapping(oss_env):
    p, bucket = oss_env
    bucket.fail_status = 503
    with pytest.raises(TransientStagingError):
        p.stat(RemoteRef("s", "n"))
    bucket.fail_status = 403
    with pytest.raises(PermanentStagingError):
        p.delete(RemoteRef("s", "n"))


def test_oss_requires_configuration(settings):
    from app.staging.base import ProviderNotConfigured
    from app.staging.oss import AliyunOSSProvider

    with pytest.raises(ProviderNotConfigured):
        AliyunOSSProvider(settings)


# ------------------------------------------------------------------------ S3


class FakeS3:
    def __init__(self):
        self.objects: dict[str, tuple[bytes, dict]] = {}
        self.deleted: list[dict] = []

    @staticmethod
    def _err(code, status):
        from botocore.exceptions import ClientError

        return ClientError({"Error": {"Code": code, "Message": code}, "ResponseMetadata": {"HTTPStatusCode": status}}, "op")

    def upload_file(self, filename, bucket, key, ExtraArgs=None, Config=None):  # noqa: N803
        self.objects[key] = (Path(filename).read_bytes(), ExtraArgs or {})

    def head_object(self, Bucket, Key, **kw):  # noqa: N803
        if Key not in self.objects:
            raise self._err("404", 404)
        data, extra = self.objects[Key]
        return {"ContentLength": len(data), "Metadata": extra.get("Metadata", {}), "VersionId": None}

    def delete_object(self, Bucket, Key, **kw):  # noqa: N803
        self.deleted.append({"Key": Key, **kw})
        self.objects.pop(Key, None)
        return {}

    def list_multipart_uploads(self, Bucket, Prefix):  # noqa: N803
        return {"Uploads": []}

    def generate_presigned_url(self, op, Params, ExpiresIn):  # noqa: N803
        return f"https://s3.example/{Params['Key']}?X-Amz-Expires={ExpiresIn}&X-Amz-Signature=abc"


def test_s3_adapter_semantics(settings, tmp_path):
    from app.staging.s3 import S3CompatibleProvider

    settings.staging_s3_bucket = "b"
    fake = FakeS3()
    p = S3CompatibleProvider(settings, client=fake)
    path, size, sha = _file(tmp_path)
    obj = p.upload(path, RemoteRef("stg_s", "e.zip"), size, sha, "application/zip")
    assert fake.objects[obj.remote_id][1]["Metadata"]["convault-sha256"] == sha
    assert "X-Amz-Expires=120" in p.signed_url(RemoteRef("stg_s", "e.zip", obj.remote_id), 120, "e.zip")
    p.delete(RemoteRef("stg_s", "e.zip", obj.remote_id))
    assert p.stat(RemoteRef("stg_s", "e.zip", obj.remote_id)) is None
    p.delete(RemoteRef("stg_s", "e.zip", obj.remote_id))  # idempotent


def test_registry_reports_misconfigured_cloud_providers(settings):
    from app.staging.registry import build_registry

    settings.staging_oss_enabled = True
    settings.staging_gdrive_enabled = True
    reg = build_registry(settings)
    desc = {d["provider"]: d for d in reg.describe()}
    assert desc["oss"]["enabled"] and not desc["oss"]["configured"] and "STAGING_OSS" in desc["oss"]["error"]
    assert desc["gdrive"]["enabled"] and not desc["gdrive"]["configured"]
    assert desc["local"]["live_verification"].startswith("verified")
