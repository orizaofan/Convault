"""Web Clipper API: preview public URLs, archive public URLs, and accept client-extracted clips."""

from __future__ import annotations

import threading
import time
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from ..db import DB, session_scope
from ..security.auth import Principal, optional_principal, require_uploader
from ..services import attachments as att_svc
from ..models import Message, WebWriteReceipt
from ..services import clipper, recorder
from ..services import conversations as conv_svc
from .common import settings_of, store_of

router = APIRouter()


def require_clip_creator(principal: Principal | None = Depends(optional_principal)) -> Principal:
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required", headers={"WWW-Authenticate": "Bearer"})
    if principal.kind == "token" and "create_conversations" not in principal.permissions:
        raise HTTPException(status_code=403, detail="this token does not have the 'create_conversations' permission")
    return principal


def require_clip_writer(principal: Principal | None = Depends(optional_principal)) -> Principal:
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required", headers={"WWW-Authenticate": "Bearer"})
    if principal.kind == "token" and "append_messages" not in principal.permissions:
        raise HTTPException(status_code=403, detail="this token does not have the 'append_messages' permission")
    return principal


def require_clip_url_fetcher(
    principal: Principal = Depends(require_clip_writer),
) -> Principal:
    """Server-side URL fetching is restricted to authenticated users and owner/project tokens (never anonymous /i/cvi_ guests)."""
    if principal.kind == "token" and principal.token_id:
        from ..models import ApiToken

        with session_scope() as db:
            tok = db.get(ApiToken, principal.token_id)
            if tok is None or tok.invitation_id is not None:
                raise HTTPException(status_code=403, detail="invitation participant tokens cannot use server-side URL fetching")
    return principal


class ClipWrite(BaseModel):
    request_id: str | None = Field(default=None, min_length=8, max_length=100)


def _reserve(db, body, p):
    try:
        return recorder.reserve_web_write(db, body.request_id, type(body).__name__, {
            "actor": p.token_id or p.user_id, "input": body.model_dump(exclude={"request_id"}),
        })
    except recorder.IdempotencyConflict as exc:
        raise HTTPException(409, str(exc)) from exc


def _replay(db, receipt, p, settings):
    msg = db.get(Message, receipt.result_id)
    if not msg or not p.allows(msg.conversation_id):
        raise HTTPException(404, "Saved clip unavailable")
    conv_svc.get_conversation(db, msg.conversation_id)
    meta = msg.provider_metadata or {}
    return {
        "conversation_id": msg.conversation_id, "message_id": msg.id,
        "web_url": recorder.web_url(settings, msg.conversation_id),
        "message": conv_svc.message_dict(msg),
        **{k: meta[k] for k in ("title", "url", "saved_as_file", "images_saved", "images_failed") if k in meta},
    }


def _finish(result, receipt, settings):
    if receipt:
        receipt.result_id = result["message_id"]
    return {**result, "web_url": recorder.web_url(settings, result["conversation_id"])}


class ClipConversationIn(ClipWrite):
    title: str = Field(min_length=1, max_length=300)
    private: bool = False
    auto_index: bool = False


class ClipPreviewIn(BaseModel):
    url: str = Field(min_length=1, max_length=2048)


class ClipUrlIn(ClipWrite):
    url: str = Field(min_length=1, max_length=2048)
    conversation_id: str | None = None
    new_conversation_title: str | None = Field(default=None, max_length=300)
    private: bool = False
    auto_index: bool = False
    save_images: bool = True
    max_images: int = Field(default=clipper.DEFAULT_MAX_IMAGES, ge=0, le=clipper.MAX_IMAGES_PER_CLIP)
    note: str | None = Field(default=None, max_length=10_000)


class ClipContentIn(ClipWrite):
    url: str = Field(min_length=1, max_length=2048)
    title: str = Field(default="", max_length=300)
    markdown: str = Field(default="", max_length=500_000)
    selection: str = Field(default="", max_length=200_000)
    site_name: str | None = Field(default=None, max_length=120)
    author: str | None = Field(default=None, max_length=120)
    note: str | None = Field(default=None, max_length=10_000)
    conversation_id: str | None = None
    new_conversation_title: str | None = Field(default=None, max_length=300)
    private: bool = False
    auto_index: bool = False
    attachment_ids: list[str] = Field(default_factory=list, max_length=50)


@router.post("/api/clip/conversations", status_code=201)
def clip_create_conversation(body: ClipConversationIn, p: Principal = Depends(require_clip_creator), db: Session = DB):
    receipt = _reserve(db, body, p)
    if receipt and receipt.result_id:
        if not p.allows(receipt.result_id):
            raise HTTPException(404, "Saved conversation unavailable")
        return conv_svc.conversation_dict(conv_svc.get_conversation(db, receipt.result_id))
    grant_ids = [p.token_id] if (p.kind == "token" and p.token_id) else []
    c = conv_svc.create_conversation(
        db, body.title, via="web" if p.kind == "user" else "api",
        private=body.private, auto_index=body.auto_index, grant_token_ids=grant_ids,
    )
    if receipt:
        receipt.result_id = c.id
    return conv_svc.conversation_dict(c)


@router.post("/api/clip/conversations/{conversation_id}/upload", status_code=201)
async def clip_upload_attachment(
    conversation_id: str,
    request: Request,
    filename: str = Query(..., min_length=1, max_length=300),
    p: Principal = Depends(require_uploader),
):
    """Stream an image/attachment from the browser clipper (supports Web session or scoped Bearer token)."""
    if not p.allows(conversation_id):
        raise HTTPException(status_code=403, detail="token cannot access this conversation")
    settings = settings_of(request)
    store = store_of(request)
    limit = min(settings.max_upload_bytes, clipper.MAX_IMAGE_BYTES)
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(status_code=413, detail=f"clipped file exceeds limit of {limit} bytes")

    def precheck() -> None:
        with session_scope() as db:
            conv_svc.get_conversation(db, conversation_id)
            if declared and declared.isdigit():
                att_svc.check_quota(db, settings, int(declared))

    await run_in_threadpool(precheck)
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        if not chunk:
            continue
        total += len(chunk)
        if total > limit:
            raise HTTPException(status_code=413, detail=f"clipped file exceeds limit of {limit} bytes")
        chunks.append(chunk)
    if total == 0:
        raise HTTPException(status_code=400, detail="empty upload")
    data = b"".join(chunks)
    reported_mime = (request.headers.get("content-type") or "").split(";", 1)[0].strip() or None

    def persist() -> dict:
        with session_scope() as db:
            att = att_svc.store_chunks(
                db, settings, store, iter([data]),
                conversation_id=conversation_id,
                original_name=filename,
                reported_mime=reported_mime,
                source_kind="web_clip",
                provenance={
                    "clipped_via": "browser_extension" if p.kind == "token" else "web_client",
                    **({"uploaded_by_token_id": p.token_id} if p.kind == "token" and p.token_id else {}),
                    **({"uploaded_by_user_id": p.user_id} if p.kind == "user" and p.user_id is not None else {}),
                },
            )
            return {"attachment_id": att.id, "original_name": att.original_name, "size_bytes": att.size_bytes}

    return await run_in_threadpool(persist)


_PREVIEW_PER_MINUTE = 30
_preview_hits: dict[str, list[float]] = {}
_preview_lock = threading.Lock()


def _check_preview_rate(p: Principal) -> None:
    """Previews create no Message, so the message rate cannot cap them: a small per-caller sliding window
    (per process) keeps a token or session from turning the server into an unbounded URL fetcher."""
    key = f"t:{p.token_id}" if p.kind == "token" else f"u:{p.user_id}"
    now = time.monotonic()
    with _preview_lock:
        hits = [t for t in _preview_hits.get(key, []) if now - t < 60]
        if len(hits) >= _PREVIEW_PER_MINUTE:
            _preview_hits[key] = hits
            raise HTTPException(429, "too many link previews; try again in a minute")
        hits.append(now)
        _preview_hits[key] = hits
        if len(_preview_hits) > 10000:  # drop idle callers so the table stays small
            for k in [k for k, v in _preview_hits.items() if not v or now - v[-1] >= 60]:
                _preview_hits.pop(k, None)


@router.post("/api/clip/preview")
def clip_preview(body: ClipPreviewIn, request: Request, p: Principal = Depends(require_clip_url_fetcher)):
    _check_preview_rate(p)
    info = clipper.preview_url(body.url, allow_private=settings_of(request).webhook_allow_private)
    info.pop("_page", None)
    return info


@router.post("/api/clip/url", status_code=201)
def clip_from_url(body: ClipUrlIn, request: Request, p: Principal = Depends(require_clip_url_fetcher)):
    s = settings_of(request)
    if body.request_id:
        # Replays must still work when the original site is offline.
        with session_scope() as check:
            if check.get(WebWriteReceipt, body.request_id):
                receipt = _reserve(check, body, p)
                if receipt.result_id:
                    return _replay(check, receipt, p, s)
    uploads = p.kind == "user" or "upload_attachments" in p.permissions
    with TemporaryDirectory(prefix="convault-clip-") as directory:
        prepared = clipper.prepare_url(
            body.url, Path(directory), allow_private=s.webhook_allow_private,
            max_images=body.max_images if body.save_images and uploads else 0,
        )
        with session_scope() as db:
            receipt = _reserve(db, body, p)
            if receipt and receipt.result_id:
                return _replay(db, receipt, p, s)
            result = clipper.clip_url(
                db, s, store_of(request), p, prepared=prepared, conversation_id=body.conversation_id,
                new_conversation_title=body.new_conversation_title, private=body.private,
                auto_index=body.auto_index, note=body.note,
            )
            return _finish(result, receipt, s)


@router.post("/api/clip/content", status_code=201)
def clip_from_content(body: ClipContentIn, request: Request, p: Principal = Depends(require_clip_writer), db: Session = DB):
    receipt = _reserve(db, body, p)
    if receipt and receipt.result_id:
        return _replay(db, receipt, p, settings_of(request))
    result = clipper.clip_content(
        db, settings_of(request), store_of(request), p,
        url=body.url,
        title=body.title,
        markdown=body.markdown,
        selection=body.selection,
        site_name=body.site_name,
        author=body.author,
        note=body.note,
        conversation_id=body.conversation_id,
        new_conversation_title=body.new_conversation_title,
        private=body.private,
        auto_index=body.auto_index,
        attachment_ids=body.attachment_ids,
    )
    return _finish(result, receipt, settings_of(request))
