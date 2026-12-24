"""Optional handoff of a single iOS chunk. The existing upload is the source of truth."""

from __future__ import annotations

import hashlib
import logging
import re
from contextlib import contextmanager
from urllib.parse import parse_qs, quote, urlsplit

import google.auth
import requests
from google.auth.exceptions import GoogleAuthError
from google.auth.transport.requests import AuthorizedSession

from ..config import Settings
from ..security.auth import Principal
from . import uploads

log = logging.getLogger(__name__)
ORIGIN = "https://storage.googleapis.com"
PREFIX = "convault-temporary/v1/"
MAX_PART = 4 * 1024 * 1024


class CloudUnavailable(Exception):
    """Never expose provider exceptions or upload URLs to a caller or logs."""


@contextmanager
def _client():
    try:
        credentials, _ = google.auth.default(scopes=["https://www.googleapis.com/auth/devstorage.read_write"])
        with AuthorizedSession(credentials) as client:
            yield client
    except (GoogleAuthError, requests.RequestException, ValueError):
        raise CloudUnavailable() from None


def _location(value: str, path: str) -> str:
    parts = urlsplit(value)
    if (parts.scheme != "https" or parts.netloc != "storage.googleapis.com" or parts.path != path
            or parts.fragment or not parse_qs(parts.query).get("upload_id")):
        raise CloudUnavailable()
    return value


def _object(settings: Settings, p: Principal, upload_id: str, offset: int) -> str:
    tenant = uploads.get_current_tenant()
    scope = [settings.public_base_url, tenant.schema if tenant else "", str(p.user_id), upload_id, str(offset)]
    return PREFIX + hashlib.sha256("\0".join(scope).encode()).hexdigest()


class _Part:
    def __init__(self, client, bucket: str, name: str, size: int, digest: str):
        self.client, self.bucket, self.name = client, bucket, name
        self.size, self.digest = size, digest
        self.path = f"/upload/storage/v1/b/{bucket}/o"
        self.url = f"{ORIGIN}/storage/v1/b/{bucket}/o/{quote(name, safe='')}"

    def request(self, method: str, url: str, **kwargs):
        return self.client.request(method, url, timeout=(5, 30), allow_redirects=False, **kwargs)

    def generation(self) -> str | None:
        with self.request("GET", self.url) as response:
            if response.status_code == 404:
                return None
            if response.status_code != 200:
                raise CloudUnavailable()
            info = response.json()
            if not isinstance(info, dict) or info.get("bucket") != self.bucket or info.get("name") != self.name:
                raise CloudUnavailable()
            generation = str(info.get("generation"))
            if not re.fullmatch(r"[1-9][0-9]*", generation):
                raise CloudUnavailable()
            if str(info.get("size")) != str(self.size) or info.get("metadata") != {"sha256": self.digest}:
                raise uploads.Invalid("云端暂存分块与本机文件不一致，请重新选择原文件。")
            return generation

    def begin(self) -> dict:
        if self.generation() is not None:
            return {"already_uploaded": True}
        params = {"name": self.name, "uploadType": "resumable", "ifGenerationMatch": "0"}
        headers = {"X-Upload-Content-Type": "application/octet-stream", "X-Upload-Content-Length": str(self.size)}
        body = {"contentType": "application/octet-stream", "metadata": {"sha256": self.digest}}
        with self.request("POST", ORIGIN + self.path, params=params, headers=headers, json=body) as response:
            if response.status_code not in (200, 201):
                raise CloudUnavailable()
            url = _location(response.headers.get("Location", ""), self.path)
            return {"already_uploaded": False, "session_url": url}

    def download(self, generation: str, chunk: uploads.ChunkFile) -> None:
        params = {"alt": "media", "ifGenerationMatch": generation}
        with self.request("GET", self.url, params=params, headers={"Accept-Encoding": "identity"},
                          stream=True) as response:
            if response.status_code != 200 or response.headers.get("Content-Encoding", "identity") != "identity":
                raise CloudUnavailable()
            for data in response.iter_content(256 * 1024):
                chunk.write(data)
        if chunk.size != self.size or chunk.sha256 != self.digest:
            self.discard(generation)
            raise CloudUnavailable()

    def discard(self, generation: str) -> None:
        try:
            with self.request("DELETE", self.url, params={"ifGenerationMatch": generation}) as response:
                if response.status_code in (204, 404):
                    return
        except (GoogleAuthError, requests.RequestException, ValueError):
            pass
        log.warning("GCS temporary part cleanup deferred to bucket lifecycle")


def transfer(settings: Settings, p: Principal, upload_id: str, offset: int, size: int, digest: str,
             *, commit: bool) -> dict:
    if p.kind != "user" or p.space_id is not None or not settings.gcs_upload_allowed(p.user_id):
        raise uploads.NotFound("Google Cloud 上传未启用")
    # Serialize competing attempts and validate owner, conversation, expiration,
    # and current offset before requesting any cloud credential or object.
    lease, total = uploads.claim_chunk(settings, p, upload_id, offset, size)
    chunk = None
    handed_to_commit = False
    try:
        if size != min(MAX_PART, settings.upload_chunk_bytes, settings.upload_max_chunk_bytes, total - offset):
            raise uploads.Invalid("分块长度与服务器配置不符，请重新核对进度。")
        with _client() as client:
            part = _Part(client, settings.gcs_upload_bucket, _object(settings, p, upload_id, offset), size, digest)
            if not commit:
                return part.begin()
            generation = part.generation()
            if generation is None:
                raise uploads.OffsetConflict(offset, "云端分块未就绪，请重试。")
            chunk = uploads.ChunkFile(settings, upload_id, lease, offset, size)
            part.download(generation, chunk)
            # commit_chunk rechecks ownership and the lease and owns failure cleanup.
            handed_to_commit = True
            result = uploads.commit_chunk(settings, p, upload_id, lease, chunk, size, digest)
            part.discard(generation)
            return result
    finally:
        if not handed_to_commit:
            if chunk is not None:
                chunk.close(keep=False)
            uploads.release_lease(upload_id, lease)
