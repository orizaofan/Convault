"""Short-lived task reads. Compose keeps decoding in the read-only indexer.

Only the app and indexer share the private socket directory. No TCP listener, persisted
excerpts, database credentials or task leases in the protocol. Standalone installs use
the same limited subprocess locally when no socket was configured.
"""
from __future__ import annotations

import hashlib
import json
import socket
import socketserver
import threading
from contextlib import contextmanager

from ..config import Settings
from ..storage.blobs import BlobMissing, BlobStore
from . import content_index

_slots = threading.BoundedSemaphore(2)
_MAX_REPLY = 2_100_000  # 1.5 MB preview, base64 plus framing


def _decode(settings: Settings, store: BlobStore, key: str, sha256: str, kind: str, options: dict) -> dict:
    if not _slots.acquire(timeout=1):
        return {"issue": "busy_retry_same_read"}
    try:
        bounded = settings.model_copy(update={
            "index_file_timeout_seconds": min(settings.index_file_timeout_seconds, 20),
            "index_max_image_pixels": min(settings.index_max_image_pixels, 16_000_000),
            "index_ocr_threads": 1,
        })
        with store.materialize(key) as path:
            with path.open("rb") as f:
                if hashlib.file_digest(f, "sha256").hexdigest() != sha256:
                    return {"issue": "checksum_mismatch"}
            out = content_index.run_extraction(bounded, path, kind, lambda *_: True, reading=options)
        if out.error or not out.reading:
            return {"issue": out.error or "no_content"}
        return out.reading
    except BlobMissing:
        return {"issue": "missing"}
    finally:
        _slots.release()


def read(settings: Settings, store: BlobStore, *, key: str, sha256: str, kind: str, options: dict) -> dict:
    if not settings.task_reader_socket:
        return _decode(settings, store, key, sha256, kind, options)
    request = dict(key=key, sha256=sha256, kind=kind, options=options)
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as conn:
            conn.settimeout(28)
            conn.connect(str(settings.task_reader_socket))
            conn.sendall(json.dumps(request).encode() + b"\n")
            with conn.makefile("rb") as stream:
                result = json.loads(stream.readline(_MAX_REPLY))
                if isinstance(result, dict):
                    return result
    except (OSError, ValueError):
        pass
    # Never fall back to decoding in the app when the isolated reader is offline.
    return {"issue": "reader_unavailable"}


@contextmanager
def serve(settings: Settings, store: BlobStore):
    path = settings.task_reader_socket
    if not path:
        yield
        return

    class Handler(socketserver.StreamRequestHandler):
        timeout = 5

        def handle(self):
            try:
                request = json.loads(self.rfile.readline(8192))
                result = _decode(settings, store, **request)
                self.wfile.write(json.dumps(result, ensure_ascii=False).encode() + b"\n")
            except (OSError, TypeError, ValueError):
                return

    if path.is_socket():
        path.unlink()
    with socketserver.ThreadingUnixStreamServer(str(path), Handler) as server:
        path.chmod(0o600)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield
        finally:
            server.shutdown()
            thread.join()
