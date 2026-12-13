"""Backup/restore failure cases must leave the destination intact."""
import io
import tarfile
from pathlib import Path
from unittest.mock import patch

import pytest

from app import cli
from app.config import Settings
from app.storage.archives import export_blobs, validated_archive, import_blobs
from app.storage.blobs import LocalBlobStore, MinioBlobStore
from .test_minio_blobs import FakeS3Client, FakeS3Error

KEY = "aa/bb/" + "a" * 32


def archive_bytes(entries=(("blobs/" + KEY, b"backup"),)):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w:gz") as tf:
        for name, data in entries:
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            tf.addfile(ti, io.BytesIO(data))
    return out.getvalue()


def store_at(tmp_path, client=None, prefix=""):
    return MinioBlobStore(endpoint_url="http://test", bucket="convault-blobs", access_key="x",
                          secret_key="y", tmp_dir=tmp_path / "tmp", cache_dir=tmp_path / "cache",
                          client=client or FakeS3Client(), prefix=prefix)


@pytest.mark.parametrize("damage", ["missing", "invalid", "truncated", "bad-trailer", "unknown", "duplicate", "empty", "symlink"])
def test_invalid_import_never_wipes_existing_blobs(tmp_path, damage):
    settings = Settings(_env_file=None, data_dir=tmp_path)
    settings.ensure_dirs()
    store = LocalBlobStore(settings.blobs_dir, settings.tmp_dir)
    writer = store.writer(); writer.write(b"keep me"); key = writer.commit()
    path = tmp_path / "backup.tgz"
    payload = archive_bytes()
    if damage == "invalid": payload = b"invalid gzip"
    if damage == "truncated": payload = payload[:len(payload)//2]
    if damage == "bad-trailer": payload = payload[:-4] + b"BAD!"
    if damage == "unknown": payload = archive_bytes((("other/file", b"bad"),))
    if damage == "duplicate": payload = archive_bytes((("blobs/"+KEY, b"a"), ("blobs/"+KEY, b"b")))
    if damage == "empty": payload = archive_bytes(())
    if damage == "symlink":
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz") as tf:
            ti = tarfile.TarInfo("blobs/"+KEY); ti.type=tarfile.SYMTYPE; ti.linkname="/etc/passwd"; tf.addfile(ti)
        payload = out.getvalue()
    if damage != "missing": path.write_bytes(payload)
    with patch.object(cli, "get_settings", return_value=settings), pytest.raises((OSError, ValueError, EOFError, tarfile.TarError)):
        cli.main(["blobs-import", "--wipe", "--input", str(path)])
    with store.open(key) as f: assert f.read() == b"keep me"


def test_external_restore_refuses_existing_scope_and_wipe(tmp_path):
    store = store_at(tmp_path)
    w=store.writer(); w.write(b"live"); key=w.commit()
    for wipe in (False, True):
        with validated_archive(io.BytesIO(archive_bytes()), tmp_path) as archive, pytest.raises(ValueError):
            import_blobs(store, archive, wipe=wipe)
        with store.open(key) as f: assert f.read() == b"live"
        assert not store.exists(KEY)
    destination = store_at(tmp_path, store.client, "isolated-restore")
    with validated_archive(io.BytesIO(archive_bytes()), tmp_path) as archive:
        assert import_blobs(destination, archive) == 1
    with destination.open(KEY) as f: assert f.read() == b"backup"
    with store.open(key) as f: assert f.read() == b"live"


def test_export_streams_large_object_without_spooling(tmp_path):
    class LargeReader:
        remaining = 270 * 1024**2
        def read(self, size):
            assert 0 < size <= 1024**2
            amount = min(size, self.remaining); self.remaining -= amount
            return b"a" * amount
        def __enter__(self): return self
        def __exit__(self, *args): pass
    class LargeStore:
        def iter_keys(self): return iter([KEY])
        def size(self, key): return 270 * 1024**2
        def open(self, key): return LargeReader()
    # A temp spool would fail even outside Docker; the generated archive stays tiny.
    out = io.BytesIO()
    with patch("tempfile.NamedTemporaryFile", side_effect=AssertionError("no spool")):
        export_blobs(LargeStore(), out)
    out.seek(0)
    with tarfile.open(fileobj=out, mode="r|gz") as archive:
        entries = iter(archive)
        assert next(entries).name == "blobs"
        entry = next(entries)
        assert entry.size == 270 * 1024**2
        with archive.extractfile(entry) as data:
            total=0
            while chunk := data.read(1024**2): total += len(chunk)
        assert total == entry.size


def test_empty_export_is_valid_restore(tmp_path):
    local=LocalBlobStore(tmp_path / "blobs", tmp_path / "tmp")
    out=io.BytesIO(); export_blobs(local,out); out.seek(0)
    with validated_archive(out, tmp_path) as archive:
        assert import_blobs(local, archive, wipe=True) == 0


def test_webhook_key_round_trips_for_local_and_minio_and_rejects_bad_size(tmp_path):
    src_store = store_at(tmp_path / "src")
    w = src_store.writer(); w.write(b"payload"); blob_key = w.commit()
    src_key = tmp_path / "src_data" / ".webhook.key"
    src_key.parent.mkdir(parents=True, exist_ok=True)
    secret_bytes = b"k" * 32
    src_key.write_bytes(secret_bytes)

    out = io.BytesIO()
    export_blobs(src_store, out, webhook_key_path=src_key)
    out.seek(0)

    dst_store = store_at(tmp_path / "dst", src_store.client, "restored-prefix")
    dst_key = tmp_path / "dst_data" / ".webhook.key"
    with validated_archive(out, tmp_path) as archive:
        assert import_blobs(dst_store, archive, webhook_key_dest=dst_key) == 1
    assert dst_key.read_bytes() == secret_bytes
    assert (dst_key.stat().st_mode & 0o777) == 0o600
    with dst_store.open(blob_key) as f:
        assert f.read() == b"payload"

    bad = archive_bytes(((".webhook.key", b"short"), ("blobs/" + KEY, b"backup")))
    with pytest.raises(ValueError):
        with validated_archive(io.BytesIO(bad), tmp_path):
            pass


@pytest.mark.parametrize("failure", ["head", "size", "put"])
@pytest.mark.parametrize("delete_fails", [False, True])
def test_failed_publish_is_cleaned_or_retried_after_restart(tmp_path, failure, delete_fails):
    class FailingClient(FakeS3Client):
        broken = True
        def put_object(self, **kw):
            result=super().put_object(**kw)
            if self.broken and failure == "put": raise FakeS3Error(503, "Unavailable")
            return result
        def head_object(self, **kw):
            head=super().head_object(**kw)
            if self.broken and failure == "head": raise FakeS3Error(503, "Unavailable")
            if self.broken and failure == "size": head["ContentLength"] += 1
            return head
        def delete_object(self, **kw):
            if self.broken and delete_fails: raise FakeS3Error(503, "Unavailable")
            return super().delete_object(**kw)
    client=FailingClient(); store=store_at(tmp_path,client)
    writer=store.writer(); writer.write(b"orphan")
    with pytest.raises(OSError): writer.commit()
    writer.abort()
    assert bool(client.objects) == (delete_fails or failure == "head")
    client.broken=False
    restarted=store_at(tmp_path,client)
    restarted.sweep_partials(0)
    assert not client.objects
    assert not list(restarted._upload_journal_dir().glob("*-*"))


def test_sweeper_does_not_delete_active_or_successful_upload(tmp_path):
    store=store_at(tmp_path)
    original=store.client.head_object
    def head(**kw):
        if store.client.objects:
            store_at(tmp_path,store.client).sweep_partials(99999)
            assert store.client.objects
        return original(**kw)
    store.client.head_object=head
    writer=store.writer(); writer.write(b"success"); key=writer.commit()
    store.sweep_partials(0)
    with store.open(key) as data: assert data.read() == b"success"
