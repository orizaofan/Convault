"""Resumable upload sessions over HTTP (web UI and Recorder tokens; services/uploads.py).

  POST   /api/conversations/{id}/upload-sessions        web user: begin (Recorder: MCP begin_attachment_upload)
  GET    /api/upload-sessions/{id}                      progress (received_bytes) for resuming
  PUT    /api/upload-sessions/{id}/chunks/{offset}      one chunk, at most UPLOAD_MAX_CHUNK_BYTES
  POST   /api/upload-sessions/{id}/complete             verify the whole file -> staged attachment
  DELETE /api/upload-sessions/{id}                      cancel
  PUT    /api/agent-uploads/{id}                        Recorder compatibility: whole file in one request

Authentication (cookie session + CSRF, bearer token, or, for progress and chunks only, the upload's
short-lived capability: Authorization: Bearer cvu_…) and the session's ownership, offset and
size checks all happen before a byte of the body is read; bodies stream to disk under a hard cap.
"""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette.requests import ClientDisconnect

from ..security.auth import Principal, require_uploader, require_user, transfer_sender
from ..services import uploads as up_svc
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
