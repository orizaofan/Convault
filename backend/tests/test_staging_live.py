"""LIVE provider integration tests. Skipped unless credentials are supplied.

  CONVAULT_LIVE_GDRIVE=1  + STAGING_GDRIVE_CREDENTIALS_FILE [+ STAGING_GDRIVE_FOLDER_ID]
  CONVAULT_LIVE_OSS=1     + STAGING_OSS_ENDPOINT, STAGING_OSS_REGION, STAGING_OSS_BUCKET,
                            STAGING_OSS_ACCESS_KEY_ID, STAGING_OSS_ACCESS_KEY_SECRET
  CONVAULT_LIVE_S3=1      + STAGING_S3_ENDPOINT_URL, STAGING_S3_BUCKET,
                            STAGING_S3_ACCESS_KEY_ID, STAGING_S3_SECRET_ACCESS_KEY

Each test uploads a small object under the app prefix/folder, verifies
download, deletes it and confirms it is gone. Nothing else is touched.
"""

from __future__ import annotations

import hashlib
import os
import urllib.request
import uuid

import pytest

from app.config import Settings
from app.staging.base import RemoteRef


def _provider(name: str):
    s = Settings()
    if name == "gdrive":
        from app.staging.gdrive import GoogleDriveProvider

        return GoogleDriveProvider(s)
    if name == "oss":
        from app.staging.oss import AliyunOSSProvider

        return AliyunOSSProvider(s)
    from app.staging.s3 import S3CompatibleProvider

    return S3CompatibleProvider(s)


@pytest.mark.parametrize("name,flag", [("gdrive", "CONVAULT_LIVE_GDRIVE"), ("oss", "CONVAULT_LIVE_OSS"), ("s3", "CONVAULT_LIVE_S3")])
def test_live_roundtrip(name, flag, tmp_path):
    if os.environ.get(flag) != "1":
        pytest.skip(f"{flag}=1 not set: live {name} integration NOT verified in this run")
    p = _provider(name)
    assert p.test_access()["ok"]
    data = os.urandom(300_000)
    f = tmp_path / "live.zip"
    f.write_bytes(data)
    ref = RemoteRef(staged_id=f"stg_live{uuid.uuid4().hex[:8]}", object_name="live-test.zip")
    obj = p.upload(f, ref, len(data), hashlib.sha256(data).hexdigest(), "application/zip")
    ref = RemoteRef(ref.staged_id, ref.object_name, obj.remote_id, obj.version)
    try:
        assert p.stat(ref) is not None
        url = p.signed_url(ref, 120, "live-test.zip")
        body = urllib.request.urlopen(url).read() if url else b"".join(p.open_stream(ref))
        assert body == data
    finally:
        p.delete(ref)
    assert p.stat(ref) is None
