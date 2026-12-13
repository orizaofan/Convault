"""Conversation-scoped external message ingestion API (Kafka-style sink for WeCom / custom scripts)."""

from __future__ import annotations

import logging
from datetime import datetime
from typing import Any
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session
from starlette.requests import ClientDisconnect

from ..db import DB, get_current_tenant, session_scope
from ..security.auth import Principal, _bearer, require_space_manager, require_user
from ..services import attachments as att_svc
from ..services import conversation_ingest as ing_svc
from ..services import uploads as up_svc
from ..services.conversations import attachment_dict, iso
from ..storage.blobs import BlobTooLarge
from .common import settings_of, store_of
from .routes_recorder import BeginIn, CompleteIn, _receive

log = logging.getLogger(__name__)
router = APIRouter()


# ------------------------------------------------ web management (owner/admin)


class CreateIngestStreamIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    default_provider: str = Field(default="wecom", min_length=1, max_length=40)
    expires_in_days: int | None = Field(default=None)


@router.get("/api/conversations/{conversation_id}/ingest-streams")
def list_ingest_streams(
    conversation_id: str,
    p: Principal = Depends(require_user),
    db: Session = DB,
):
    if not p.can_manage_space:
        from ..services.conversations import get_conversation

        get_conversation(db, conversation_id)
        return {"items": [], "can_manage": False}
    return {"items": ing_svc.list_streams(db, conversation_id), "can_manage": True}


@router.post("/api/conversations/{conversation_id}/ingest-streams", status_code=201)
def create_ingest_stream(
    conversation_id: str,
    body: CreateIngestStreamIn,
    p: Principal = Depends(require_space_manager),
    db: Session = DB,
):
    try:
        return ing_svc.create_stream(
            db,
            conversation_id,
            name=body.name,
            default_provider=body.default_provider,
            expires_in_days=body.expires_in_days,
            actor_user_id=p.user_id,
        )
    except ing_svc.ArchivedConflict as e:
        raise HTTPException(status_code=409, detail=str(e)) from e


@router.delete("/api/conversations/{conversation_id}/ingest-streams/{stream_id}")
def revoke_ingest_stream(
    conversation_id: str,
    stream_id: str,
    _: Principal = Depends(require_space_manager),
    db: Session = DB,
):
    return ing_svc.revoke_stream(db, conversation_id, stream_id)


# -------------------------------------------- consumer sink (Bearer cvk_...)


def _authenticate_ingest(conversation_id: str, request: Request) -> tuple[dict[str, Any], Principal]:
    raw = _bearer(request)
    if not raw or not raw.startswith(ing_svc.INGEST_KEY_PREFIX):
        raise HTTPException(
            status_code=401,
            detail="Authorization: Bearer <cvk_…> is required",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if get_current_tenant() is None:
        raise HTTPException(
            status_code=401,
            detail="invalid or expired ingest token",
            headers={"WWW-Authenticate": "Bearer"},
        )
    with session_scope() as db:
        try:
            stream, principal = ing_svc.verify_ingest_bearer(db, raw, conversation_id)
            return ing_svc.stream_dict(stream), principal
        except ing_svc.ArchivedConflict as e:
            raise HTTPException(status_code=409, detail=str(e)) from e
        except PermissionError as e:
            raise HTTPException(status_code=401, detail=str(e), headers={"WWW-Authenticate": "Bearer"}) from e


@router.get("/api/conversations/{conversation_id}/ingest/state")
def get_ingest_state(conversation_id: str, request: Request):
    s_info, _ = _authenticate_ingest(conversation_id, request)
    settings = settings_of(request)
    return {
        "stream_id": s_info["id"],
        "conversation_id": conversation_id,
        "name": s_info["name"],
        "default_provider": s_info["default_provider"],
        "bound_chat_id": s_info["bound_chat_id"],
        "cursor": s_info["cursor"],
        "cursor_version": s_info["cursor_version"],
        "cursor_updated_at": s_info["cursor_updated_at"],
        "ingested_messages": s_info["ingested_messages"],
        "ingested_attachments": s_info["ingested_attachments"],
        "last_ingested_at": s_info["last_ingested_at"],
        "single_request_max_bytes": settings.single_request_upload_max_bytes,
        "max_upload_bytes": settings.max_upload_bytes,
        "recommended_chunk_bytes": settings.upload_chunk_bytes,
    }


class ReuseFileIn(BaseModel):
    sha256: str = Field(min_length=64, max_length=64)
    size_bytes: int = Field(ge=0)
    filename: str = Field(min_length=1, max_length=1000)
    mime_type: str | None = Field(default=None, max_length=255)
    idempotency_key: str | None = Field(default=None, max_length=120)


@router.post("/api/conversations/{conversation_id}/ingest/files/reuse")
def reuse_ingest_file(conversation_id: str, body: ReuseFileIn, request: Request):
    s_info, _ = _authenticate_ingest(conversation_id, request)
    with session_scope() as db:
        att = ing_svc.clone_existing_blob_by_sha256(
            db,
            settings_of(request),
            store_of(request),
            conversation_id=conversation_id,
            stream_id=s_info["id"],
            sha256=body.sha256,
            size_bytes=body.size_bytes,
            filename=body.filename,
            mime_type=body.mime_type,
            idempotency_key=body.idempotency_key,
        )
        if att is None:
            return {"reused": False}
        payload = {
            "reused": True,
            "attachment_id": att.id,
            "size_bytes": att.size_bytes,
            "sha256": att.sha256,
            "attachment": attachment_dict(att),
        }
    return JSONResponse(payload, status_code=201)


@router.post("/api/conversations/{conversation_id}/ingest/files", status_code=201)
async def upload_ingest_file(
    conversation_id: str,
    request: Request,
    filename: str | None = Query(default=None, max_length=1000),
    sha256: str | None = Query(default=None, max_length=64),
    mime_type: str | None = Query(default=None, max_length=255),
    idempotency_key: str | None = Query(default=None, max_length=120),
):
    """Single-request streaming upload (up to `single_request_upload_max_bytes`, ~95 MB)."""
    s_info, _ = _authenticate_ingest(conversation_id, request)
    settings = settings_of(request)
    store = store_of(request)

    raw_name = filename or unquote(request.headers.get("x-file-name") or "") or "unnamed"
    expected_sha = (sha256 or request.headers.get("x-file-sha256") or "").strip().lower() or None
    if expected_sha is not None and not up_svc.SHA_RE.match(expected_sha):
        raise HTTPException(status_code=400, detail="sha256 must be 64 hexadecimal characters")
    idem_key = (idempotency_key or request.headers.get("x-idempotency-key") or "").strip() or None
    reported_mime = mime_type or request.headers.get("content-type")

    if idem_key:
        with session_scope() as db:
            existing = ing_svc.find_staged_by_key(
                db,
                conversation_id=conversation_id,
                stream_id=s_info["id"],
                idempotency_key=idem_key,
                expected_sha256=expected_sha,
            )
            if existing is not None:
                return JSONResponse(
                    {
                        "attachment_id": existing.id,
                        "size_bytes": existing.size_bytes,
                        "sha256": existing.sha256,
                        "replayed": True,
                        "attachment": attachment_dict(existing),
                    },
                    status_code=200,
                )

    max_single = min(settings.single_request_upload_max_bytes, settings.max_upload_bytes)
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_single:
        raise HTTPException(
            status_code=413,
            detail=f"file exceeds single-request limit ({max_single} bytes); use POST .../ingest/upload-sessions",
        )

    writer = await run_in_threadpool(store.writer, max_single)
    buf = bytearray()
    try:
        async for chunk in request.stream():
            buf += chunk
            if len(buf) >= 1024 * 1024:
                await run_in_threadpool(writer.write, bytes(buf))
                buf.clear()
        if buf:
            await run_in_threadpool(writer.write, bytes(buf))
    except ClientDisconnect:
        await run_in_threadpool(writer.abort)
        return Response(status_code=499)
    except BlobTooLarge as e:
        await run_in_threadpool(writer.abort)
        raise HTTPException(
            status_code=413,
            detail=f"file exceeds single-request limit ({max_single} bytes); use POST .../ingest/upload-sessions",
        ) from e
    except BaseException:
        await run_in_threadpool(writer.abort)
        raise

    if expected_sha and writer.sha256 != expected_sha:
        await run_in_threadpool(writer.abort)
        raise HTTPException(
            status_code=400,
            detail=f"sha256 mismatch: received {writer.sha256}, expected {expected_sha}",
        )

    def _commit() -> dict[str, Any]:
        with session_scope() as db:
            # Re-verify stream is still live before committing bytes into the conversation.
            raw = _bearer(request) or ""
            ing_svc.verify_ingest_bearer(db, raw, conversation_id)
            prov: dict[str, Any] = {"ingest_stream_id": s_info["id"]}
            if idem_key:
                prov["idempotency_key"] = idem_key
            att = att_svc.finalize_upload(
                db,
                settings,
                store,
                writer,
                conversation_id=conversation_id,
                original_name=raw_name,
                reported_mime=reported_mime,
                source_kind="im",
                provenance=prov,
            )
            return {
                "attachment_id": att.id,
                "size_bytes": att.size_bytes,
                "sha256": att.sha256,
                "replayed": False,
                "created_at": iso(att.created_at),
                "attachment": attachment_dict(att),
            }

    try:
        return await run_in_threadpool(_commit)
    except ing_svc.ArchivedConflict as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=401, detail=str(e), headers={"WWW-Authenticate": "Bearer"}) from e
    finally:
        # Also clean up if re-authentication fails before finalize_upload starts.
        # Successful commit already removes the temporary file; abort is idempotent.
        await run_in_threadpool(writer.abort)


# ------------------------------------ large (>95 MB .. 2 GiB) chunked uploads


@router.post("/api/conversations/{conversation_id}/ingest/upload-sessions", status_code=201)
def begin_ingest_upload_session(conversation_id: str, body: BeginIn, request: Request):
    _, p = _authenticate_ingest(conversation_id, request)
    return up_svc.begin_web(
        settings_of(request),
        p,
        conversation_id,
        filename=body.filename,
        size_bytes=body.size_bytes,
        sha256=body.sha256,
        mime_type=body.mime_type,
    )


@router.get("/api/conversations/{conversation_id}/ingest/upload-sessions/{upload_id}")
def get_ingest_upload_session(conversation_id: str, upload_id: str, request: Request):
    _, p = _authenticate_ingest(conversation_id, request)
    return up_svc.get_session(settings_of(request), p, upload_id)


@router.put("/api/conversations/{conversation_id}/ingest/upload-sessions/{upload_id}/chunks/{offset}")
async def put_ingest_upload_chunk(conversation_id: str, upload_id: str, offset: int, request: Request):
    if offset < 0:
        raise HTTPException(status_code=400, detail="offset must not be negative")
    _, p = _authenticate_ingest(conversation_id, request)
    return await _receive(request, p, upload_id, offset)


@router.post("/api/conversations/{conversation_id}/ingest/upload-sessions/{upload_id}/complete")
def complete_ingest_upload_session(
    conversation_id: str,
    upload_id: str,
    request: Request,
    body: CompleteIn | None = None,
):
    _, p = _authenticate_ingest(conversation_id, request)
    return up_svc.finalize(settings_of(request), store_of(request), p, upload_id, body.sha256 if body else None)


@router.delete("/api/conversations/{conversation_id}/ingest/upload-sessions/{upload_id}")
def cancel_ingest_upload_session(conversation_id: str, upload_id: str, request: Request):
    _, p = _authenticate_ingest(conversation_id, request)
    return up_svc.cancel(settings_of(request), p, upload_id)


# ---------------------------------------- atomic batch message + cursor sink


class IngestSenderIn(BaseModel):
    id: str | None = Field(default=None, max_length=160)
    name: str | None = Field(default=None, max_length=160)


class IngestMessageIn(BaseModel):
    external_message_id: str = Field(min_length=1, max_length=200)
    sent_at: datetime | None = None
    sender: IngestSenderIn | None = None
    text: str = ""
    attachment_ids: list[str] = Field(default_factory=list, max_length=50)
    reply_to_external_id: str | None = Field(default=None, max_length=200)
    reply_to_message_id: str | None = Field(default=None, max_length=40)
    metadata: dict[str, Any] | None = None


class IngestBatchIn(BaseModel):
    provider: str | None = Field(default=None, max_length=40)
    external_chat_id: str | None = Field(default=None, max_length=200)
    cursor: str | None = Field(default=None, max_length=500)
    expected_cursor_version: int | None = Field(default=None, ge=0)
    messages: list[IngestMessageIn] = Field(default_factory=list, max_length=25)


@router.post("/api/conversations/{conversation_id}/ingest/messages")
def post_ingest_messages(conversation_id: str, body: IngestBatchIn, request: Request):
    s_info, _ = _authenticate_ingest(conversation_id, request)
    try:
        with session_scope() as db:
            return ing_svc.ingest_batch(
                db,
                settings_of(request),
                conversation_id=conversation_id,
                stream_id=s_info["id"],
                provider=body.provider,
                external_chat_id=body.external_chat_id,
                cursor=body.cursor,
                expected_cursor_version=body.expected_cursor_version,
                items=[m.model_dump() for m in body.messages],
            )
    except (ing_svc.ArchivedConflict, ing_svc.CheckpointConflict, ing_svc.ChatBindingConflict) as e:
        raise HTTPException(status_code=409, detail=str(e)) from e
    except PermissionError as e:
        raise HTTPException(status_code=401, detail=str(e), headers={"WWW-Authenticate": "Bearer"}) from e
