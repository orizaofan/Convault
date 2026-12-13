"""Unit tests for MinioBlobStore, cross-backend Local/MinIO parity, and RFC 9110 Range parsing.

Runnable under both `pytest` and standalone `python3 -m unittest backend/tests/test_minio_blobs.py`.
"""

from __future__ import annotations

import datetime as dt
import hashlib
import io
import os
import sys
import tempfile
import unittest
import subprocess
from pathlib import Path
from typing import Any

BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.storage.blobs import (  # noqa: E402
    AssembledFile,
    BlobMissing,
    BlobTooLarge,
    LocalBlobStore,
    MinioBlobStore,
    KEY_RE,
)


class FakeS3Error(Exception):
    def __init__(self, status: int, code: str, message: str = ""):
        super().__init__(message or code)
        self.response = {
            "Error": {"Code": code, "Message": message or code},
            "ResponseMetadata": {"HTTPStatusCode": status},
        }


class FakeS3Client:
    """In-memory S3/MinIO client implementing bucket, object, range, and multipart operations."""

    def __init__(self, *, bucket_exists: bool = False):
        self.buckets: set[str] = set()
        if bucket_exists:
            self.buckets.add("convault-blobs")
        self.objects: dict[tuple[str, str], tuple[bytes, dict[str, str]]] = {}
        self.multipart: list[dict[str, Any]] = []
        self.get_calls = 0

    def head_bucket(self, *, Bucket: str) -> dict[str, Any]:
        if Bucket not in self.buckets:
            raise FakeS3Error(404, "NoSuchBucket", f"bucket {Bucket} does not exist")
        return {}

    def create_bucket(self, *, Bucket: str, **_: Any) -> dict[str, Any]:
        if Bucket in self.buckets:
            raise FakeS3Error(409, "BucketAlreadyOwnedByYou")
        self.buckets.add(Bucket)
        return {}

    def put_object(
        self,
        *,
        Bucket: str,
        Key: str,
        Body: Any,
        ContentLength: int | None = None,
        Metadata: dict[str, str] | None = None,
    ) -> dict[str, Any]:
        if Bucket not in self.buckets:
            raise FakeS3Error(404, "NoSuchBucket")
        data = Body.read() if hasattr(Body, "read") else bytes(Body)
        if ContentLength is not None and len(data) != ContentLength:
            raise FakeS3Error(400, "IncompleteBody")
        self.objects[(Bucket, Key)] = (data, dict(Metadata or {}))
        return {"ETag": f'"{hashlib.md5(data).hexdigest()}"'}

    def upload_file(self, Filename: str, Bucket: str, Key: str, ExtraArgs: dict[str, Any] | None = None, **_: Any) -> None:
        if Bucket not in self.buckets:
            raise FakeS3Error(404, "NoSuchBucket")
        data = Path(Filename).read_bytes()
        meta = dict((ExtraArgs or {}).get("Metadata") or {})
        self.objects[(Bucket, Key)] = (data, meta)

    def head_object(self, *, Bucket: str, Key: str, **_: Any) -> dict[str, Any]:
        item = self.objects.get((Bucket, Key))
        if item is None:
            raise FakeS3Error(404, "NoSuchKey")
        data, meta = item
        return {"ContentLength": len(data), "Metadata": meta}

    def get_object(self, *, Bucket: str, Key: str, Range: str | None = None, **_: Any) -> dict[str, Any]:
        self.get_calls += 1
        item = self.objects.get((Bucket, Key))
        if item is None:
            raise FakeS3Error(404, "NoSuchKey")
        data, meta = item
        if Range is not None:
            assert Range.startswith("bytes=")
            start_s, end_s = Range[6:].split("-", 1)
            start, end = int(start_s), int(end_s)
            if len(data) == 0 or start >= len(data) or end < start:
                raise FakeS3Error(416, "InvalidRange")
            sliced = data[start : min(end + 1, len(data))]
            return {"Body": io.BytesIO(sliced), "ContentLength": len(sliced), "Metadata": meta}
        return {"Body": io.BytesIO(data), "ContentLength": len(data), "Metadata": meta}

    def delete_object(self, *, Bucket: str, Key: str, **_: Any) -> dict[str, Any]:
        self.objects.pop((Bucket, Key), None)
        return {}

    def list_objects_v2(
        self,
        *,
        Bucket: str,
        Prefix: str = "",
        ContinuationToken: str | None = None,
        MaxKeys: int = 2,
    ) -> dict[str, Any]:
        if Bucket not in self.buckets:
            raise FakeS3Error(404, "NoSuchBucket")
        keys = sorted(k for (b, k) in self.objects if b == Bucket and k.startswith(Prefix))
        start = int(ContinuationToken) if ContinuationToken else 0
        page = keys[start : start + 2]  # small page size to exercise pagination
        nxt = start + 2
        res: dict[str, Any] = {
            "Contents": [{"Key": k, "Size": len(self.objects[(Bucket, k)][0])} for k in page],
            "IsTruncated": nxt < len(keys),
        }
        if nxt < len(keys):
            res["NextContinuationToken"] = str(nxt)
        return res

    def list_multipart_uploads(self, *, Bucket: str, Prefix: str = "") -> dict[str, Any]:
        ups = [u for u in self.multipart if u["Bucket"] == Bucket and u["Key"].startswith(Prefix)]
        return {"Uploads": ups}

    def abort_multipart_upload(self, *, Bucket: str, Key: str, UploadId: str) -> dict[str, Any]:
        self.multipart = [
            u for u in self.multipart if not (u["Bucket"] == Bucket and u["Key"] == Key and u["UploadId"] == UploadId)
        ]
        return {}


class MinioBlobStoreTests(unittest.TestCase):
    def test_indexer_factory_requires_and_uses_dedicated_credentials(self):
        from app.config import Settings
        from app.storage.blobs import build_blob_store
        from pydantic import SecretStr
        from unittest.mock import patch

        with tempfile.TemporaryDirectory() as d:
            settings = Settings(_env_file=None, data_dir=Path(d), blob_backend="minio",
                                minio_access_key="writer", minio_secret_key="writer-secret")
            with self.assertRaisesRegex(ValueError, "MINIO_INDEXER_ACCESS_KEY"):
                build_blob_store(settings, read_only=True)
            settings.minio_indexer_access_key = SecretStr("reader")
            settings.minio_indexer_secret_key = SecretStr("reader-secret")
            with patch("boto3.client") as factory:
                store = build_blob_store(settings, read_only=True)
                self.assertTrue(store.read_only)
                self.assertEqual(factory.call_args.kwargs["aws_access_key_id"], "reader")
                self.assertEqual(factory.call_args.kwargs["aws_secret_access_key"], "reader-secret")

    def test_rejects_placeholder_or_missing_credentials(self):
        with tempfile.TemporaryDirectory() as d:
            tmp = Path(d) / "tmp"
            with self.assertRaises(ValueError):
                MinioBlobStore(
                    endpoint_url="http://minio:9000",
                    bucket="convault-blobs",
                    access_key="convault",
                    secret_key="change-me-minio-at-least-16-chars",
                    tmp_dir=tmp,
                )
            with self.assertRaises(ValueError):
                MinioBlobStore(
                    endpoint_url="http://minio:9000",
                    bucket="",
                    access_key="convault",
                    secret_key="strong-secret-key-123456",
                    tmp_dir=tmp,
                )

    def test_auto_bucket_writer_range_head_zero_byte_and_delete(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = FakeS3Client(bucket_exists=False)
            store = MinioBlobStore(
                endpoint_url="http://minio:9000",
                bucket="convault-blobs",
                prefix="tenant-blobs",
                access_key="convault",
                secret_key="strong-secret-key-123456",
                tmp_dir=root / "tmp",
                cache_dir=root / "cache",
                client=fake,
            )
            store.check_ready()
            self.assertIn("convault-blobs", fake.buckets)
            self.assertIsNone(store.local_path("aa/bb/" + "0" * 32))

            payload = b"0123456789abcdefghijklmnopqrstuvwxyz" * 300
            w = store.writer(max_bytes=len(payload) + 10)
            w.write(payload[:5000])
            w.write(payload[5000:])
            self.assertEqual(w.size, len(payload))
            self.assertEqual(w.head, payload[:8192])
            key = w.commit()
            self.assertFalse(w.tmp_path.exists())
            self.assertTrue(store.exists(key))
            self.assertEqual(store.size(key), len(payload))

            with store.open(key) as f:
                self.assertEqual(f.read(), payload)
            self.assertEqual(store.read_head(key, 16), payload[:16])
            ranged = b"".join(store.open_range(key, 10, 25))
            self.assertEqual(ranged, payload[10:26])

            # Zero-byte file edge case (S3 returns 416 on Range: bytes=0-N for empty objects)
            w_empty = store.writer()
            empty_key = w_empty.commit()
            self.assertEqual(store.size(empty_key), 0)
            self.assertEqual(store.read_head(empty_key, 1024), b"")

            # Exceeding max_bytes aborts and removes temp file
            w_big = store.writer(max_bytes=8)
            with self.assertRaises(BlobTooLarge):
                w_big.write(b"0123456789")
            w_big.abort()
            self.assertFalse(w_big.tmp_path.exists())

            # AssembledFile commit retains resumable source until caller unlinks it
            part = root / "resumable.part"
            part.write_bytes(b"assembled-content")
            af = AssembledFile(store, part)
            af_key = af.commit()
            self.assertTrue(part.is_file())
            with store.open(af_key) as f:
                self.assertEqual(f.read(), b"assembled-content")

            # Invalid keys are rejected before any S3 call
            with self.assertRaises(ValueError):
                store.exists("../etc/passwd")

            # Delete removes object and raises BlobMissing afterwards
            store.delete(key)
            self.assertFalse(store.exists(key))
            with self.assertRaises(BlobMissing):
                store.open(key)
            with self.assertRaises(BlobMissing):
                store.size(key)

    def test_materialize_cache_hit_lru_eviction_and_readonly_fallback(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = FakeS3Client(bucket_exists=True)
            store = MinioBlobStore(
                endpoint_url="http://minio:9000",
                bucket="convault-blobs",
                access_key="convault",
                secret_key="strong-secret-key-123456",
                tmp_dir=root / "tmp",
                cache_dir=root / "cache",
                cache_max_bytes=150,
                client=fake,
            )
            keys = []
            for ch in (b"A", b"B", b"C"):
                w = store.writer()
                w.write(ch * 100)
                keys.append(w.commit())

            fake.get_calls = 0
            with store.materialize(keys[0]) as p1:
                self.assertEqual(p1.read_bytes(), b"A" * 100)
            self.assertEqual(fake.get_calls, 1)
            # Second materialize hits local read-through cache with zero S3 GET calls
            with store.materialize(keys[0]) as p1_again:
                self.assertEqual(p1_again.read_bytes(), b"A" * 100)
            self.assertEqual(fake.get_calls, 1)

            # Materializing a second 100-byte blob exceeds cache_max_bytes=150 and evicts keys[0]
            with store.materialize(keys[1]) as p2:
                self.assertEqual(p2.read_bytes(), b"B" * 100)
            cached_files = [p for p in (root / "cache").rglob("*") if KEY_RE.fullmatch(p.relative_to(root / "cache").as_posix())]
            self.assertEqual(len(cached_files), 1)

            # Deleting keys[1] immediately purges its local cache entry too
            store.delete(keys[1])
            cached_after_del = [p for p in (root / "cache").rglob("*") if KEY_RE.fullmatch(p.relative_to(root / "cache").as_posix())]
            self.assertEqual(len(cached_after_del), 0)

            # Read-only mode (simulating isolated `indexer` container where /data is mounted :ro)
            ro_store = MinioBlobStore(
                endpoint_url="http://minio:9000",
                bucket="convault-blobs",
                access_key="convault",
                secret_key="strong-secret-key-123456",
                tmp_dir=Path("/nonexistent-ro-mount/tmp"),
                cache_dir=Path("/nonexistent-ro-mount/cache"),
                read_only=True,
                client=fake,
            )
            with ro_store.materialize(keys[2]) as ro_path:
                self.assertEqual(ro_path.read_bytes(), b"C" * 100)

    def test_cross_backend_migration_and_multipart_sweep(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            local = LocalBlobStore(root / "local-blobs", root / "local-tmp")
            fake = FakeS3Client(bucket_exists=True)
            minio = MinioBlobStore(
                endpoint_url="http://minio:9000",
                bucket="convault-blobs",
                prefix="blobs/",
                access_key="convault",
                secret_key="strong-secret-key-123456",
                tmp_dir=root / "minio-tmp",
                cache_dir=root / "minio-cache",
                client=fake,
            )

            expected: dict[str, bytes] = {}
            for i in range(5):
                w = local.writer()
                body = f"document-{i}-payload".encode("utf-8")
                w.write(body)
                expected[w.commit()] = body

            # Migrate every key from LocalBlobStore -> MinioBlobStore (as `blobs-export | blobs-import` does)
            for key in local.iter_keys():
                src = local.local_path(key)
                assert src is not None
                minio.put_raw_key(key, src)

            self.assertEqual(sorted(minio.iter_keys()), sorted(expected.keys()))
            for key, body in expected.items():
                with minio.open(key) as f:
                    self.assertEqual(f.read(), body)

            # Stale multipart upload cleanup
            old_ts = dt.datetime.now(dt.timezone.utc) - dt.timedelta(hours=3)
            fresh_ts = dt.datetime.now(dt.timezone.utc)
            fake.multipart.append({"Bucket": "convault-blobs", "Key": "blobs/stale", "UploadId": "u-old", "Initiated": old_ts})
            fake.multipart.append({"Bucket": "convault-blobs", "Key": "blobs/fresh", "UploadId": "u-new", "Initiated": fresh_ts})
            removed = minio.sweep_partials(max_age_seconds=3600)
            self.assertEqual(removed, 1)
            self.assertEqual([u["UploadId"] for u in fake.multipart], ["u-new"])

    def test_read_only_rejects_every_mutation_before_touching_storage(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = FakeS3Client(bucket_exists=True)
            store = MinioBlobStore(endpoint_url=None, bucket="convault-blobs", access_key="", secret_key="",
                                   tmp_dir=root / "tmp", cache_dir=root / "cache", read_only=True, client=fake)
            key = store.new_key()
            fake.objects[(store.bucket, key)] = (b"original", {})
            src = root / "src"
            src.write_bytes(b"replacement")
            for operation in (lambda: store.writer(), lambda: store.delete(key),
                              lambda: store.put_raw_key(key, src), lambda: AssembledFile(store, src).commit()):
                with self.assertRaises(PermissionError):
                    operation()
            self.assertEqual(fake.objects[(store.bucket, key)][0], b"original")

    def test_active_materialization_survives_other_process_eviction_and_sweep(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            fake = FakeS3Client(bucket_exists=True)
            store = MinioBlobStore(endpoint_url=None, bucket="convault-blobs", access_key="", secret_key="",
                                   tmp_dir=root / "tmp", cache_dir=root / "cache", cache_max_bytes=150, client=fake)
            w = store.writer()
            w.write(b"A" * 100)
            key = w.commit()
            child = '''
import sys
from pathlib import Path
from test_minio_blobs import FakeS3Client, MinioBlobStore
root=Path(sys.argv[1])
store=MinioBlobStore(endpoint_url=None,bucket="convault-blobs",access_key="",secret_key="",
    tmp_dir=root/"tmp",cache_dir=root/"cache",cache_max_bytes=150,client=FakeS3Client(bucket_exists=True))
w=store.writer(); w.write(b"B"*100); key=w.commit()
with store.materialize(key):
    store.sweep_partials(0)
'''
            env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(BACKEND_DIR), str(Path(__file__).parent)])}
            with store.materialize(key):
                pass  # Exercise a cache hit for the long-lived reader below.
            with store.materialize(key) as active:
                subprocess.run([sys.executable, "-c", child, str(root)], env=env, check=True)
                self.assertFalse((store.cache_dir / key).exists())
                self.assertEqual(active.read_bytes(), b"A" * 100)
            self.assertFalse(active.exists())
            self.assertFalse(list(store.cache_dir.glob(".lease-*")))

    def test_abandoned_reader_lease_is_reclaimed(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            env = {**os.environ, "PYTHONPATH": os.pathsep.join([str(BACKEND_DIR), str(Path(__file__).parent)])}
            child = '''
import os, sys
from pathlib import Path
from test_minio_blobs import FakeS3Client, MinioBlobStore
root=Path(sys.argv[1])
s=MinioBlobStore(endpoint_url=None,bucket="convault-blobs",access_key="",secret_key="",
    tmp_dir=root/"tmp",cache_dir=root/"cache",cache_max_bytes=0,client=FakeS3Client(bucket_exists=True))
w=s.writer(); w.write(b"unfinished-reader"); key=w.commit()
with s.materialize(key): os._exit(0)
'''
            subprocess.run([sys.executable, "-c", child, str(root)], env=env, check=True)
            store = MinioBlobStore(endpoint_url=None, bucket="convault-blobs", access_key="", secret_key="",
                                   tmp_dir=root / "tmp", cache_dir=root / "cache", client=FakeS3Client(bucket_exists=True))
            self.assertTrue(list(store.cache_dir.glob(".lease-*")))
            self.assertEqual(store.sweep_partials(0), 1)
            self.assertFalse(list(store.cache_dir.glob(".lease-*")))


if __name__ == "__main__":
    unittest.main()
