"""Resumable upload sessions over HTTP (web UI and Recorder tokens; services/uploads.py).

  POST   /api/conversations/{id}/upload-sessions        web user: begin (Recorder: MCP begin_attachment_upload)
  GET    /api/upload-sessions/{id}                      progress (received_bytes) for resuming
  PUT    /api/upload-sessions/{id}/chunks/{offset}      one chunk, at most UPLOAD_MAX_CHUNK_BYTES
  POST   /api/upload-sessions/{id}/gcs                  optional private user chunk handoff
  POST   /api/upload-sessions/{id}/complete             verify the whole file -> staged attachment
  DELETE /api/upload-sessions/{id}                      cancel
  PUT    /api/agent-uploads/{id}                        Recorder compatibility: whole file in one request

Authentication (cookie session + CSRF, bearer token, or, for progress and chunks only, the upload's
short-lived capability: Authorization: Bearer cvu_…) and the session's ownership, offset and
size checks all happen before a byte of the body is read; bodies stream to disk under a hard cap.
"""

from __future__ import annotations

import asyncio
import logging
from concurrent.futures import ThreadPoolExecutor
from contextvars import copy_context
from threading import BoundedSemaphore

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

from .. import request_trace
from ..security.auth import Principal, require_uploader, require_user, transfer_sender
from ..services import gcs_upload, uploads as up_svc
from .common import settings_of, store_of

log = logging.getLogger(__name__)
router = APIRouter()


class BeginIn(BaseModel):
    filename: str = Field(min_length=1, max_length=2000)
    size_bytes: int = Field(ge=0)
    mime_type: str | None = Field(default=None, max_length=255)
    sha256: str | None = Field(default=None, max_length=64)


@router.post("/api/conversations/{conversation_id}/upload-sessions", status_code=201)
def begin_upload(conversation_id: str, body: BeginIn, request: Request, p: Principal = Depends(require_user)):
    return up_svc.begin_web(settings_of(request), p, conversation_id, filename=body.filename,
                            size_bytes=body.size_bytes, sha256=body.sha256, mime_type=body.mime_type)


@router.get("/api/upload-sessions/{upload_id}")
def upload_status(upload_id: str, request: Request, p: Principal = Depends(transfer_sender)):
    return up_svc.get_session(settings_of(request), p, upload_id)


# GCS uses synchronous Google SDK calls. Threads start on demand, separately
# from the pool used by FastAPI's sync dependencies and ordinary uploads.
_GCS_LIMIT = 4
_GCS_POOL = ThreadPoolExecutor(max_workers=_GCS_LIMIT, thread_name_prefix="gcs-part")
_GCS_SLOTS = BoundedSemaphore(_GCS_LIMIT)


class CloudChunkIn(BaseModel):
    offset: int = Field(ge=0)
    size_bytes: int = Field(gt=0, le=gcs_upload.MAX_PART)
    sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    commit: bool = Field(strict=True)


@router.post("/api/upload-sessions/{upload_id}/gcs")
async def google_chunk(upload_id: str, body: CloudChunkIn, request: Request, response: Response,
                       p: Principal = Depends(require_user)):
    response.headers["Cache-Control"] = "private, no-store"
    # Reject before queuing any work or acquiring a lease. A disconnected
    # client cannot free capacity while the cloud SDK is still writing.
    slots = _GCS_SLOTS
    if not slots.acquire(blocking=False):
        request_trace.fail("gcs_admission", "busy")
        raise HTTPException(503, "云端暂存繁忙，请稍后重试。", headers={"Retry-After": "2", "Cache-Control": "no-store"})
    try:
        future = _GCS_POOL.submit(
            copy_context().run, gcs_upload.transfer, settings_of(request), p, upload_id,
            body.offset, body.size_bytes, body.sha256, commit=body.commit,
        )
    except BaseException:
        slots.release()
        raise
    future.add_done_callback(lambda _: slots.release())
    try:
        return await asyncio.wrap_future(future)
    except up_svc.OffsetConflict as exc:
        return JSONResponse({"detail": str(exc), "received_bytes": exc.received_bytes}, status_code=409)
    except gcs_upload.CloudUnavailable as exc:
        request_trace.fail("gcs_transfer", "cloud_unavailable", exc)
        raise HTTPException(503, "暂时无法连接 Google Cloud，稍后将重试。") from None


async def _receive(request: Request, p: Principal, upload_id: str, offset: int, max_length: int | None = None) -> dict:
    settings = settings_of(request)
    declared = request.headers.get("content-length")
    length = int(declared) if declared and declared.isdigit() else None
    if max_length is not None and length is not None and length > max_length:
        raise HTTPException(status_code=413, detail=f"a single request may carry at most {max_length} bytes; "
                                                    "use chunked upload (PUT …/chunks/{offset})")
    try:
        lease, _ = await run_in_threadpool(up_svc.claim_chunk, settings, p, upload_id, offset, length, max_length)
    except up_svc.OffsetConflict as e:
        return JSONResponse({"detail": str(e), "received_bytes": e.received_bytes}, status_code=409)
    chunk: up_svc.ChunkFile | None = None
    buf = bytearray()
    try:
        chunk = await run_in_threadpool(up_svc.ChunkFile, settings, upload_id, lease, offset, length)
        async for data in request.stream():
            buf += data
            if len(buf) >= 1024 * 1024:
                await run_in_threadpool(chunk.write, bytes(buf))
                buf.clear()
        if buf:
            await run_in_threadpool(chunk.write, bytes(buf))
    except ClientDisconnect:
        if chunk is not None:
            await run_in_threadpool(chunk.close, keep=False)
        await run_in_threadpool(up_svc.release_lease, upload_id, lease)
        log.info("upload %s: chunk at %s interrupted; resume from the last acknowledged offset", upload_id, offset)
        return Response(status_code=499)
    except BaseException:
        if chunk is not None:
            await run_in_threadpool(chunk.close, keep=False)
        await run_in_threadpool(up_svc.release_lease, upload_id, lease)
        raise
    return await run_in_threadpool(up_svc.commit_chunk, settings, p, upload_id, lease, chunk, length,
                                   request.headers.get("x-chunk-sha256"))


@router.put("/api/upload-sessions/{upload_id}/chunks/{offset}")
async def upload_chunk(upload_id: str, offset: int, request: Request, p: Principal = Depends(transfer_sender)):
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must not be negative")
    return await _receive(request, p, upload_id, offset)


class CompleteIn(BaseModel):
    sha256: str | None = Field(default=None, max_length=64)


@router.post("/api/upload-sessions/{upload_id}/complete")
def complete_upload(upload_id: str, request: Request, body: CompleteIn | None = None,
                    p: Principal = Depends(require_uploader)):
    out = up_svc.finalize(settings_of(request), store_of(request), p, upload_id, body.sha256 if body else None)
    if p.kind == "user" and out.get("attachment_id"):
        from ..db import session_scope
        from ..models import Attachment
        from ..services.conversations import attachment_dict

        with session_scope() as db:
            out["attachment"] = attachment_dict(db.get(Attachment, out["attachment_id"]))
    return out


@router.delete("/api/upload-sessions/{upload_id}")
def cancel_upload(upload_id: str, request: Request, p: Principal = Depends(require_uploader)):
    return up_svc.cancel(settings_of(request), p, upload_id)


@router.put("/api/agent-uploads/{upload_id}")
async def agent_upload(upload_id: str, request: Request, p: Principal = Depends(require_uploader)):
    """Recorder compatibility: the whole file in one request (single_request_upload_max_bytes), then
    verified like a chunked upload. Proxies limit single requests (Cloudflare: ~100 MB); prefer chunks."""
    if p.kind != "token":
        raise HTTPException(status_code=403, detail="This endpoint is for MCP Recorder tokens")
    settings = settings_of(request)
    out = await _receive(request, p, upload_id, 0, max_length=settings.single_request_upload_max_bytes)
    if isinstance(out, Response):
        return out
    if out["received_bytes"] != out["declared_size_bytes"]:
        raise HTTPException(status_code=400, detail="the body must be the whole file; use chunked upload for parts")
    done = await run_in_threadpool(up_svc.finalize, settings, store_of(request), p, upload_id, None)
    done["next_step"] = "call complete_attachment_upload(upload_id) over MCP"
    return done


@router.get("/api/conversations/{conversation_id}/transfers")
def conversation_transfers(conversation_id: str, request: Request, p: Principal = Depends(require_user)):
    """Declared multi-file transfers into this conversation and how many files are actually stored."""
    from ..db import session_scope
    from ..services import conversations as conv_svc
    from ..services import transfers as tr_svc

    with session_scope() as db:
        conv_svc.get_conversation(db, conversation_id)
        return {"transfers": tr_svc.for_conversation(db, settings_of(request), conversation_id)}
