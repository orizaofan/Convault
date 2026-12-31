"""Resumable, chunked upload sessions: one implementation for the web UI and Recorder tokens.

    begin  ->  PUT chunk at offset received_bytes (repeat; each a separate, bounded request)  ->
    finalize (server re-reads the whole file: size + SHA-256, optional comparison with the
    client's SHA-256, quota)  ->  staged Attachment  ->  attached to a message.

Authorization (every stage, inside the transaction that changes the session):
  * web sessions belong to the user who started them (cookie session + CSRF on writes);
  * Recorder sessions belong to their token, which must still be valid, hold upload_attachments
    and have the conversation in its current scope (services/recorder.writer_token);
  * the conversation must still exist.
A chunk is authorized before its body is read and again after its last byte; if the session was
cancelled, expired, or its owner lost access in between, the bytes are discarded.

Upload capabilities: for an agent whose file-reading program cannot hold the MCP token (the token stays
in the MCP connector), issue_capability mints a short-lived secret (cvu_…, a download_grants row of
kind "upload") for ONE pending session. It is sent as `Authorization: Bearer cvu_…` and allows only
that session's progress (GET) and chunk (PUT) requests. Each use re-checks the capability (live, this
session, session still pending) and the issuing token (valid, upload_attachments, conversation in
scope). Finalizing, cancelling and attaching still need the token (MCP). Issuing a new capability
replaces the previous one; finalize and cancel revoke it. Lifetime: upload_capability_ttl_seconds
(30 min), never beyond the session's or the token's expiry. Confirmed bytes outlive the capability.

Resuming: the client asks for received_bytes (GET, or MCP get_attachment_upload) and continues
from there. A chunk for any other offset is answered 409 with the current received_bytes. An
interrupted chunk leaves received_bytes unchanged; its partial bytes are truncated away.
Integrity: optional X-Chunk-SHA256 per chunk; SHA-256 of the whole file at finalize.
Cleanup: cancelled, expired and failed sessions lose their partial file and staged bytes in the
worker sweep (and partial files are truncated/removed immediately where possible).
"""

from __future__ import annotations

import hashlib
import logging
import os
import re
import secrets
import shutil
from datetime import timedelta
from pathlib import Path
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .project_links import conversation_url
from .. import clock
from ..config import Settings
from ..db import get_current_tenant, session_scope
from ..models import Attachment, DownloadGrant, UploadSession
from ..security.auth import Principal
from ..security.permissions import UPLOAD_ATTACHMENTS
from ..storage.blobs import AssembledFile, BlobStore
from . import conversations as conv_svc
from .attachments import QuotaExceeded, check_quota, clean_original_name
from .conversations import Invalid, NotFound, iso
from .downloads import AGENT_HEADERS, EDGE_403

SHA_RE = re.compile(r"^[0-9a-f]{64}$")
OPEN = ("pending", "ready")  # still holding bytes that are not part of a message
LEASE_SECONDS = 300  # a chunk writer that has been silent this long is considered gone


class CapabilityInvalid(Exception):
    """An upload capability that no longer authorizes this request (HTTP 401)."""


class OffsetConflict(Invalid):
    """The chunk's offset is not where the session continues (HTTP 409, carries received_bytes)."""

    def __init__(self, received: int, message: str):
        super().__init__(message)
        self.received_bytes = received


def _tenant_resumable_dir(settings: Settings) -> Path:
    ctx = get_current_tenant()
    return (settings.resumable_dir / ctx.schema) if ctx is not None else settings.resumable_dir


def part_path(settings: Settings, upload_id: str) -> Path:
    if not re.fullmatch(r"ups_[0-9a-f]{32}", upload_id):
        raise NotFound(f"upload {upload_id} not found")
    return _tenant_resumable_dir(settings) / f"{upload_id}.part"


def chunk_path(settings: Settings, upload_id: str, lease: str) -> Path:
    base = part_path(settings, upload_id)
    if not re.fullmatch(r"[0-9a-f]{32}", lease):
        raise Invalid("invalid upload lease")
    return base.parent / f"{upload_id}.{lease}.chunk"


# ------------------------------------------------------------------ ownership


def _authorize(db: Session, p: Principal, s: UploadSession) -> None:
    """The caller owns the session and may still write to its conversation."""
    if p.upload_grant_id is not None:
        from ..security.auth import CAPABILITY_INVALID

        g = db.get(DownloadGrant, p.upload_grant_id)
        if (g is None or g.scope_kind != "upload" or g.scope_id != s.id or g.revoked_at is not None
                or g.expires_at <= clock.now() or s.status != "pending" or s.expires_at <= clock.now()):
            raise CapabilityInvalid(CAPABILITY_INVALID)
    if p.kind == "token":
        from .recorder import writer_token

        tok = writer_token(db, p.token_id, UPLOAD_ATTACHMENTS)
        if s.token_id != tok.id or not _token_scope(db, tok.id, s.conversation_id):
            raise NotFound(f"upload {s.id} not found")
    elif p.kind == "ingest":
        from ..models import ConversationIngestStream

        st = db.get(ConversationIngestStream, p.ingest_stream_id) if p.ingest_stream_id else None
        now = clock.now()
        if (st is None or st.revoked_at is not None or (st.expires_at and st.expires_at <= now)
                or s.ingest_stream_id != st.id or s.conversation_id != st.conversation_id):
            raise NotFound(f"upload {s.id} not found")
    elif s.user_id is None or s.user_id != p.user_id:
        raise NotFound(f"upload {s.id} not found")
    conv_svc.get_conversation(db, s.conversation_id)


def _token_scope(db: Session, token_id: str, conversation_id: str) -> bool:
    from ..models import ApiToken
    from ..security import token_reaches

    tok = db.get(ApiToken, token_id)
    return tok is not None and token_reaches(db, tok, conversation_id)


def _locked(db: Session, p: Principal, upload_id: str) -> UploadSession:
    s = db.scalar(select(UploadSession).where(UploadSession.id == upload_id).with_for_update())
    if s is None:
        raise NotFound(f"upload {upload_id} not found")
    _authorize(db, p, s)
    return s


def _expire_if_due(s: UploadSession) -> None:
    if s.status in OPEN and s.expires_at <= clock.now():
        s.status = "expired"
        s.error = "the upload session expired"


# ---------------------------------------------------------------------- views


def session_dict(settings: Settings, s: UploadSession, a: Attachment | None = None) -> dict[str, Any]:
    base = settings.public_base_url
    d: dict[str, Any] = {
        "upload_id": s.id,
        **({"run_id": s.work_run_id} if s.work_run_id else {}),
        "status": s.status,
        "conversation_id": s.conversation_id,
        "original_name": s.original_name,
        "declared_size_bytes": s.declared_size,
        "declared_sha256": s.declared_sha256,
        "received_bytes": s.received_bytes,
        "remaining_bytes": max(0, s.declared_size - s.received_bytes),
        "expires_at": iso(s.expires_at),
        "problem": s.error,
        "file_stored": s.status in ("ready", "attached"),
        # session_created -> bytes_received -> verified (stored, not yet in the conversation) -> attached
        "stage": ("attached" if s.status == "attached" else "verified" if s.status == "ready"
                  else "bytes_received" if s.status == "pending" and s.received_bytes == s.declared_size
                  else "session_created" if s.status == "pending" else s.status),
        "attached": s.status == "attached",
    }
    if a is not None:
        d.update(attachment_id=a.id, size_bytes=a.size_bytes, sha256=a.sha256, detected_mime=a.detected_mime,
                 sha256_matches_declared=(a.sha256 == s.declared_sha256) if s.declared_sha256 else None)
    if s.status == "pending":
        auth = (
            "Authorization: Bearer <conversation ingest key cvk_…>"
            if s.ingest_stream_id
            else CAPABILITY_AUTH if s.token_id else "the web session cookie and X-CSRF-Token header"
        )
        chunk_base = (
            f"{base}/api/conversations/{s.conversation_id}/ingest/upload-sessions/{s.id}"
            if s.ingest_stream_id
            else f"{base}/api/upload-sessions/{s.id}"
        )
        d["upload"] = {
            "method": "PUT",
            "chunk_url": f"{chunk_base}/chunks/{{offset}}",
            "next_offset": s.received_bytes,
            "recommended_chunk_bytes": settings.upload_chunk_bytes,
            "max_chunk_bytes": settings.upload_max_chunk_bytes,
            "auth": auth,
            # Values to send verbatim with every chunk; the optional header is described separately.
            # Responses that issue a capability add its Authorization header here.
            "headers": {"Content-Type": "application/octet-stream", **AGENT_HEADERS},
            "optional_headers": {"X-Chunk-SHA256": "hex SHA-256 of this chunk: the server then rejects a corrupted chunk"},
            "if_403": EDGE_403,
            "body": "the next bytes of the original file, starting at {offset} (raw, not base64)",
            "progress_url": chunk_base,
            "content_length": "required on every chunk (send a byte body, not a stream without a length)",
            "resume": "on any failure, read received_bytes (GET progress_url with the same Authorization, or "
                      "get_attachment_upload) and continue from it; a 409 answer also carries received_bytes",
            "finish": "when received_bytes == declared_size_bytes, finalize (complete_attachment_upload or "
                      f"POST {chunk_base}/complete)",
            "requires": "an HTTP client that can read the original file and send it; MCP tool calls cannot carry bytes",
        }
        if s.token_id:
            # Same link as recorder.web_url: the web app (login required), carrying no credential.
            d["upload"]["web_url"] = conversation_url(base, s.conversation_id)
            d["upload"]["if_you_cannot_send_bytes"] = (
                "the file is NOT stored: say so, call cancel_attachment_upload, and give the user web_url to "
                "upload it into this conversation in the browser")
        if s.token_id and s.declared_size <= settings.single_request_upload_max_bytes:
            d["upload"]["single_request_alternative"] = (
                f"PUT {base}/api/agent-uploads/{s.id} with the whole file as the body (files up to "
                f"{settings.single_request_upload_max_bytes} bytes; subject to proxy per-request limits)")
    return d


def get_session(settings: Settings, p: Principal, upload_id: str) -> dict[str, Any]:
    with session_scope() as db:
        s = _locked(db, p, upload_id)
        _expire_if_due(s)
        a = db.get(Attachment, s.attachment_id) if s.attachment_id else None
        return session_dict(settings, s, a)


CAPABILITY_AUTH = (
    "Authorization: Bearer <upload capability>. The capability is a short-lived secret for this one upload, "
    "returned as capability.value by begin_attachment_upload, renew_upload_capability or continue_file_transfer; "
    "pass it to the program that reads and sends the file. It is not your MCP token, which stays in the MCP "
    "connector (a client that holds that token may send it instead). If it expired: renew_upload_capability.")


def issue_capability(db: Session, settings: Settings, s: UploadSession) -> dict[str, Any]:
    """A fresh upload capability for a pending token session; earlier ones for it stop working."""
    from ..security import UPLOAD_GRANT_PREFIX, create_download_grant
    from ..models import ApiToken

    if s.status != "pending" or s.token_id is None:
        raise Invalid(f"this upload is {s.status}; it no longer accepts bytes, so no capability is issued")
    now = clock.now()
    revoke_capabilities(db, s.id)
    tok = db.get(ApiToken, s.token_id)
    ttl = int(min(settings.upload_capability_ttl_seconds, (s.expires_at - now).total_seconds()))
    if ttl < 1:
        raise Invalid("this upload session has expired; start the file again")
    g, raw = create_download_grant(db, "upload", s.id, ttl, token_id=s.token_id,
                                   not_after=tok.expires_at if tok else None, prefix=UPLOAD_GRANT_PREFIX)
    return {
        "value": raw,
        "expires_at": iso(g.expires_at),
        "use": "send as the header 'Authorization: Bearer <value>' (already included in upload.headers)",
        "allows": f"only GET {settings.public_base_url}/api/upload-sessions/{s.id} and PUT …/{s.id}/chunks/<offset>",
        "secret": "treat it as a password: do not print it, log it, put it in a message, or show it to the user",
        "if_expired": "a 401 means expired or replaced; call renew_upload_capability(upload_id) over MCP and "
                      "continue from received_bytes; confirmed bytes are kept",
    }


def revoke_capabilities(db: Session, upload_id: str) -> None:
    from sqlalchemy import update

    db.execute(update(DownloadGrant).where(DownloadGrant.scope_kind == "upload", DownloadGrant.scope_id == upload_id,
                                           DownloadGrant.revoked_at.is_(None)).values(revoked_at=clock.now()))


def with_capability(settings: Settings, db: Session, s: UploadSession, out: dict[str, Any]) -> dict[str, Any]:
    """`out` (a session_dict) plus a fresh capability, wired into upload.headers."""
    if s.status != "pending" or s.token_id is None or "upload" not in out:
        return out
    cap = issue_capability(db, settings, s)
    out["upload"]["headers"] = {**out["upload"]["headers"], "Authorization": f"Bearer {cap['value']}"}
    out["upload"]["capability"] = cap
    return out


# ----------------------------------------------------------------------- begin


def session_expiry(settings: Settings, p: Principal):  # noqa: ANN201
    expires = clock.now() + timedelta(seconds=settings.upload_session_ttl_seconds)
    return min(expires, p.token_expires_at) if p.token_expires_at is not None else expires


def create_session(db: Session, settings: Settings, p: Principal, *, conversation_id: str, filename: str,
                   size_bytes: int, sha256: str | None, mime_type: str | None,
                   run_id: str | None = None) -> UploadSession:
    """Caller has already authorized the conversation for this principal."""
    if not isinstance(size_bytes, int) or isinstance(size_bytes, bool) or size_bytes < 0 \
            or size_bytes > settings.max_upload_bytes:
        raise Invalid(f"size_bytes must be between 0 and {settings.max_upload_bytes} (the per-file limit)")
    sha = (sha256 or "").strip().lower() or None
    if sha is not None and not SHA_RE.match(sha):
        raise Invalid("sha256 must be 64 hexadecimal characters")
    if p.kind == "token" and run_id is None:
        from .agent_access import recorder_run
        run_id = recorder_run(db, p, conversation_id, upload=True)
    owner = (
        UploadSession.token_id == p.token_id
        if p.kind == "token"
        else UploadSession.ingest_stream_id == p.ingest_stream_id
        if p.kind == "ingest"
        else UploadSession.user_id == p.user_id
    )
    open_n = int(db.scalar(select(func.count()).where(owner, UploadSession.status.in_(OPEN))) or 0)
    limit = settings.recorder_max_open_uploads if p.kind in ("token", "ingest") else settings.upload_max_open_sessions
    if open_n >= limit:
        from .exports import TooBusy

        raise TooBusy(f"{open_n} uploads are still open (limit {limit}); finish, cancel or let them expire first")
    # Quota: committed attachments plus what open sessions may still add.
    reserved = int(db.scalar(select(func.coalesce(func.sum(UploadSession.declared_size), 0))
                             .where(UploadSession.status == "pending")) or 0)
    check_quota(db, settings, size_bytes + reserved)
    tdir = _tenant_resumable_dir(settings)
    tdir.mkdir(parents=True, exist_ok=True)
    free = shutil.disk_usage(tdir).free
    if free < size_bytes + settings.upload_min_free_bytes:
        raise QuotaExceeded("not enough free disk space on the server for this file")
    expires = session_expiry(settings, p)
    s = UploadSession(
        work_run_id=run_id,
        token_id=p.token_id if p.kind == "token" else None,
        user_id=p.user_id if p.kind == "user" else None,
        ingest_stream_id=p.ingest_stream_id if p.kind == "ingest" else None,
        conversation_id=conversation_id, original_name=clean_original_name(filename),
        declared_size=size_bytes, declared_sha256=sha, reported_mime=(mime_type or None) and mime_type[:255],
        status="pending", received_bytes=0, expires_at=expires, updated_at=clock.now(),
    )
    db.add(s)
    db.flush()
    with open(part_path(settings, s.id), "xb"):
        pass
    return s


def begin_web(settings: Settings, p: Principal, conversation_id: str, *, filename: str, size_bytes: int,
              sha256: str | None, mime_type: str | None) -> dict[str, Any]:
    with session_scope() as db:
        conv_svc.get_conversation(db, conversation_id)
        s = create_session(db, settings, p, conversation_id=conversation_id, filename=filename,
                           size_bytes=size_bytes, sha256=sha256, mime_type=mime_type)
        return session_dict(settings, s)


# ---------------------------------------------------------------------- chunks


def claim_chunk(settings: Settings, p: Principal, upload_id: str, offset: int, length: int | None,
                max_length: int | None = None) -> tuple[str, int]:
    """Before reading a chunk's body: authorize, check offset/length, take the writer lease."""
    limit = max_length or settings.upload_max_chunk_bytes
    if length is None:
        raise Invalid("Content-Length is required for chunk uploads")
    if length < 0 or length > limit or (length == 0 and offset != 0):
        raise Invalid(f"a chunk must be 1 to {limit} bytes")
    with session_scope() as db:
        s = _locked(db, p, upload_id)
        _expire_if_due(s)
        if s.status != "pending":
            raise Invalid(f"this upload is {s.status}; it no longer accepts bytes")
        if offset != s.received_bytes:
            raise OffsetConflict(s.received_bytes, f"offset {offset} does not continue the upload; "
                                                   f"resume at received_bytes={s.received_bytes}")
        if offset + length > s.declared_size:
            raise Invalid(f"this chunk would exceed the declared size ({s.declared_size} bytes)")
        now = clock.now()
        if s.writer_lease and s.writer_lease_at and now - s.writer_lease_at < timedelta(seconds=LEASE_SECONDS):
            raise OffsetConflict(s.received_bytes, "another chunk for this upload is being written; retry shortly")
        lease = secrets.token_hex(16)
        s.writer_lease, s.writer_lease_at = lease, now
        return lease, s.declared_size


class ChunkFile:
    """Writes one chunk into a lease-isolated temp file, hashing as it goes.

    The bytes are only appended into the session's `.part` file by `close(keep=True)` inside
    `commit_chunk`, while holding `UploadSession FOR UPDATE` and after verifying the lease still
    owns the write. Discarding (`keep=False`) never touches `.part`, so a slow request whose lease
    was taken over cannot corrupt or truncate a later writer's committed bytes.
    """

    def __init__(self, settings: Settings, upload_id: str, lease: str, offset: int, limit: int):
        self.part_path = part_path(settings, upload_id)
        self.path = chunk_path(settings, upload_id, lease)
        self.offset, self.limit, self.size = offset, limit, 0
        self._hash = hashlib.sha256()
        fd = os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_RDWR, 0o600)
        try:
            self._f = os.fdopen(fd, "w+b")
        except BaseException:
            os.close(fd)
            self.path.unlink(missing_ok=True)
            raise

    def write(self, data: bytes) -> None:
        self.size += len(data)
        if self.size > self.limit:
            raise Invalid(f"the chunk is longer than its Content-Length ({self.limit} bytes)")
        self._hash.update(data)
        self._f.write(data)

    @property
    def sha256(self) -> str:
        return self._hash.hexdigest()

    def close(self, *, keep: bool) -> None:
        if self._f is None:
            return
        f = self._f
        self._f = None
        try:
            if keep:
                f.flush()
                f.seek(0)
                with open(self.part_path, "r+b") as pf:
                    pf.truncate(self.offset)
                    pf.seek(self.offset)
                    shutil.copyfileobj(f, pf, 1024 * 1024)
                    pf.flush()
                    os.fsync(pf.fileno())
        finally:
            try:
                f.close()
            finally:
                self.path.unlink(missing_ok=True)


def commit_chunk(settings: Settings, p: Principal, upload_id: str, lease: str, chunk: ChunkFile,
                 expected_length: int, chunk_sha256: str | None) -> dict[str, Any]:
    """After the last byte of a chunk: re-authorize and record it, or discard it."""
    try:
        if chunk.size != expected_length:
            raise Invalid(f"received {chunk.size} bytes, Content-Length was {expected_length}")
        if chunk_sha256 and chunk.sha256 != chunk_sha256.strip().lower():
            raise Invalid(f"chunk sha256 mismatch: received {chunk.sha256}; resend this chunk")
        with session_scope() as db:
            s = _locked(db, p, upload_id)  # revoked / out of scope / deleted conversation -> raises
            _expire_if_due(s)
            if s.status != "pending" or s.writer_lease != lease or s.received_bytes != chunk.offset:
                raise Invalid(f"this upload is {s.status} or was resumed elsewhere; the chunk was discarded")
            chunk.close(keep=True)
            s.received_bytes = chunk.offset + chunk.size
            s.writer_lease = s.writer_lease_at = None
            s.updated_at = clock.now()
            return session_dict(settings, s)
    except BaseException:
        chunk.close(keep=False)
        release_lease(upload_id, lease)
        raise


def release_lease(upload_id: str, lease: str) -> None:
    with session_scope() as db:
        s = db.scalar(select(UploadSession).where(UploadSession.id == upload_id).with_for_update())
        if s is not None and s.writer_lease == lease:
            s.writer_lease = s.writer_lease_at = None


# -------------------------------------------------------------------- finalize


def finalize(settings: Settings, store: BlobStore, p: Principal, upload_id: str,
             sha256: str | None = None) -> dict[str, Any]:
    """Verify the complete file and turn it into a staged attachment (idempotent once ready)."""
    from .attachments import finalize_upload

    claimed = (sha256 or "").strip().lower() or None
    if claimed is not None and not SHA_RE.match(claimed):
        raise Invalid("sha256 must be 64 hexadecimal characters")
    with session_scope() as db:
        s = _locked(db, p, upload_id)
        _expire_if_due(s)
        if s.status in ("ready", "attached"):
            a = db.get(Attachment, s.attachment_id) if s.attachment_id else None
            if claimed and a is not None and a.sha256 != claimed:
                raise Invalid(f"sha256 mismatch: the stored file has {a.sha256}")
            return session_dict(settings, s, a)
        if s.status != "pending":
            raise Invalid(f"this upload is {s.status}: the file is NOT stored ({s.error or 'no detail'})")
        if s.writer_lease:
            raise Invalid("a chunk is still being written; finalize after it completes")
        if s.received_bytes != s.declared_size:
            raise Invalid(f"only {s.received_bytes} of {s.declared_size} bytes were received: the file is NOT "
                          f"stored yet. Send the remaining bytes starting at offset {s.received_bytes}.")
        path = part_path(settings, s.id)
        assembled = AssembledFile(store, path)
        expected = [x for x in (s.declared_sha256, claimed) if x]
        if assembled.size != s.declared_size or any(x != assembled.sha256 for x in expected):
            s.status, s.error = "failed", (f"verification failed: {assembled.size} bytes, sha256 {assembled.sha256}, "
                                           f"expected {s.declared_size} bytes" + (f", sha256 {expected[0]}" if expected else ""))
            s.sha256 = assembled.sha256
            revoke_capabilities(db, s.id)
            db.commit()
            _discard_completed_part(path)
            raise Invalid(s.error + ". The bytes were discarded; start a new upload.")
        a = finalize_upload(
            db, settings, store, assembled, conversation_id=s.conversation_id,
            original_name=s.original_name, reported_mime=s.reported_mime,
            source_kind="im" if s.ingest_stream_id else ("agent" if s.token_id else "web"),
            provenance=(
                {"ingest_stream_id": s.ingest_stream_id, "upload_session_id": s.id}
                if s.ingest_stream_id
                else {"token_id": s.token_id, "upload_session_id": s.id}
                if s.token_id
                else {"upload_session_id": s.id}
            ),
        )
        s.attachment_id, s.sha256, s.status = a.id, a.sha256, "ready"
        s.completed_at = s.updated_at = clock.now()
        s.error = None
        revoke_capabilities(db, s.id)
        result = session_dict(settings, s, a)
    # A failed commit leaves the original part intact at its recorded offset for the next attempt.
    _discard_completed_part(path)
    return result


def _discard_completed_part(path: Path) -> None:
    try:
        path.unlink(missing_ok=True)
    except OSError:
        logging.getLogger(__name__).warning("could not remove completed upload part %s; sweep will retry", path)


def cancel(settings: Settings, p: Principal, upload_id: str) -> dict[str, Any]:
    with session_scope() as db:
        s = _locked(db, p, upload_id)
        if s.status == "attached":
            raise Invalid("this upload is already part of a message and cannot be cancelled")
        if s.status in OPEN:
            s.status, s.error = "cancelled", "cancelled by the client"
            s.writer_lease = s.writer_lease_at = None
        revoke_capabilities(db, s.id)
        part_path(settings, s.id).unlink(missing_ok=True)
        tdir = _tenant_resumable_dir(settings)
        if tdir.is_dir():
            for cf in tdir.glob(f"{s.id}.*.chunk"):
                cf.unlink(missing_ok=True)
        from ..jobs import enqueue

        enqueue(db, "sweep_uploads", {}, max_attempts=3)
        return session_dict(settings, s)


def mark_attached(db: Session, attachment_ids: list[str]) -> None:
    """Sessions whose staged attachment was just sent in a message."""
    if attachment_ids:
        for s in db.scalars(select(UploadSession).where(UploadSession.attachment_id.in_(attachment_ids))):
            s.status = "attached"


# ---------------------------------------------------------------------- worker


def sweep(settings: Settings, store: BlobStore) -> dict[str, int]:
    """Expire overdue sessions; remove partial files and staged bytes of closed ones."""
    from .attachments import thumbnail_path, view_path

    out = {"expired": 0, "files_removed": 0, "partials_removed": 0}
    now = clock.now()
    with session_scope() as db:
        for s in db.scalars(select(UploadSession).where(UploadSession.status.in_(OPEN), UploadSession.expires_at <= now)
                            .with_for_update(skip_locked=True).limit(500)):
            a = db.get(Attachment, s.attachment_id) if s.attachment_id else None
            if a is not None and a.status == "bound":
                s.status = "attached"
                continue
            s.status, s.error = "expired", "the upload session expired"
            out["expired"] += 1
    with session_scope() as db:
        rows = db.execute(
            select(UploadSession, Attachment)
            .join(Attachment, Attachment.id == UploadSession.attachment_id)
            .where(UploadSession.status.in_(("cancelled", "expired", "failed")), Attachment.status == "staged")
            .with_for_update(skip_locked=True).limit(500)
        ).all()
        for s, a in rows:
            store.delete(a.storage_key)
            thumbnail_path(settings, a.id).unlink(missing_ok=True)
            view_path(settings, a.id).unlink(missing_ok=True)
            s.attachment_id = None
            db.delete(a)
            out["files_removed"] += 1
    # Partial and chunk temp files: keep only those of sessions still receiving bytes.
    with session_scope() as db:
        live = set(db.scalars(select(UploadSession.id).where(UploadSession.status == "pending")))
        live_leases = {
            (sid, lease)
            for sid, lease in db.execute(
                select(UploadSession.id, UploadSession.writer_lease)
                .where(UploadSession.status == "pending", UploadSession.writer_lease.is_not(None))
            ).all()
        }
    tdir = _tenant_resumable_dir(settings)
    if tdir.is_dir():
        import time

        for f in tdir.glob("ups_*.part"):
            try:
                young = time.time() - f.stat().st_mtime < 600  # a session may have been created just now
            except FileNotFoundError:
                continue
            if not young and f.name[: -len(".part")] not in live:
                f.unlink(missing_ok=True)
                out["partials_removed"] += 1
        for f in tdir.glob("ups_*.*.chunk"):
            try:
                young = time.time() - f.stat().st_mtime < LEASE_SECONDS + 300
            except FileNotFoundError:
                continue
            stem = f.name[: -len(".chunk")]
            sid, _, lease = stem.partition(".")
            if not young and (sid, lease) not in live_leases:
                f.unlink(missing_ok=True)
                out["partials_removed"] += 1
    return out
