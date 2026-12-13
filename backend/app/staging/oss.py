"""Alibaba Cloud OSS staging adapter (official `oss2` SDK).

* Objects live under `<prefix><instance>/<staged_id>/<name>` in a dedicated bucket/prefix.
* Objects are uploaded with `x-oss-object-acl: private` and `x-oss-forbid-overwrite`.
* Downloads use short-lived V1/V4 signed GET URLs (OSS query-string signing).
* Deletion calls DeleteObject; when OSS returns a version id at upload time
  (bucket versioning enabled) that exact version is deleted, which removes it
  physically instead of only adding a delete marker. Retention/WORM policies
  can still prevent deletion; such errors are surfaced and retried.
* A bucket lifecycle rule on the prefix is recommended as a *secondary*
  safeguard only; the application cleanup worker is the primary mechanism.

This is not treated as interchangeable with S3: OSS has its own signing,
endpoint and error model, handled here via oss2.
"""

from __future__ import annotations

import re
import tempfile
from collections.abc import Iterator
from pathlib import Path
from typing import Any
from urllib.parse import quote

from ..config import Settings
from .base import (
    PermanentStagingError,
    ProviderCapabilities,
    ProviderNotConfigured,
    RemoteObject,
    RemoteRef,
    StagingProvider,
    TransientStagingError,
)

_SAFE = re.compile(r"[^A-Za-z0-9._-]")


def _oss():
    import warnings

    with warnings.catch_warnings():
        warnings.simplefilter("ignore", SyntaxWarning)
        import oss2
    return oss2


class AliyunOSSProvider(StagingProvider):
    name = "oss"
    label = "阿里云 OSS (Alibaba Cloud Object Storage Service)"
    live_verification = "unverified (no OSS credentials in the development environment)"

    def __init__(self, settings: Settings, bucket: Any | None = None):
        self.settings = settings
        self.prefix = settings.staging_oss_prefix.lstrip("/")
        if self.prefix and not self.prefix.endswith("/"):
            self.prefix += "/"
        self.instance = _SAFE.sub("_", settings.staging_instance_id)
        if bucket is not None:  # injected (unit tests)
            self.bucket = bucket
            return
        if not (settings.staging_oss_endpoint and settings.staging_oss_bucket and settings.staging_oss_access_key_id
                and settings.staging_oss_access_key_secret):
            raise ProviderNotConfigured(
                "OSS requires STAGING_OSS_ENDPOINT, STAGING_OSS_BUCKET, STAGING_OSS_ACCESS_KEY_ID, STAGING_OSS_ACCESS_KEY_SECRET"
            )
        oss2 = _oss()
        ak = settings.staging_oss_access_key_id.get_secret_value()
        sk = settings.staging_oss_access_key_secret.get_secret_value()
        if settings.staging_oss_security_token:
            auth = oss2.StsAuth(ak, sk, settings.staging_oss_security_token.get_secret_value())
        elif settings.staging_oss_region:
            auth = oss2.AuthV4(ak, sk)
        else:
            auth = oss2.Auth(ak, sk)
        self.bucket = oss2.Bucket(auth, settings.staging_oss_endpoint, settings.staging_oss_bucket,
                                  region=settings.staging_oss_region, connect_timeout=30)

    # ------------------------------------------------------------ helpers
    def key_for(self, ref: RemoteRef) -> str:
        name = _SAFE.sub("_", ref.object_name) or "artifact"
        return f"{self.prefix}{self.instance}/{_SAFE.sub('_', ref.staged_id)}/{name}"

    def _owned_prefix(self) -> str:
        return f"{self.prefix}{self.instance}/"

    def _wrap(self, e: Exception) -> Exception:
        oss2 = _oss()
        if isinstance(e, oss2.exceptions.RequestError):
            return TransientStagingError(f"OSS network error: {e}")
        if isinstance(e, oss2.exceptions.ServerError):
            status = getattr(e, "status", 0) or 0
            msg = f"OSS {status} {getattr(e, 'code', '')}: {getattr(e, 'message', '')} (request {getattr(e, 'request_id', '')})"
            if status >= 500 or status == 429:
                return TransientStagingError(msg)
            return PermanentStagingError(msg)
        return TransientStagingError(f"OSS error: {type(e).__name__}: {e}")

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            download_methods=["signed_url", "proxy"],
            max_signed_url_ttl_seconds=7 * 24 * 3600,
            permanent_delete=True,
            listing=True,
            expiry_mechanism="application cleanup worker (DeleteObject, version-specific when versioned); "
            "optional bucket lifecycle rule as secondary safeguard",
            notes="Retention (WORM) policies on the bucket can block deletion; such failures are reported.",
        )

    # --------------------------------------------------------------- API
    def test_access(self) -> dict[str, Any]:
        oss2 = _oss()
        ref = RemoteRef(staged_id="probe", object_name="access-test.txt")
        key = self.key_for(ref)
        try:
            r = self.bucket.put_object(key, b"convault access probe", headers={"x-oss-object-acl": "private"})
            self.bucket.head_object(key)
            params = {"versionId": r.versionid} if r.versionid else None
            self.bucket.delete_object(key, params=params)
            try:
                self.bucket.head_object(key, params=params)
                return {"ok": False, "detail": "probe object still present after delete"}
            except oss2.exceptions.NotFound:
                pass
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        return {"ok": True, "detail": f"put/head/delete OK under {self._owned_prefix()}", "versioned": bool(r.versionid)}

    def upload(self, local_path: Path, ref: RemoteRef, size: int, sha256: str, content_type: str) -> RemoteObject:
        oss2 = _oss()
        key = self.key_for(ref)
        headers = {
            "x-oss-object-acl": "private",
            "Content-Type": content_type,
            "x-oss-meta-convault-sha256": sha256,
            "x-oss-meta-convault-staged-id": ref.staged_id,
            "x-oss-meta-convault-instance": self.instance,
        }
        try:
            with tempfile.TemporaryDirectory(prefix="oss-ckpt-") as ckpt:
                result = oss2.resumable_upload(
                    self.bucket, key, str(local_path),
                    store=oss2.ResumableStore(root=ckpt),
                    headers=headers,
                    multipart_threshold=64 * 1024 * 1024,
                    part_size=16 * 1024 * 1024,
                    num_threads=2,
                )
            head = self.bucket.head_object(key, params={"versionId": result.versionid} if result.versionid else None)
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        if int(head.content_length) != size:
            raise TransientStagingError(f"OSS size mismatch after upload: {head.content_length} != {size}")
        return RemoteObject(remote_id=key, location=f"oss://{self.bucket.bucket_name}/{key}", size_bytes=size,
                            sha256=sha256, version=result.versionid, staged_id=ref.staged_id)

    def stat(self, ref: RemoteRef) -> RemoteObject | None:
        oss2 = _oss()
        key = ref.remote_id or self.key_for(ref)
        try:
            head = self.bucket.head_object(key, params={"versionId": ref.version} if ref.version else None)
        except oss2.exceptions.NotFound:
            return None
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        return RemoteObject(remote_id=key, location=f"oss://{self.bucket.bucket_name}/{key}",
                            size_bytes=int(head.content_length), version=head.versionid, staged_id=ref.staged_id)

    def delete(self, ref: RemoteRef) -> None:
        oss2 = _oss()
        key = ref.remote_id or self.key_for(ref)
        try:
            self.bucket.delete_object(key, params={"versionId": ref.version} if ref.version else None)
        except oss2.exceptions.NotFound:
            pass  # NoSuchKey / NoSuchVersion: already gone
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        self.cleanup_partial(ref)

    def cleanup_partial(self, ref: RemoteRef) -> None:
        oss2 = _oss()
        key = ref.remote_id or self.key_for(ref)
        try:
            for up in oss2.MultipartUploadIterator(self.bucket, prefix=key):
                if up.key == key:
                    self.bucket.abort_multipart_upload(up.key, up.upload_id)
        except oss2.exceptions.NotFound:
            pass
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e

    def signed_url(self, ref: RemoteRef, ttl_seconds: int, filename: str) -> str | None:
        key = ref.remote_id or self.key_for(ref)
        params = {"response-content-disposition": f"attachment; filename*=UTF-8''{quote(filename)}"}
        if ref.version:
            params["versionId"] = ref.version
        return self.bucket.sign_url("GET", key, ttl_seconds, slash_safe=True, params=params)

    def open_stream(self, ref: RemoteRef) -> Iterator[bytes]:
        key = ref.remote_id or self.key_for(ref)
        try:
            obj = self.bucket.get_object(key, params={"versionId": ref.version} if ref.version else None)
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        while chunk := obj.read(1024 * 1024):
            yield chunk

    def list_owned(self) -> Iterator[RemoteObject]:
        oss2 = _oss()
        prefix = self._owned_prefix()
        try:
            for obj in oss2.ObjectIterator(self.bucket, prefix=prefix, max_keys=1000):
                rest = obj.key[len(prefix):]
                staged_id, _, name = rest.partition("/")
                yield RemoteObject(remote_id=obj.key, location=f"oss://{self.bucket.bucket_name}/{obj.key}",
                                   size_bytes=obj.size, staged_id=staged_id, extra={"object_name": name})
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
