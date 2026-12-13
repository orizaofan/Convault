"""Collaboration invitations (services/invitations.py): the owner manages them; anyone holding the link
reads the invitation page and may accept within its limits. Opening the page never accepts."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .. import recipient_pages as pages
from ..db import DB, control_session, routed_session
from ..security.auth import Principal, require_user, require_space_owner
from ..services import invitations as inv_svc
from ..services.conversations import NotFound
from ..tenant import resolve_tenant_for_secret
from .common import settings_of

router = APIRouter()
PUBLIC_HEADERS = {"Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow", "Referrer-Policy": "no-referrer"}


class InviteIn(BaseModel, extra="forbid"):
    space_wide: bool = False
    join_hours: int = 24
    max_uses: int = 1
    access_days: int = 30
    allow_files: bool = True
    lang: str = "zh"


@router.post("/api/conversations/{conversation_id}/invitations", status_code=201)
def create_invitation(conversation_id: str, body: InviteIn, request: Request, _: Principal = Depends(require_space_owner),
                      db: Session = DB):
    if _.space_id is not None:
        from ..security.permissions import validate_shared_request
        validate_shared_request(scoped=not body.space_wide or not body.allow_files)
    elif body.space_wide:
        raise HTTPException(status_code=400, detail="Personal invitations cover one conversation")
    return inv_svc.create(db, settings_of(request), conversation_id, join_hours=body.join_hours, max_uses=body.max_uses,
                          access_days=body.access_days, allow_files=body.allow_files, lang=body.lang)


@router.get("/api/conversations/{conversation_id}/invitations")
def list_invitations(conversation_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return {"items": inv_svc.list_for(db, conversation_id)}


@router.delete("/api/invitations/{invitation_id}")
def revoke_invitation(invitation_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return inv_svc.revoke(db, invitation_id)


@router.delete("/api/invitation-participants/{acceptance_id}")
def remove_participant(acceptance_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    return inv_svc.remove_participant(db, acceptance_id)


class AcceptIn(BaseModel):
    invitation: str = Field(max_length=2000)  # the link or the bare secret
    name: str = Field(default="", max_length=200)  # self-reported; shown as such
    idempotency_key: str = Field(max_length=100)


@router.post("/api/invitations/accept", status_code=201)
def accept(body: AcceptIn, request: Request):
    """No account needed: whoever holds an open invitation becomes a participant with a credential scoped to
    that conversation. A retry with the same idempotency_key returns the same credential (for an hour)."""
    try:
        raw_secret = inv_svc.secret_of(body.invitation)
        with control_session() as cdb:
            ctx = resolve_tenant_for_secret(cdb, raw_secret)
        if ctx is None:
            raise NotFound("invitation not found")
        with routed_session(ctx) as db:
            return inv_svc.accept_new_participant(db, settings_of(request), body.invitation, name=body.name,
                                                  idempotency_key=body.idempotency_key)
    except inv_svc.Gone as e:
        raise HTTPException(status_code=410, detail=str(e)) from e
    except inv_svc.Refused as e:
        raise HTTPException(status_code=409, detail=str(e)) from e


@router.get("/i/{secret}")
def invitation_page(secret: str, request: Request, format: str = "", db: Session = DB):
    """Describes the invitation; never accepts it (crawlers and link previews only read)."""
    settings = settings_of(request)
    try:
        if not inv_svc.is_exact_secret(secret):
            raise NotFound("invitation not found")
        p = inv_svc.preview(db, settings, secret)
    except NotFound:
        lang, explicit = pages.guest_lang(request)
        if format == "json" or "application/json" in request.headers.get("accept", ""):
            return JSONResponse({"detail": "invitation not found"}, status_code=404, headers=PUBLIC_HEADERS)
        r = pages.page(lang, pages.T["missing"][lang], "", explicit, request.url.path, settings.secure_cookies)
        r.status_code = 404
        return r
    link = f"{settings.public_base_url}/i/{secret}"
    if format == "json" or "application/json" in request.headers.get("accept", ""):
        return JSONResponse({**p, "invitation": link}, headers=PUBLIC_HEADERS)
    lang, explicit = pages.guest_lang(request, p["lang"])
    return pages.page(lang, pages.T["inv_title"][lang], pages.invitation_html(lang, p, link), explicit, request.url.path,
                      settings.secure_cookies)
