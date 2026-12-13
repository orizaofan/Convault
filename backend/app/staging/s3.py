"""S3-compatible staging adapter (boto3).

Works with AWS S3 and S3-compatible servers (e.g. MinIO). Behavior of
"S3-compatible" services differs (versioning, presign styles, lifecycle); this
adapter only relies on PutObject/HeadObject/DeleteObject/ListObjectsV2,
multipart uploads and SigV4 presigned GET URLs.
"""

from __future__ import annotations

import re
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


class S3CompatibleProvider(StagingProvider):
    name = "s3"
    label = "S3 兼容对象存储 (S3-compatible object storage)"
    live_verification = "unverified (no S3-compatible service was reachable in the development environment)"

    def __init__(self, settings: Settings, client: Any | None = None):
        import boto3
        from botocore.config import Config

        self.settings = settings
        self.bucket = settings.staging_s3_bucket
        self.prefix = settings.staging_s3_prefix.lstrip("/")
        if self.prefix and not self.prefix.endswith("/"):
            self.prefix += "/"
        self.instance = _SAFE.sub("_", settings.staging_instance_id)
        if client is not None:
            self.client = client
            return
        if not (self.bucket and settings.staging_s3_access_key_id and settings.staging_s3_secret_access_key):
            raise ProviderNotConfigured("S3 requires STAGING_S3_BUCKET, STAGING_S3_ACCESS_KEY_ID, STAGING_S3_SECRET_ACCESS_KEY")
        self.client = boto3.client(
            "s3",
            endpoint_url=settings.staging_s3_endpoint_url or None,
            region_name=settings.staging_s3_region,
            aws_access_key_id=settings.staging_s3_access_key_id.get_secret_value(),
            aws_secret_access_key=settings.staging_s3_secret_access_key.get_secret_value(),
            config=Config(
                signature_version="s3v4",
                s3={"addressing_style": "path" if settings.staging_s3_force_path_style else "auto"},
                retries={"max_attempts": 3, "mode": "standard"},
            ),
        )

    def key_for(self, ref: RemoteRef) -> str:
        name = _SAFE.sub("_", ref.object_name) or "artifact"
        return f"{self.prefix}{self.instance}/{_SAFE.sub('_', ref.staged_id)}/{name}"

    def _owned_prefix(self) -> str:
        return f"{self.prefix}{self.instance}/"

    @staticmethod
    def _is_404(e: Exception) -> bool:
        from botocore.exceptions import ClientError

        if isinstance(e, ClientError):
            code = str(e.response.get("Error", {}).get("Code", ""))
            status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode")
            return status == 404 or code in ("404", "NoSuchKey", "NotFound", "NoSuchVersion")
        return False

    def _wrap(self, e: Exception) -> Exception:
        from botocore.exceptions import BotoCoreError, ClientError

        if isinstance(e, ClientError):
            status = e.response.get("ResponseMetadata", {}).get("HTTPStatusCode", 0) or 0
            code = e.response.get("Error", {}).get("Code", "")
            msg = f"S3 {status} {code}: {e.response.get('Error', {}).get('Message', '')}"
            return TransientStagingError(msg) if status >= 500 or status == 429 else PermanentStagingError(msg)
        if isinstance(e, BotoCoreError):
            return TransientStagingError(f"S3 transport error: {e}")
        return TransientStagingError(f"S3 error: {type(e).__name__}: {e}")

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            download_methods=["signed_url", "proxy"],
            max_signed_url_ttl_seconds=7 * 24 * 3600,
            permanent_delete=True,
            listing=True,
            expiry_mechanism="application cleanup worker (DeleteObject with VersionId when versioned); "
            "optional bucket lifecycle rule as secondary safeguard",
            notes="Object Lock / retention can block deletion; failures are surfaced and retried.",
        )

    def test_access(self) -> dict[str, Any]:
        ref = RemoteRef(staged_id="probe", object_name="access-test.txt")
        key = self.key_for(ref)
        try:
            r = self.client.put_object(Bucket=self.bucket, Key=key, Body=b"convault access probe")
            vid = r.get("VersionId")
            self.client.head_object(Bucket=self.bucket, Key=key)
            kw = {"VersionId": vid} if vid else {}
            self.client.delete_object(Bucket=self.bucket, Key=key, **kw)
            try:
                self.client.head_object(Bucket=self.bucket, Key=key, **kw)
                return {"ok": False, "detail": "probe object still present after delete"}
            except Exception as e:  # noqa: BLE001
                if not self._is_404(e):
                    raise
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        return {"ok": True, "detail": f"put/head/delete OK under s3://{self.bucket}/{self._owned_prefix()}", "versioned": bool(vid)}

    def upload(self, local_path: Path, ref: RemoteRef, size: int, sha256: str, content_type: str) -> RemoteObject:
        from boto3.s3.transfer import TransferConfig

        key = self.key_for(ref)
        try:
            self.client.upload_file(
                str(local_path), self.bucket, key,
                ExtraArgs={
                    "ContentType": content_type,
                    "Metadata": {"convault-sha256": sha256, "convault-staged-id": ref.staged_id,
                                 "convault-instance": self.instance},
                },
                Config=TransferConfig(multipart_threshold=64 * 1024 * 1024, multipart_chunksize=16 * 1024 * 1024),
            )
            head = self.client.head_object(Bucket=self.bucket, Key=key)
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        if int(head["ContentLength"]) != size:
            raise TransientStagingError(f"S3 size mismatch after upload: {head['ContentLength']} != {size}")
        if head.get("Metadata", {}).get("convault-sha256") not in (None, sha256):
            raise TransientStagingError("S3 metadata checksum mismatch after upload")
        return RemoteObject(remote_id=key, location=f"s3://{self.bucket}/{key}", size_bytes=size, sha256=sha256,
                            version=head.get("VersionId"), staged_id=ref.staged_id)

    def stat(self, ref: RemoteRef) -> RemoteObject | None:
        key = ref.remote_id or self.key_for(ref)
        kw = {"VersionId": ref.version} if ref.version else {}
        try:
            head = self.client.head_object(Bucket=self.bucket, Key=key, **kw)
        except Exception as e:  # noqa: BLE001
            if self._is_404(e):
                return None
            raise self._wrap(e) from e
        return RemoteObject(remote_id=key, location=f"s3://{self.bucket}/{key}", size_bytes=int(head["ContentLength"]),
                            version=head.get("VersionId"), staged_id=ref.staged_id)

    def delete(self, ref: RemoteRef) -> None:
        key = ref.remote_id or self.key_for(ref)
        kw = {"VersionId": ref.version} if ref.version else {}
        try:
            self.client.delete_object(Bucket=self.bucket, Key=key, **kw)
        except Exception as e:  # noqa: BLE001
            if not self._is_404(e):
                raise self._wrap(e) from e
        self.cleanup_partial(ref)

    def cleanup_partial(self, ref: RemoteRef) -> None:
        key = ref.remote_id or self.key_for(ref)
        try:
            resp = self.client.list_multipart_uploads(Bucket=self.bucket, Prefix=key)
            for up in resp.get("Uploads", []) or []:
                if up["Key"] == key:
                    self.client.abort_multipart_upload(Bucket=self.bucket, Key=key, UploadId=up["UploadId"])
        except Exception as e:  # noqa: BLE001
            if not self._is_404(e):
                raise self._wrap(e) from e

    def signed_url(self, ref: RemoteRef, ttl_seconds: int, filename: str) -> str | None:
        params: dict[str, Any] = {
            "Bucket": self.bucket,
            "Key": ref.remote_id or self.key_for(ref),
            "ResponseContentDisposition": f"attachment; filename*=UTF-8''{quote(filename)}",
        }
        if ref.version:
            params["VersionId"] = ref.version
        return self.client.generate_presigned_url("get_object", Params=params, ExpiresIn=ttl_seconds)

    def open_stream(self, ref: RemoteRef) -> Iterator[bytes]:
        kw = {"VersionId": ref.version} if ref.version else {}
        try:
            obj = self.client.get_object(Bucket=self.bucket, Key=ref.remote_id or self.key_for(ref), **kw)
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
        yield from obj["Body"].iter_chunks(1024 * 1024)

    def list_owned(self) -> Iterator[RemoteObject]:
        prefix = self._owned_prefix()
        try:
            for page in self.client.get_paginator("list_objects_v2").paginate(Bucket=self.bucket, Prefix=prefix):
                for obj in page.get("Contents", []) or []:
                    staged_id, _, name = obj["Key"][len(prefix):].partition("/")
                    yield RemoteObject(remote_id=obj["Key"], location=f"s3://{self.bucket}/{obj['Key']}",
                                       size_bytes=obj["Size"], staged_id=staged_id, created_at=obj.get("LastModified"),
                                       extra={"object_name": name})
        except Exception as e:  # noqa: BLE001
            raise self._wrap(e) from e
