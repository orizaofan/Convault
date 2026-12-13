"""Portable blob archives. Validate an immutable disk snapshot before any writes."""
from __future__ import annotations

import contextlib
import gzip
import io
import os
import re
import shutil
import tarfile
import tempfile
from pathlib import Path
from typing import BinaryIO

from .blobs import KEY_RE, BlobStore

WEBHOOK_KEY_MEMBER = ".webhook.key"
WEBHOOK_KEY_BYTES = 32


def export_blobs(store: BlobStore, output: BinaryIO, *, webhook_key_path: Path | None = None) -> None:
    key_bytes: bytes | None = None
    if webhook_key_path is not None and (webhook_key_path.exists() or webhook_key_path.is_symlink()):
        if webhook_key_path.is_symlink() or not webhook_key_path.is_file():
            raise ValueError("invalid .webhook.key")
        key_bytes = webhook_key_path.read_bytes()
        if len(key_bytes) != WEBHOOK_KEY_BYTES:
            raise ValueError("invalid .webhook.key length")
    with tarfile.open(fileobj=output, mode="w|gz") as archive:
        if key_bytes is not None:
            kinfo = tarfile.TarInfo(WEBHOOK_KEY_MEMBER)
            kinfo.size = WEBHOOK_KEY_BYTES
            kinfo.mode = 0o600
            archive.addfile(kinfo, io.BytesIO(key_bytes))
        root = tarfile.TarInfo("blobs")
        root.type = tarfile.DIRTYPE
        root.mode = 0o700
        archive.addfile(root)
        for key in store.iter_keys():
            info = tarfile.TarInfo(f"blobs/{key}")
            info.size = store.size(key)
            info.mode = 0o600
            with store.open(key) as source:
                archive.addfile(info, source)


def member_key(member: tarfile.TarInfo) -> str | None:
    name = member.name
    if name.startswith("./"):
        name = name[2:]
    if name == WEBHOOK_KEY_MEMBER:
        if not member.isfile() or member.size != WEBHOOK_KEY_BYTES:
            raise ValueError("invalid webhook key in archive")
        return WEBHOOK_KEY_MEMBER
    if member.isdir() and re.fullmatch(r"blobs(?:/[0-9a-f]{2}){0,2}/?", name):
        return None
    if not member.isfile() or not name.startswith("blobs/") or not KEY_RE.fullmatch(name[6:]):
        raise ValueError(f"invalid blob archive member: {member.name!r}")
    return name[6:]


@contextlib.contextmanager
def validated_archive(source: BinaryIO, tmp_dir: Path):
    # /data/tmp, not the container's small /tmp tmpfs. Snapshot even named inputs
    # so a file replacement cannot change the bytes between validation and import.
    tmp_dir.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryFile(dir=tmp_dir, prefix="restore-archive-") as snapshot:
        shutil.copyfileobj(source, snapshot, length=1024 * 1024)
        snapshot.seek(0)
        # tar stops at its end marker; explicitly consume gzip to verify CRC/trailer.
        with gzip.GzipFile(fileobj=snapshot, mode="rb") as compressed:
            while compressed.read(1024 * 1024):
                pass
        snapshot.seek(0)
        seen = set()
        has_blobs = False
        with tarfile.open(fileobj=snapshot, mode="r|gz") as archive:
            for member in archive:
                key = member_key(member)
                if key != WEBHOOK_KEY_MEMBER:
                    has_blobs = True
                if key is None:
                    continue
                if key in seen:
                    raise ValueError(f"duplicate blob archive key: {key}")
                seen.add(key)
                with archive.extractfile(member) as data:
                    remaining = member.size
                    while remaining:
                        chunk = data.read(min(1024 * 1024, remaining))
                        if not chunk:
                            raise ValueError("truncated blob archive")
                        remaining -= len(chunk)
        if not has_blobs:
            raise ValueError("archive contains no blobs directory or blob files")
        snapshot.seek(0)
        yield snapshot


def _write_webhook_key_atomic(dest: Path, key_bytes: bytes) -> None:
    if len(key_bytes) != WEBHOOK_KEY_BYTES:
        raise ValueError("invalid webhook key in archive")
    dest.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=dest.parent, prefix=".webhook-key-")
    tmp_path = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "wb") as f:
            f.write(key_bytes)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp_path, dest)
    except BaseException:
        tmp_path.unlink(missing_ok=True)
        raise


def check_import_target(store: BlobStore, *, wipe: bool = False) -> None:
    # External storage is not isolated by Compose project name. Never overwrite
    # or delete an existing scope; use a new bucket/prefix for every S3 restore.
    if store.kind == "minio":
        if wipe:
            raise ValueError("--wipe is not supported for S3; restore to a new empty bucket/prefix")
        if next(store.iter_keys(), None) is not None:
            raise ValueError("S3 restore target is not empty; configure a new bucket/prefix")


def import_blobs(
    store: BlobStore,
    archive_file: BinaryIO,
    *,
    wipe: bool = False,
    webhook_key_dest: Path | None = None,
) -> int:
    check_import_target(store, wipe=wipe)
    if wipe:
        for key in list(store.iter_keys()):
            store.delete(key)
    restored = 0
    restored_key: bytes | None = None
    with tarfile.open(fileobj=archive_file, mode="r|gz") as archive:
        for member in archive:
            key = member_key(member)
            if key is None:
                continue
            if key == WEBHOOK_KEY_MEMBER:
                with archive.extractfile(member) as source:
                    restored_key = source.read(WEBHOOK_KEY_BYTES + 1)
                continue
            with archive.extractfile(member) as source, tempfile.NamedTemporaryFile(dir=store.tmp_dir) as tmp:
                shutil.copyfileobj(source, tmp, length=1024 * 1024)
                tmp.flush()
                store.put_raw_key(key, Path(tmp.name))
            restored += 1
    if restored_key is not None and webhook_key_dest is not None:
        _write_webhook_key_atomic(webhook_key_dest, restored_key)
    return restored


def reconcile_restored_state(settings) -> dict[str, int]:
    """Post-restore reconciliation across all user & space schemas:
    verify encrypted Webhook/IM credentials against `.webhook.key` (when present)
    and expire rebuildable `Export` / `UploadSession` rows whose files were not included."""
    from cryptography.exceptions import InvalidTag
    from sqlalchemy import select, text

    from ..db import control_session, space_session, tenant_session
    from ..models import ApiToken, Export, ImConnection, Space, UploadSession, User
    from ..services import exports, uploads
    from ..messaging.feishu_notify import notify_context
    from ..services.webhooks import _decrypt_secret

    has_key = (settings.data_dir / WEBHOOK_KEY_MEMBER).is_file()
    counts = {"verified_secrets": 0, "expired_exports": 0, "expired_uploads": 0}

    with control_session() as db:
        tenants: list[tuple[int, str, str, bool]] = [
            (uid, sc, st, False)
            for uid, sc, st in db.execute(
                select(User.id, User.tenant_schema, User.status).where(User.status.in_(("active", "provisioning")))
            ).all()
        ]
        if db.scalar(text("SELECT to_regclass('core.spaces') IS NOT NULL")):
            tenants.extend(
                (sid, sc, st, True)
                for sid, sc, st in db.execute(
                    select(Space.id, Space.tenant_schema, Space.status).where(
                        Space.status.in_(("active", "provisioning", "deleting"))
                    )
                ).all()
            )
        if db.scalar(text("SELECT to_regclass('core.im_connections') IS NOT NULL")):
            for conn in db.scalars(select(ImConnection)):
                cfg = conn.config if isinstance(conn.config, dict) else {}
                for box_key, aad_prefix in (("private_box", f"feishu:{conn.id}"), ("notify_box", notify_context(conn.id))):
                    box = cfg.get(box_key)
                    if box and has_key:
                        try:
                            _decrypt_secret(settings, aad_prefix, box)
                            counts["verified_secrets"] += 1
                        except InvalidTag:
                            raise ValueError(f"wrong .webhook.key for IM connection {conn.id} ({box_key})") from None

    for tid, schema, _status, is_space in tenants:
        ctx_mgr = space_session(tid, schema, allow_inactive=True) if is_space else tenant_session(tid, schema)
        with ctx_mgr as db:
            if not db.scalar(text("SELECT to_regclass('api_tokens') IS NOT NULL")):
                continue
            for token_id, box in db.execute(
                select(ApiToken.id, ApiToken.webhook_secret_box).where(ApiToken.webhook_secret_box.is_not(None))
            ):
                if has_key:
                    try:
                        _decrypt_secret(settings, token_id, box)
                        counts["verified_secrets"] += 1
                    except InvalidTag:
                        raise ValueError(f"wrong .webhook.key for {schema} token {token_id}") from None
            for e in db.scalars(select(Export).where(Export.status == "ready")):
                archive = exports.archive_path(settings, e.id)
                if not archive.is_file():
                    e.status, e.archive_key, e.archive_bytes, e.archive_sha256 = "expired", None, None, None
                    counts["expired_exports"] += 1
            for u in db.scalars(select(UploadSession).where(UploadSession.status == "pending")):
                part = uploads.part_path(settings, u.id)
                u.writer_lease = u.writer_lease_at = None
                if not part.is_file() or part.stat().st_size < u.received_bytes:
                    u.status, u.error = "expired", "Partial file unavailable after restore; start a new upload."
                    u.received_bytes = 0
                    uploads.revoke_capabilities(db, u.id)
                    counts["expired_uploads"] += 1
                elif part.stat().st_size > u.received_bytes:
                    with part.open("r+b") as f:
                        f.truncate(u.received_bytes)
    return counts
