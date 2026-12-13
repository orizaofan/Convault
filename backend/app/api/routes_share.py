"""Share links (services/sharing.py): managed by the web user; read by anyone holding the link."""

from __future__ import annotations

from fastapi import APIRouter, Depends, Query, Request
from fastapi.responses import JSONResponse, PlainTextResponse, Response
from pydantic import BaseModel
from sqlalchemy.orm import Session

from .. import recipient_pages as pages
from ..db import DB
from ..security.auth import Principal, require_user, require_space_owner
from ..services import sharing
from ..services.conversations import NotFound
from .common import attachment_response, settings_of, store_of

router = APIRouter()

# A shared page is never cached, indexed or passed on as a referrer.
PUBLIC_HEADERS = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer",
                  "X-Content-Type-Options": "nosniff"}


class ShareIn(BaseModel):
    hours: int = 24
    include_files: bool = True
    note: str | None = None
    message_ids: list[str] | None = None


@router.post("/api/conversations/{conversation_id}/share-links", status_code=201)
def create_link(conversation_id: str, body: ShareIn, request: Request, _: Principal = Depends(require_space_owner),
                db: Session = DB):
    return sharing.create(
        db,
        settings_of(request),
        conversation_id,
        hours=body.hours,
        include_files=body.include_files,
        note=body.note,
        message_ids=body.message_ids,
    )


@router.get("/api/conversations/{conversation_id}/share-links")
def list_links(conversation_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return {"items": sharing.list_links(db, conversation_id)}


@router.delete("/api/share-links/{link_id}")
def revoke_link(link_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return sharing.revoke(db, link_id)


def _wants_error_page(request: Request) -> bool:
    if request.query_params.get("format"):
        return False
    # Wildcard-only clients keep the text response. An explicitly excluded HTML type has weight zero.
    weights: dict[str, float] = {}
    for item in request.headers.get("accept", "").lower().split(","):
        media, *params = (part.strip() for part in item.split(";"))
        if media not in ("text/html", "text/plain", "text/markdown", "application/json"):
            continue
        weight = next((p[2:] for p in params if p.startswith("q=")), "1")
        try:
            weights[media] = max(weights.get(media, 0), float(weight))
        except ValueError:
            continue
    return weights.get("text/html", 0) > max((q for media, q in weights.items() if media != "text/html"), default=0)


def _refusal(request: Request, e: Exception) -> Response:
    gone = isinstance(e, sharing.Gone)
    status = 410 if gone else 404
    message = pages.T["share_gone" if gone else "share_missing"]
    if _wants_error_page(request):
        lang, explicit = pages.guest_lang(request)
        response = pages.page(lang, message[lang], "", explicit, request.url.path, settings_of(request).secure_cookies)
        response.status_code = status
        response.headers.update(PUBLIC_HEADERS)
        return response
    return PlainTextResponse(f"{message['zh']}/ {message['en']}\n", status_code=status, headers=PUBLIC_HEADERS)


@router.get("/s/{secret}")
def read_shared(secret: str, request: Request, after_seq: int = Query(0, ge=0), format: str = Query(""),
                db: Session = DB):
    try:
        link, c = sharing.resolve(db, secret)
    except (NotFound, sharing.Gone) as e:
        return _refusal(request, e)
    settings = settings_of(request)
    base = f"{settings.public_base_url}/s/{secret}"
    p = sharing.page(db, link, c, base, after_seq)
    accept = request.headers.get("accept", "")
    if format == "json" or (format != "md" and "application/json" in accept):
        return JSONResponse(p, headers=PUBLIC_HEADERS)
    if format != "md" and "text/html" in accept:  # a browser: the same content as a page, with a language switch
        lang, explicit = pages.guest_lang(request)
        return pages.page(lang, f"{p['conversation']['title']} · {pages.T['share_title'][lang]}", pages.share_html(lang, p, base),
                          explicit, request.url.path, settings.secure_cookies)
    return PlainTextResponse(sharing.render_markdown(p), media_type="text/markdown; charset=utf-8", headers=PUBLIC_HEADERS)


@router.get("/s/{secret}/files/{attachment_id}")
def shared_file(secret: str, attachment_id: str, request: Request, db: Session = DB):
    try:
        a = sharing.shared_file(db, secret, attachment_id)
    except (NotFound, sharing.Gone) as e:
        return _refusal(request, e)
    resp = attachment_response(store_of(request), a)  # always a download, never rendered inline
    for k, v in PUBLIC_HEADERS.items():
        resp.headers[k] = v
    return resp
