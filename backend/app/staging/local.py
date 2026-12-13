"""Local-directory staging provider.

Useful for tests and as a reference implementation of the lifecycle. It lives in
a directory separate from durable attachment storage. Downloads are proxied by
the application (authenticated).
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import uuid
from collections.abc import Iterator
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from .base import (
    PermanentStagingError,
    ProviderCapabilities,
    RemoteObject,
    RemoteRef,
    StagingProvider,
    TransientStagingError,
)

_SAFE = re.compile(r"[^A-Za-z0-9._-]")


class LocalStagingProvider(StagingProvider):
    name = "local"
    label = "本地临时目录 (local staging directory)"
    live_verification = "verified (automated tests)"

    def __init__(self, root: Path, instance_id: str = "default"):
        self.root = (root / _SAFE.sub("_", instance_id)).resolve()
        self.root.mkdir(parents=True, exist_ok=True)

    def capabilities(self) -> ProviderCapabilities:
        return ProviderCapabilities(
            download_methods=["proxy"],
            max_signed_url_ttl_seconds=None,
            permanent_delete=True,
            listing=True,
            expiry_mechanism="application cleanup worker (unlink)",
        )

    def _path(self, ref: RemoteRef) -> Path:
        sid = _SAFE.sub("_", ref.staged_id)
        name = _SAFE.sub("_", ref.object_name) or "artifact"
        p = (self.root / sid / name).resolve()
        if self.root not in p.parents:
            raise PermanentStagingError("object path escapes staging root")
        return p

    def test_access(self) -> dict[str, Any]:
        probe = self.root / f".probe-{uuid.uuid4().hex}"
        probe.write_bytes(b"ok")
        probe.unlink()
        return {"ok": True, "detail": f"read/write/delete OK in {self.root.name}/"}

    def upload(self, local_path: Path, ref: RemoteRef, size: int, sha256: str, content_type: str) -> RemoteObject:
        dest = self._path(ref)
        dest.parent.mkdir(parents=True, exist_ok=True)
        tmp = dest.with_name(dest.name + ".part")
        h = hashlib.sha256()
        try:
            with open(local_path, "rb") as src, open(tmp, "wb") as dst:
                while chunk := src.read(1024 * 1024):
                    h.update(chunk)
                    dst.write(chunk)
                dst.flush()
                os.fsync(dst.fileno())
        except OSError as e:
            raise TransientStagingError(f"local copy failed: {e}") from e
        if h.hexdigest() != sha256 or tmp.stat().st_size != size:
            tmp.unlink(missing_ok=True)
            raise TransientStagingError("checksum mismatch after copy")
        os.replace(tmp, dest)
        rid = str(dest.relative_to(self.root))
        return RemoteObject(remote_id=rid, location=f"local:{rid}", size_bytes=size, sha256=sha256, staged_id=ref.staged_id)

    def stat(self, ref: RemoteRef) -> RemoteObject | None:
        p = self._path(ref)
        if not p.is_file():
            return None
        st = p.stat()
        return RemoteObject(
            remote_id=str(p.relative_to(self.root)),
            location=f"local:{p.relative_to(self.root)}",
            size_bytes=st.st_size,
            staged_id=ref.staged_id,
            created_at=datetime.fromtimestamp(st.st_mtime, UTC),
        )

    def delete(self, ref: RemoteRef) -> None:
        p = self._path(ref)
        try:
            p.unlink()
        except FileNotFoundError:
            pass
        except OSError as e:
            raise TransientStagingError(f"unlink failed: {e}") from e
        self.cleanup_partial(ref)
        try:
            p.parent.rmdir()
        except OSError:
            pass

    def cleanup_partial(self, ref: RemoteRef) -> None:
        p = self._path(ref)
        p.with_name(p.name + ".part").unlink(missing_ok=True)

    def open_stream(self, ref: RemoteRef) -> Iterator[bytes]:
        with open(self._path(ref), "rb") as f:
            while chunk := f.read(1024 * 1024):
                yield chunk

    def list_owned(self) -> Iterator[RemoteObject]:
        for d in self.root.iterdir():
            if not d.is_dir():
                continue
            for f in d.iterdir():
                if f.is_file():
                    yield RemoteObject(
                        remote_id=str(f.relative_to(self.root)),
                        location=f"local:{f.relative_to(self.root)}",
                        size_bytes=f.stat().st_size,
                        staged_id=d.name,
                        created_at=datetime.fromtimestamp(f.stat().st_mtime, UTC),
                        extra={"object_name": f.name.removesuffix(".part")},
                    )

    def purge_dir(self) -> None:  # test helper
        shutil.rmtree(self.root, ignore_errors=True)
