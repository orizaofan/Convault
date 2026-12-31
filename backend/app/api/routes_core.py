"""Web API: auth, conversations, messages, uploads, attachments."""

from __future__ import annotations

import asyncio
import logging
from typing import Annotated
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.requests import ClientDisconnect

from .. import request_trace
from ..db import DB, session_scope
from ..models import Attachment, Conversation, Message, User
from ..security import DUMMY_HASH, set_password, verify_password
from ..security.login_captcha import check_or_issue
from ..security.auth import (
    Principal,
    check_same_origin,
    end_session,
    refresh_session_cookies,
    require_reader,
    require_space_manager,
    require_user,
    start_session,
)
from ..services import archive_preview as zip_svc
from ..services import attachments as att_svc
from ..services.avatars import avatar_url_for
from ..services.boards import BoardSnapshot
from ..services import content_index as idx_svc
from ..services import conversations as conv
from ..services import deletion as del_svc
from ..services import collections, corrections, member_mentions, recorder
from ..services import office_preview as office_svc
from ..services import steward as stw_svc
from ..security.permissions import READ
from ..services import revisions as rev_svc
from ..services import search as search_svc
from ..services import sessions as session_svc
from ..services import sync as sync_svc
from ..services.access import visible_attachment, visible_conversation, visible_search
from ..services.downloads import issue_download
from ..storage.blobs import BlobMissing, BlobTooLarge
from .common import CONTENT_SECURITY_HEADERS, attachment_response, content_disposition, settings_of, store_of

log = logging.getLogger(__name__)
router = APIRouter()


# ------------------------------------------------------------------ auth


class CaptchaIn(BaseModel):
    username: str = Field(max_length=100)


class LoginIn(CaptchaIn):
    password: str = Field(max_length=500)
    captcha_id: str = Field(default="", max_length=32)
    captcha_answer: str = Field(default="", max_length=5)


@router.get("/api/auth/providers")
def auth_providers(request: Request):
    from ..services import system_settings as sys_svc

    s = settings_of(request)
    return {"google": s.google_oauth_enabled, "require_invite": sys_svc.registration_requires_invite()}


@router.post("/api/auth/login/captcha")
def refresh_captcha(body: CaptchaIn, request: Request):
    check_same_origin(request)
    addr = request.client.host if request.client else "?"
    with request.app.state.login_admission.admit(addr):
        captcha = _login_challenge(body, request, addr)
        return JSONResponse({"captcha": captcha}, headers={"Cache-Control": "no-store"})


@router.post("/api/auth/login")
def login(body: LoginIn, request: Request, response: Response):
    check_same_origin(request)  # no login CSRF from other sites
    # request.client is the address uvicorn resolved from X-Forwarded-For, which it only
    # accepts from FORWARDED_ALLOW_IPS (the reverse proxy); clients cannot choose it.
    addr = request.client.host if request.client else "?"
    # Reject rather than queue excess hash work. Hold admission until failure
    # counters commit, closing the gap between verification and accounting.
    with request.app.state.login_admission.admit(addr):
        return _login_admitted(body, request, response, addr)


def _login_challenge(body: CaptchaIn, request: Request, addr: str):
    throttle = request.app.state.login_throttle
    keys = throttle.keys(addr, body.username)
    with session_scope() as db:
        wait = throttle.locked_for(db, keys)
        if wait:
            raise HTTPException(status_code=429, detail="登录失败次数过多，请稍后再试 / too many failed attempts",
                                headers={"Retry-After": str(wait)})
        if isinstance(body, LoginIn):
            return check_or_issue(db, settings_of(request), keys, body.captcha_id, body.captcha_answer)
        return check_or_issue(db, settings_of(request), keys)


def _login_admitted(body: LoginIn, request: Request, response: Response, addr: str):
    settings = settings_of(request)
    throttle = request.app.state.login_throttle
    keys = throttle.keys(addr, body.username)
    captcha = _login_challenge(body, request, addr)
    if captcha:
        detail = ("验证码错误或已过期，请重新输入 / Incorrect or expired code. Try again."
                  if body.captcha_id else "请输入图形验证码 / Enter the code in the image")
        return JSONResponse({"detail": detail, "captcha": captcha}, status_code=401,
                            headers={"Cache-Control": "no-store"})
    with session_scope() as db:
        user = db.scalar(select(User).where(User.username == body.username))
        # Same Argon2 cost whether or not the username exists (or is Google-only without a password).
        pw_hash = user.password_hash if (user is not None and user.has_password) else DUMMY_HASH
        ok = verify_password(pw_hash, body.password) and user is not None and bool(user.has_password)
        if ok:
            if user.disabled_at is not None:
                raise HTTPException(status_code=403, detail="该账号已被停用，请联系管理员 / account disabled")
            if user.status != "active":
                raise HTTPException(status_code=409, detail="账号正在初始化，请稍后再试 / account is still initializing")
            throttle.reset(db, addr, body.username)
            start_session(db, response, settings, user.id, request.headers.get("user-agent"))
            return {
                "ok": True,
                "user_id": user.id,
                "username": user.username,
                "role": user.role,
                "avatar_url": avatar_url_for(user.id, user.avatar_rev),
                "onboarding_pending": user.onboarding_completed_at is None and user.role != "admin",
                "bot_risk_ack": user.bot_risk_ack_at is not None,
            }
    with session_scope() as db:  # committed even though the request fails
        throttle.fail(db, keys)
        captcha = check_or_issue(db, settings, keys)
    detail = "用户名或密码错误 / invalid credentials"
    if captcha:
        return JSONResponse({"detail": detail, "captcha": captcha}, status_code=401,
                            headers={"Cache-Control": "no-store"})
    raise HTTPException(status_code=401, detail=detail)


@router.post("/api/auth/logout")
def logout(request: Request, response: Response, db: Session = DB):
    check_same_origin(request)
    end_session(db, request, response)
    return {"ok": True}


@router.get("/api/auth/me")
def me(request: Request, response: Response, p: Principal = Depends(require_reader), db: Session = DB):
    if p.kind == "user":
        settings = settings_of(request)
        refresh_session_cookies(db, request, response, settings)
        u = db.get(User, p.user_id)
        return {
            "kind": "user",
            "user_id": u.id if u else None,
            "username": u.username if u else None,
            "role": u.role if u else "user",
            "avatar_url": avatar_url_for(u.id, u.avatar_rev) if u else None,
            "has_password": bool(u.has_password) if u else True,
            "google_email": u.google_email if u else None,
            "google_enabled": settings.google_oauth_enabled,
            "onboarding_pending": bool(u and u.onboarding_completed_at is None and u.role != "admin"),
            "bot_risk_ack": bool(not u or u.bot_risk_ack_at is not None),
            "storage_quota_bytes": u.storage_quota_bytes if u else None,
        }
    return {"kind": "token", "token_id": p.token_id}


class PasswordIn(BaseModel):
    current_password: str = ""
    new_password: str = Field(min_length=10, max_length=500)


@router.post("/api/auth/password")
def change_password(body: PasswordIn, p: Principal = Depends(require_user), db: Session = DB):
    u = db.get(User, p.user_id)
    if u is None:
        raise HTTPException(status_code=400, detail="当前密码错误 / current password is wrong")
    if u.has_password and not verify_password(u.password_hash, body.current_password):
        raise HTTPException(status_code=400, detail="当前密码错误 / current password is wrong")
    set_password(db, u.username, body.new_password, keep_session_id=p.session_id)
    return {"ok": True}


@router.get("/api/auth/sessions")
def list_sessions(p: Principal = Depends(require_user), db: Session = DB):
    return {"items": session_svc.list_sessions(db, p.user_id, p.session_id)}


@router.delete("/api/auth/sessions/{ref}")
def end_session_by_ref(ref: str, p: Principal = Depends(require_user), db: Session = DB):
    """End another browser's session. The current one ends with /api/auth/logout."""
    session_svc.end_session(db, p.user_id, ref, p.session_id)
    return {"ok": True}


@router.post("/api/auth/sessions/end-others")
def end_other_sessions(p: Principal = Depends(require_user), db: Session = DB):
    return {"ended": session_svc.end_other_sessions(db, p.user_id, p.session_id)}


# ---------------------------------------------------------- conversations


@router.get("/api/conversations")
def list_conversations(
    include_mentions: bool = False,
    q: str | None = None,
    archived: str = Query("exclude", pattern="^(exclude|include|only)$"),
    cursor: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    p.require(READ)
    rows, nxt = conv.list_conversations(
        db, q, include_archived=archived == "include", archived_only=archived == "only", limit=limit, cursor=cursor,
        only_ids=p.conversation_ids,
    )
    ids = [c.id for c in rows]
    last = conv.last_messages(db, ids)
    members = conv.avatar_members(db, ids) if p.kind == "user" else {}
    archived_count = conv.count_archived_conversations(db, only_ids=p.conversation_ids)
    return {
        "items": [{**conv.conversation_dict(c), "last_message": last.get(c.id),
                   **({"avatar_token_ids": members[c.id]} if c.id in members else {})} for c in rows],
        "next_cursor": nxt,
        "archived_count": archived_count,
        **({"mention": member_mentions.next_notice(db, p.user_id, p.space_id)}
           if include_mentions and p.kind == "user" and p.space_id and p.user_id else {}),
    }


class ConversationIn(BaseModel):
    client_request_id: str | None = Field(default=None, min_length=1, max_length=100)
    title: str = Field(max_length=300)
    private: bool = False
    auto_index: bool = False
    grant_token_ids: list[str] = Field(default_factory=list, max_length=50)


@router.post("/api/conversations", status_code=201)
def create_conversation(body: ConversationIn, _: Principal = Depends(require_user), db: Session = DB):
    fields = body.model_dump(exclude={"client_request_id"})
    receipt = recorder.reserve_web_write(db, body.client_request_id, "create_conversation", fields)
    if receipt is not None and receipt.result_id:
        return conv.conversation_dict(conv.get_conversation(db, receipt.result_id))
    conversation = conv.create_conversation(db, **fields)
    if receipt is not None:
        receipt.result_id = conversation.id
    return conv.conversation_dict(conversation)


def _conversation_detail(db: Session, p: Principal, conversation: Conversation) -> dict:
    data = conv.conversation_dict(conversation, detail=True)
    if p.kind == "user" and (members := conv.avatar_members(db, [conversation.id]).get(conversation.id)):
        data["avatar_token_ids"] = members
    if p.is_personal_user and corrections.can_offer(db, conversation):
        data["can_check_correction"] = True
    return data


@router.get("/api/conversations/{conversation_id}")
def get_conversation(conversation_id: str, p: Principal = Depends(require_reader), db: Session = DB):
    return _conversation_detail(db, p, visible_conversation(db, p, conversation_id))


@router.get("/api/conversations/{conversation_id}/sync")
def sync_conversation(
    conversation_id: str,
    request: Request,
    since_seq: int = Query(0, ge=0),
    since_state: str | None = None,
    since_updated_at: str | None = None,
    edited_after_seq: int | None = None,
    include_download_urls: bool = False,
    limit: int = Query(200, ge=1, le=200),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    return sync_svc.sync_conversation(
        db,
        settings_of(request),
        p,
        conversation_id,
        since_seq=since_seq,
        since_state=since_state,
        since_updated_at=since_updated_at,
        edited_after_seq=edited_after_seq,
        include_download_urls=include_download_urls,
        limit=limit,
    )


class ConversationPatch(BaseModel):
    title: str | None = Field(default=None, max_length=300)
    archived: bool | None = None
    description: str | None = Field(default=None, max_length=conv.MAX_DESCRIPTION_CHARS)
    auto_index: bool | None = None


@router.patch("/api/conversations/{conversation_id}")
def patch_conversation(conversation_id: str, body: ConversationPatch, request: Request,
                       p: Principal = Depends(require_user), db: Session = DB):
    c = conv.get_conversation(db, conversation_id)
    if body.title is not None:
        c = conv.rename_conversation(db, conversation_id, body.title)
    if body.archived is not None:
        c = conv.set_archived(db, conversation_id, body.archived)
    if body.description is not None:
        c = conv.set_description(db, conversation_id, body.description)
    if body.auto_index is not None:
        was = c.auto_index
        c = conv.set_auto_index(db, conversation_id, body.auto_index)
        if body.auto_index and not was:
            idx_svc.request_index(db, settings_of(request), conversation_id)
    return _conversation_detail(db, p, c)


@router.delete("/api/conversations/{conversation_id}")
def delete_conversation(conversation_id: str, _: Principal = Depends(require_space_manager), db: Session = DB):
    """Delete a conversation with its messages and attachments (personal owner or space owner/admin)."""
    return del_svc.delete_conversation(db, conversation_id)


# --------------------------------------------------------------- messages


@router.get("/api/conversations/{conversation_id}/messages")
def list_messages(
    conversation_id: str,
    before_seq: int | None = None,
    after_seq: int | None = None,
    limit: int = Query(50, ge=1, le=500),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    conversation = visible_conversation(db, p, conversation_id)
    rows, has_more = conv.message_page(db, conversation, after_seq=after_seq, before_seq=before_seq, limit=limit)
    quotes = conv.preload_quotes(db, conversation_id, rows)
    avatars = conv.preload_author_avatars(db, rows)
    im_senders = conv.preload_im_senders(db, rows)
    items = [conv.message_dict(m, preloaded_quotes=quotes, author_avatars=avatars, im_senders=im_senders,
                               collection_sources=p.kind == "user",
                               include_correction=p.is_personal_user) for m in rows]
    rounds = rev_svc.result_numbers(db, rows)
    for d, m in zip(items, rows):
        if m.id in rounds:
            d["work"]["round"] = rounds[m.id]
        if p.kind == "token" and m.forward and not p.allows(m.forward.get("source_conversation_id", "")):
            from ..services import forwards as fwd_svc

            d["forward"] = fwd_svc.view(db, m, can_see_source=False)
    if p.kind == "user" and p.space_id and p.user_id:
        member_mentions.annotate(db, p.user_id, p.space_id, items)
    page = {"items": items, "has_more": has_more}
    # The next statement may see a newer commit than the conversation read.
    # Only attach totals covering the entire page, otherwise the UI rechecks.
    if (p.kind == "user" and after_seq is not None and before_seq is None
            and rows and conversation.last_seq >= rows[-1].seq):
        page["counts"] = {
            "last_seq": conversation.last_seq, "message_count": conversation.message_count,
            "attachment_count": conversation.attachment_count, "attachment_bytes": conversation.attachment_bytes,
            "updated_at": conv.iso(conversation.updated_at), "last_message_at": conv.iso(conversation.last_message_at),
        }
    return page


@router.post("/api/messages/{message_id}/mention-seen")
def mark_mention_seen(message_id: str, p: Principal = Depends(require_user), db: Session = DB):
    if p.space_id and p.user_id:
        member_mentions.seen(db, p.user_id, p.space_id, message_id)
    return {"ok": True}


class CorrectionOption(BaseModel):
    check_correction: bool = Field(default=False, strict=True)

    @property
    def correction_request(self) -> bool | None:
        # Only clients that omit the field entirely use legacy language detection.
        return self.check_correction if "check_correction" in self.model_fields_set else None


class MessageIn(CorrectionOption):
    board_snapshot: BoardSnapshot | None = None
    text: str = ""
    attachment_ids: list[str] = Field(default_factory=list)
    client_message_id: str | None = Field(default=None, max_length=100)
    reply_to_message_id: str | None = Field(default=None, max_length=40)
    reference_message_ids: list[Annotated[str, Field(min_length=1, max_length=40)]] = Field(default_factory=list, max_length=19)
    mention_user_ids: list[Annotated[int, Field(strict=True, gt=0, le=2147483647)]] = Field(default_factory=list, max_length=8)
    mention_token_ids: list[str] = Field(default_factory=list, max_length=20)


@router.post("/api/conversations/{conversation_id}/messages", status_code=201)
def post_message(conversation_id: str, body: MessageIn, request: Request, p: Principal = Depends(require_user),
                 db: Session = DB):
    s = settings_of(request)
    if body.board_snapshot:
        visible_conversation(db, p, conversation_id)
    msg, created = conv.post_message(
        db, conversation_id, body.text, body.attachment_ids, client_message_id=body.client_message_id,
        board_snapshot=body.board_snapshot,
        reply_to_message_id=body.reply_to_message_id,
        mention_token_ids=body.mention_token_ids,
        reference_message_ids=body.reference_message_ids,
        mention_user_ids=body.mention_user_ids,
        author_user_id=p.user_id if p.space_id is not None else None,
        author_name=p.username if p.space_id is not None else None,
        max_chars=s.max_message_chars, max_attachments=s.max_attachments_per_message,
    )
    if created:
        from ..services.uploads import mark_attached

        mark_attached(db, [a.id for a in msg.attachments])
        if p.is_personal_user and msg.reply_to_message_id:
            corrections.consider(db, msg, requested=body.correction_request)
    quotes = conv.preload_quotes(db, conversation_id, [msg])
    data = conv.message_dict(msg, preloaded_quotes=quotes, include_correction=p.is_personal_user)
    return data if created else JSONResponse(data, status_code=200)


@router.post("/api/collections/preview")
def preview_collection(body: collections.Selection, p: Principal = Depends(require_user), db: Session = DB):
    if p.space_id is not None:
        raise HTTPException(403, "personal space only")
    return collections.preview(db, body.items)


@router.post("/api/collections")
def collect_messages(body: collections.Submit, request: Request, p: Principal = Depends(require_user), db: Session = DB):
    if p.space_id is not None:
        raise HTTPException(403, "personal space only")
    try:
        return collections.save(db, settings_of(request), store_of(request), p, body)
    except recorder.IdempotencyConflict as exc:
        raise HTTPException(409, {"code": "already_saved"}) from exc
    except collections.SelectionChanged as exc:
        raise HTTPException(409, str(exc)) from exc


class ForwardIn(BaseModel):
    message_ids: list[str] = Field(min_length=1, max_length=50)
    target_conversation_id: str = Field(max_length=40)
    note: str | None = Field(default=None, max_length=500)
    client_id: str = Field(min_length=8, max_length=100)


@router.post("/api/forwards", status_code=201)
def forward_messages(body: ForwardIn, request: Request, _: Principal = Depends(require_user), db: Session = DB):
    """Forward selected messages of one conversation as one record card (services/forwards.py). Into another
    conversation this shares exactly the selected messages and copies their files; retry with the same client_id."""
    from ..services import forwards as fwd_svc
    from ..services.uploads import mark_attached

    msg, created = fwd_svc.forward(db, settings_of(request), store_of(request), message_ids=body.message_ids,
                                   target_conversation_id=body.target_conversation_id, note=body.note,
                                   client_id=body.client_id)
    if created:
        mark_attached(db, [a.id for a in msg.attachments])
    data = conv.message_dict(msg)
    return data if created else JSONResponse(data, status_code=200)


@router.get("/api/conversations/{conversation_id}/visibility")
def conversation_visibility(conversation_id: str, _: Principal = Depends(require_user), db: Session = DB):
    """Which agents (active tokens) can read this conversation besides you: shown before sharing into it."""
    from ..services import forwards as fwd_svc

    return fwd_svc.destination_visibility(db, conversation_id)


@router.get("/api/conversations/{conversation_id}/boards")
def list_boards(
    conversation_id: str,
    before_seq: int | None = Query(None, ge=1),
    limit: int = Query(40, ge=1, le=100),
    p: Principal = Depends(require_user),
    db: Session = DB,
):
    """Find shared board cards in history without loading message pages or contacting the provider."""
    visible_conversation(db, p, conversation_id)
    # The reserved Markdown title records an explicit share. The client validates the full URL
    # and label before making any candidate clickable. Edits and deletions need no second write.
    stmt = select(Message.seq, Message.text).where(
        Message.conversation_id == conversation_id,
        Message.text.like('[%](https://excalidraw.com% "Excalidraw")'),
    )
    if before_seq is not None:
        stmt = stmt.where(Message.seq < before_seq)
    rows = db.execute(stmt.order_by(Message.seq.desc()).limit(limit + 1)).all()
    return {
        "items": [{"seq": row.seq, "text": row.text} for row in rows[:limit]],
        "has_more": len(rows) > limit,
    }


@router.get("/api/conversations/{conversation_id}/pins")
def list_pins(conversation_id: str, p: Principal = Depends(require_reader), db: Session = DB):
    """Pinned messages, oldest first (the full message, so the UI can show and locate it)."""
    visible_conversation(db, p, conversation_id)
    rows = conv.pinned_messages(db, conversation_id)
    items = [conv.message_dict(m, collection_sources=p.kind == "user",
                               include_correction=p.is_personal_user) for m in rows]
    rounds = rev_svc.result_numbers(db, rows)
    for d, m in zip(items, rows):
        if m.id in rounds:
            d["work"]["round"] = rounds[m.id]
    if p.kind == "token":
        from ..services import forwards as fwd_svc

        for d, m in zip(items, rows):
            if m.forward and not p.allows(m.forward.get("source_conversation_id", "")):
                d["forward"] = fwd_svc.view(db, m, can_see_source=False)
    return {"items": items}


class PinIn(BaseModel):
    pinned: bool


@router.put("/api/messages/{message_id}/pin")
def pin_message(message_id: str, body: PinIn, p: Principal = Depends(require_user), db: Session = DB):
    return conv.message_dict(conv.set_pinned(db, message_id, body.pinned), include_correction=p.is_personal_user)


class MessageEdit(CorrectionOption):
    text: str
    base_revision: int = Field(ge=0)


@router.patch("/api/messages/{message_id}")
def edit_message(message_id: str, body: MessageEdit, request: Request, p: Principal = Depends(require_user),
                 db: Session = DB):
    """Correct the text of a message (web user only; Recorder tokens stay append-only).
    409 `edit_conflict` with the current message if it changed since `base_revision`."""
    m = conv.edit_message(
        db, message_id, body.text, body.base_revision,
        max_chars=settings_of(request).max_message_chars,
        check_correction=body.correction_request,
        actor_user_id=p.user_id,
        can_moderate=p.can_manage_space,
    )
    return conv.message_dict(m, include_correction=p.is_personal_user)


@router.delete("/api/messages/{message_id}")
def delete_message(message_id: str, p: Principal = Depends(require_user), db: Session = DB):
    """Delete a whole message with its attachments (author or space owner/admin)."""
    return del_svc.delete_message(db, message_id, actor_user_id=p.user_id, can_moderate=p.can_manage_space)


@router.post("/api/messages/{message_id}/summarize")
def request_message_summary(
    message_id: str,
    include_conversation: bool = Query(False),
    p: Principal = Depends(require_user),
    db: Session = DB,
):
    """Ask the Steward to write a concise summary for this message (original text is never altered)."""
    try:
        m = stw_svc.request_message_summary(db, message_id, include_conversation=include_conversation)
        return conv.message_dict(m, include_correction=p.is_personal_user)
    except stw_svc.StewardOutOfScope as e:
        raise HTTPException(
            status_code=409,
            detail={"code": "steward_out_of_scope", "message": str(e), "conversation_title": e.conversation_title},
        ) from e


@router.delete("/api/messages/{message_id}/summary")
def clear_message_summary(message_id: str, p: Principal = Depends(require_user), db: Session = DB):
    """Remove the Steward summary or cancel a pending summary request on this message."""
    return conv.message_dict(stw_svc.clear_message_summary(db, message_id), include_correction=p.is_personal_user)


# ------------------------------------------------------------- file drawer


@router.get("/api/conversations/{conversation_id}/files")
def list_files(
    conversation_id: str,
    request: Request,
    q: str | None = Query(None, max_length=200),
    kind: str | None = Query(None, pattern="^(image|document|archive|audio|video|other)$"),
    role: str | None = Query(None, pattern="^(generated|original)$"),
    sort: str = Query("newest", pattern="^(newest|largest)$"),
    cursor: str | None = None,
    limit: int = Query(30, ge=1, le=100),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """A view over the conversation's current attachments (no copies): newest or largest first."""
    visible_conversation(db, p, conversation_id)
    rows, nxt, total = conv.list_files(db, conversation_id, query=q, kind=kind, role=role, sort=sort, limit=limit, cursor=cursor)
    states = idx_svc.states_for(db, settings_of(request), [a for a, _, _ in rows])
    mids = {a.message_id for a, _, _ in rows if a.message_id}
    author_ids = (
        dict(db.execute(select(Message.id, Message.author_user_id).where(Message.id.in_(mids))).all())
        if mids else {}
    )
    return {
        "items": [{**conv.attachment_dict(a), "message_seq": seq, "kind": k, "content_index": states[a.id],
                   "author_user_id": author_ids.get(a.message_id)}
                  for a, seq, k in rows],
        "next_cursor": nxt,
        "total": total,
    }


@router.get("/api/files")
def list_all_files(
    request: Request,
    q: str | None = Query(None, max_length=200),
    kind: str | None = Query(None, pattern="^(image|document|archive|audio|video|other)$"),
    role: str | None = Query(None, pattern="^(generated|original)$"),
    sort: str = Query("newest", pattern="^(newest|largest)$"),
    cursor: str | None = None,
    limit: int = Query(40, ge=1, le=100),
    _: Principal = Depends(require_user),
    db: Session = DB,
):
    """全部文件 / All files: every conversation's current attachments, newest or largest first, each with where it came from.
    Web user only (tokens list files per conversation, within their scope)."""
    rows, nxt, total = conv.list_files(db, None, query=q, kind=kind, role=role, sort=sort, limit=limit, cursor=cursor)
    states = idx_svc.states_for(db, settings_of(request), [a for a, _, _ in rows])
    titles = dict(db.execute(select(Conversation.id, Conversation.title)
                             .where(Conversation.id.in_({a.conversation_id for a, _, _ in rows}))).all())
    return {
        "items": [{**conv.attachment_dict(a), "message_seq": seq, "kind": k, "content_index": states[a.id],
                   "conversation_title": titles.get(a.conversation_id)} for a, seq, k in rows],
        "next_cursor": nxt,
        "total": total,
    }


# ----------------------------------------------------------- content index


@router.get("/api/conversations/{conversation_id}/content-index")
def content_index_status(conversation_id: str, request: Request, _: Principal = Depends(require_user),
                         db: Session = DB):
    """Progress and per-state counts of the conversation's content index (docs/content-index.md)."""
    return idx_svc.summary(db, settings_of(request), conversation_id)


class IndexIn(BaseModel):
    attachment_ids: list[str] | None = None  # None: every file that needs work (建立内容索引 / 更新索引)


@router.post("/api/conversations/{conversation_id}/content-index")
def content_index_start(conversation_id: str, request: Request, body: IndexIn | None = None,
                        _: Principal = Depends(require_user), db: Session = DB):
    """Start extracting text / OCR (web user only; tokens cannot start indexing). Files already
    queued or running are not queued again."""
    ids = idx_svc.check_ids(body.attachment_ids if body else None)
    return idx_svc.request_index(db, settings_of(request), conversation_id, ids)


@router.post("/api/conversations/{conversation_id}/content-index/cancel")
def content_index_cancel(conversation_id: str, request: Request, _: Principal = Depends(require_user),
                         db: Session = DB):
    return idx_svc.cancel(db, settings_of(request), conversation_id)


# ------------------------------------------------------------------ search


@router.get("/api/search")
def search(
    request: Request,
    q: str = Query(..., max_length=search_svc.MAX_QUERY_CHARS),
    conversation_id: str | None = Query(None, max_length=40),
    types: str | None = Query(None, max_length=100,
                              description="comma-separated: conversation,description,message,attachment,content"),
    date_from: str | None = Query(None, max_length=40),
    date_to: str | None = Query(None, max_length=40),
    include_archived: bool = False,
    adopted_only: bool = False,
    current_only: bool = False,
    cursor: str | None = Query(None, max_length=500),
    limit: int = Query(search_svc.DEFAULT_LIMIT, ge=1, le=search_svc.MAX_LIMIT),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Titles, descriptions, message text, attachment filenames and indexed file contents the caller may
    read (docs/search.md)."""
    req = search_svc.SearchRequest(
        query=q, conversation_id=conversation_id or None, adopted_only=adopted_only, current_only=current_only,
        types=[t for t in (types or "").split(",") if t] or None,
        date_from=date_from, date_to=date_to, include_archived=include_archived, cursor=cursor, limit=limit,
    )
    if (adopted_only or current_only) and p.kind != "user":
        raise HTTPException(403, "Adoption history requires a workspace member")
    r = visible_search(db, p, req, settings_of(request).public_base_url)
    if p.kind == "user" and not current_only:
        from ..services.conclusions import annotate
        annotate(db, r["items"])
    for item in r["items"]:
        item["excerpt_parts"] = search_svc.excerpt_parts(item["excerpt"], r["terms"])
    return r


# ---------------------------------------------------------------- uploads


@router.post("/api/conversations/{conversation_id}/uploads", status_code=201)
async def upload(conversation_id: str, request: Request, filename: str = Query(..., max_length=2000),
                 _: Principal = Depends(require_user)):
    """Raw-body streaming upload (body = file bytes). Creates an unsent ("staged") attachment."""
    settings = settings_of(request)
    store = store_of(request)
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > settings.max_upload_bytes:
        raise HTTPException(status_code=413, detail=f"file exceeds the upload limit of {settings.max_upload_bytes} bytes")

    def precheck() -> None:
        with session_scope() as db:
            conv.get_conversation(db, conversation_id)
            if declared and declared.isdigit():
                att_svc.check_quota(db, settings, int(declared))

    await run_in_threadpool(precheck)
    writer = await run_in_threadpool(store.writer, settings.max_upload_bytes)
    buf = bytearray()
    try:
        async for chunk in request.stream():
            buf += chunk
            if len(buf) >= 1024 * 1024:
                await run_in_threadpool(writer.write, bytes(buf))
                buf.clear()
        if buf:
            await run_in_threadpool(writer.write, bytes(buf))
    except BlobTooLarge:
        writer.abort()
        raise HTTPException(status_code=413, detail=f"file exceeds the upload limit of {settings.max_upload_bytes} bytes")
    except ClientDisconnect:
        writer.abort()
        log.info("upload aborted by client; partial data removed")
        return Response(status_code=499)
    except BaseException:
        writer.abort()
        raise
    if declared and declared.isdigit() and int(declared) != writer.size:
        writer.abort()
        raise HTTPException(status_code=400, detail="upload incomplete (size differs from Content-Length)")

    def finalize() -> dict:
        with session_scope() as db:
            a = att_svc.finalize_upload(
                db, settings, store, writer, conversation_id=conversation_id, original_name=unquote(filename),
                reported_mime=request.headers.get("content-type"),
            )
            return conv.attachment_dict(a)

    return await run_in_threadpool(finalize)


@router.delete("/api/uploads/{attachment_id}")
def delete_upload(attachment_id: str, request: Request, _: Principal = Depends(require_user), db: Session = DB):
    att_svc.delete_staged_attachment(db, settings_of(request), store_of(request), attachment_id)
    return {"ok": True}


# ------------------------------------------------------------ attachments


def _attachment(db: Session, p: Principal, attachment_id: str, *, bound_only: bool) -> Attachment:
    a = visible_attachment(db, p, attachment_id, bound_only=bound_only)
    request_trace.attachment(a.id)
    return a


@router.get("/api/attachments/{attachment_id}")
def get_attachment(attachment_id: str, p: Principal = Depends(require_reader), db: Session = DB):
    return conv.attachment_dict(_attachment(db, p, attachment_id, bound_only=p.kind == "token"))


@router.delete("/api/attachments/{attachment_id}")
def delete_attachment(attachment_id: str, p: Principal = Depends(require_user), db: Session = DB):
    """Delete one attachment; the rest of its message stays (author or space owner/admin)."""
    return del_svc.delete_attachment(db, attachment_id, actor_user_id=p.user_id, can_moderate=p.can_manage_space)


@router.get("/api/attachments/{attachment_id}/content")
def attachment_content(attachment_id: str, request: Request, inline: bool = False,
                       p: Principal = Depends(require_reader), db: Session = DB):
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    return attachment_response(store_of(request), a, inline=inline, request=request)


TEXT_READ_DEFAULT = 512 * 1024
TEXT_READ_MAX = 2 * 1024 * 1024


@router.get("/api/attachments/{attachment_id}/text")
def attachment_text(attachment_id: str, request: Request, max_bytes: int = Query(TEXT_READ_DEFAULT, ge=1, le=TEXT_READ_MAX),
                    p: Principal = Depends(require_reader), db: Session = DB):
    """The first `max_bytes` of a file, for the text viewer: the original bytes, never converted (the viewer
    decodes them with the encoding the user picks), read no further than that. Refused (415, code not_text)
    when the file is not meant as text or its bytes are binary. Same access as the original file."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.readable_as_text(a):
        return JSONResponse({"detail": "this file is not shown as text", "code": "not_text"}, status_code=415)
    try:
        data = store_of(request).read_head(a.storage_key, max_bytes)
    except BlobMissing as exc:
        request_trace.fail("read_head", "object_missing", exc)
        raise HTTPException(status_code=410, detail="original file is missing from storage") from None
    except OSError as exc:
        request_trace.fail("read_head", "storage_error", exc)
        raise HTTPException(status_code=503, detail="storage temporarily unavailable") from None
    if att_svc.looks_binary(data[:8192]):
        return JSONResponse({"detail": "the file's bytes are not text", "code": "not_text"}, status_code=415)
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers.update({"Cache-Control": "private, no-cache", "X-Content-SHA256": a.sha256,
                    "X-Total-Bytes": str(a.size_bytes), "X-Truncated": "1" if a.size_bytes > len(data) else "0"})
    return Response(content=data, media_type="application/octet-stream", headers=headers)


@router.get("/api/attachments/{attachment_id}/thumbnail")
def attachment_thumbnail(attachment_id: str, request: Request, p: Principal = Depends(require_reader),
                         db: Session = DB):
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if att_svc.is_svg(a):
        path = _svg_preview(request, db, a)[0]
    else:
        path = att_svc.ensure_thumbnail(settings_of(request), store_of(request), a)
    if path is None:
        raise HTTPException(status_code=404, detail="no preview available")
    headers = dict(CONTENT_SECURITY_HEADERS)
    # Revalidate on every use, so a deleted attachment's preview is not served from browser cache.
    headers["Cache-Control"] = "private, no-cache"
    return FileResponse(path, media_type="image/webp", headers=headers)


def _svg_preview(request: Request, db: Session, a) -> tuple:  # noqa: ANN001
    """Derived (thumbnail, view) of an SVG; records the outcome so a broken file is not re-rendered."""
    if a.preview_status == "failed":
        raise HTTPException(status_code=422, detail="这个 SVG 无法生成预览，可以下载原文件查看 / no preview for this SVG")
    try:
        thumb, view, size = att_svc.ensure_svg_preview(settings_of(request), store_of(request), a)
    except att_svc.PreviewFailed as e:
        a.preview_status = "failed"
        db.commit()
        raise HTTPException(status_code=422, detail=f"无法生成预览：{e}（原文件可以下载）") from None
    if size is not None and (a.preview_status != "ready" or not a.image_width):
        a.preview_status, (a.image_width, a.image_height) = "ready", size
        db.commit()
    return thumb, view


@router.get("/api/attachments/{attachment_id}/view")
def attachment_view(attachment_id: str, request: Request, p: Principal = Depends(require_reader),
                    db: Session = DB):
    """The large in-app preview: the original for safe raster formats (GIF animates), video/audio, or the
    rasterized, re-encoded image for SVG. Never the SVG markup itself."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if conv.is_inline_image(a) or conv.is_inline_video(a) or conv.is_inline_audio(a):
        # Supported videos and audio stream from the original (range requests, so seeking works); every
        # request is authorized like a download, so deletion or revocation stops playback.
        return attachment_response(store_of(request), a, inline=True, request=request)
    if not att_svc.is_svg(a):
        raise HTTPException(status_code=404, detail="no preview available")
    view = _svg_preview(request, db, a)[1]
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Cache-Control"] = "private, no-cache"
    return FileResponse(view, media_type="image/webp", headers=headers)


def _pdf_error(e: att_svc.PreviewFailed) -> HTTPException:
    if e.code == "not_pdf":
        return HTTPException(status_code=415, detail="这个文件不是 PDF 文档 / this file is not a PDF document")
    if e.code == "encrypted":
        return HTTPException(status_code=422, detail="PDF 有密码保护，无法在线预览，请下载原文件查看 / PDF is password-protected; download the original file to view")
    if e.code == "missing":
        request_trace.fail("materialize", "object_missing")
        return HTTPException(status_code=410, detail="原文件已不在存储中 / original file is missing from storage")
    if e.code == "range":
        return HTTPException(status_code=404, detail="页码超出范围 / page out of range")
    if e.code in ("busy", "timeout"):
        if isinstance(e.__context__, OSError):
            request_trace.fail("pdf_io", "storage_error", e.__context__)
        else:
            request_trace.fail("pdf_render", e.code)
        return HTTPException(status_code=503, detail="预览渲染较忙或超时，请稍后重试 / preview rendering timed out or busy; retry shortly")
    return HTTPException(status_code=422, detail="无法预览此 PDF，请下载原文件查看 / cannot render this PDF; download the original file")


@router.get("/api/attachments/{attachment_id}/pdf")
async def attachment_pdf_info(attachment_id: str, request: Request, p: Principal = Depends(require_reader),
                              db: Session = DB):
    """Page count of a PDF attachment, for the in-app page-by-page viewer."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    try:
        return await run_in_threadpool(att_svc.ensure_pdf_info, settings_of(request), store_of(request), a)
    except att_svc.PreviewFailed as e:
        raise _pdf_error(e) from None


@router.get("/api/attachments/{attachment_id}/pdf/pages/{page}")
async def attachment_pdf_page(
    attachment_id: str,
    page: str,
    request: Request,
    dpi: int = Query(150, ge=72, le=240),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Rasterized WebP image of one PDF page (1-based). Never serves raw PDF scripts or forms."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not page.isdigit() or not (1 <= int(page) <= 5000):
        raise conv.Invalid("页码无效 / invalid page number")
    page_num = int(page)
    try:
        path = await run_in_threadpool(att_svc.ensure_pdf_page, settings_of(request), store_of(request), a, page_num, dpi)
    except att_svc.PreviewFailed as e:
        raise _pdf_error(e) from None
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Cache-Control"] = "private, no-cache"
    return FileResponse(path, media_type="image/webp", headers=headers)


def _with_materialized_blob(store, storage_key: str, fn, *args):  # noqa: ANN001
    try:
        with store.materialize(storage_key) as blob:
            return fn(blob, *args)
    except BlobMissing as exc:
        request_trace.fail("materialize", "object_missing", exc)
        raise HTTPException(status_code=410, detail="原文件已不在存储中 / original file is missing from storage") from None
    except OSError as exc:
        request_trace.fail("materialize", "storage_error", exc)
        raise HTTPException(status_code=503, detail="存储服务暂时不可用 / storage temporarily unavailable") from None


@router.get("/api/attachments/{attachment_id}/office")
async def attachment_office_preview(
    attachment_id: str,
    request: Request,
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Structured read-only preview for .pptx (slides + notes), .docx (paragraphs), and .xlsx (sheets/rows)."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    kind = conv.office_preview_kind(a)
    if not kind:
        raise HTTPException(status_code=415, detail="这个文件不是受支持的 Office 文档 / this file is not a supported Office document")
    return await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, office_svc.extract_office_preview, kind)


@router.get("/api/attachments/{attachment_id}/archive")
async def attachment_archive_entries(
    attachment_id: str,
    request: Request,
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """List entries inside a .zip attachment without extracting anything to disk."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")
    return await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, zip_svc.list_zip_entries)


@router.get("/api/attachments/{attachment_id}/archive/entry")
async def attachment_archive_entry(
    attachment_id: str,
    request: Request,
    path: str = Query(..., min_length=1, max_length=1000),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Stream up to 256 KB of a plain-text member or extracted Office (.pptx/.docx/.xlsx) text inside a .zip."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")
    return await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, zip_svc.read_zip_member_text, path)


@router.get("/api/attachments/{attachment_id}/archive/raw")
async def attachment_archive_raw_image(
    attachment_id: str,
    request: Request,
    path: str = Query(..., min_length=1, max_length=1000),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Serve a magic-byte-verified raster image member (.png/.jpg/.webp/.gif/.bmp/.avif) from inside a .zip."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")
    data, mime = await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, zip_svc.read_zip_member_image, path)
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Cache-Control"] = "private, max-age=300"
    return Response(content=data, media_type=mime, headers=headers)


@router.get("/api/attachments/{attachment_id}/archive/pdf")
async def attachment_archive_pdf_info(
    attachment_id: str,
    request: Request,
    path: str = Query(..., min_length=1, max_length=1000),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Return page count for a .pdf member inside a .zip without extracting to disk."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")
    return await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, zip_svc.read_zip_member_pdf_info, path)


@router.get("/api/attachments/{attachment_id}/archive/pdf/pages/{page}")
async def attachment_archive_pdf_page(
    attachment_id: str,
    page: str,
    request: Request,
    path: str = Query(..., min_length=1, max_length=1000),
    dpi: int = Query(140, ge=72, le=200),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Rasterize one 1-based page of a .pdf member inside a .zip as WebP (zero disk writes)."""
    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")
    if not page.isdigit() or not (1 <= int(page) <= 5000):
        raise conv.Invalid("页码无效 / invalid page number")
    webp = await run_in_threadpool(_with_materialized_blob, store_of(request), a.storage_key, zip_svc.render_zip_member_pdf_page, path, int(page), dpi)
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Cache-Control"] = "private, max-age=300"
    return Response(content=webp, media_type="image/webp", headers=headers)


@router.get("/api/attachments/{attachment_id}/archive/download")
async def attachment_archive_download(
    attachment_id: str,
    request: Request,
    path: str = Query(..., min_length=1, max_length=1000),
    p: Principal = Depends(require_reader),
    db: Session = DB,
):
    """Stream-download a single non-encrypted file directly from a .zip without extracting to disk."""
    import contextlib

    a = _attachment(db, p, attachment_id, bound_only=p.kind == "token")
    if not conv.is_previewable_zip(a):
        raise HTTPException(status_code=415, detail="这个文件不是 ZIP 压缩包 / this file is not a ZIP archive")

    def _open_zip_stream():
        stack = contextlib.ExitStack()
        try:
            blob = stack.enter_context(store_of(request).materialize(a.storage_key))
            filename, size_bytes, inner_chunks = zip_svc.prepare_zip_member_download(blob, path)
        except BlobMissing as exc:
            request_trace.fail("archive_open", "object_missing", exc)
            stack.close()
            raise HTTPException(status_code=410, detail="原文件已不在存储中 / original file is missing from storage") from None
        except OSError as exc:
            request_trace.fail("archive_open", "storage_error", exc)
            stack.close()
            raise HTTPException(status_code=503, detail="存储服务暂时不可用 / storage temporarily unavailable") from None
        except BaseException:
            stack.close()
            raise

        def _guarded_chunks():
            try:
                yield from inner_chunks
            finally:
                stack.close()

        return filename, size_bytes, _guarded_chunks()

    filename, size_bytes, chunks = await run_in_threadpool(_open_zip_stream)
    headers = dict(CONTENT_SECURITY_HEADERS)
    headers["Content-Disposition"] = content_disposition("attachment", filename)
    headers["Content-Length"] = str(size_bytes)
    headers["Cache-Control"] = "private, no-store"
    return StreamingResponse(chunks, media_type="application/octet-stream", headers=headers)


def _sse_session_live(user_id: int | None, session_id: str | None, space_id: int | None = None) -> bool:
    if user_id is None:
        return False
    from .. import clock
    from ..db import control_session
    from ..models import Space, SpaceMember, User, WebSession

    with control_session() as db:
        u = db.get(User, user_id)
        if u is None or u.status != "active" or u.disabled_at is not None:
            return False
        if session_id:
            s = db.get(WebSession, session_id)
            if s is None or s.revoked_at is not None or s.expires_at <= clock.now():
                return False
        if space_id is not None:
            sp = db.get(Space, space_id)
            if sp is None or sp.status != "active":
                return False
            mem = db.scalar(
                select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.user_id == user_id)
            )
            if mem is None:
                return False
    return True


@router.get("/api/events")
async def event_stream(request: Request, p: Principal = Depends(require_user)):
    """Lightweight Server-Sent Events stream for real-time cross-device & agent updates.
    Sends only tiny resource IDs/kinds (never message text or credentials) and flushes immediately."""
    assert p.user_id is not None
    uid = p.user_id
    sid = p.session_id
    space_id = p.space_id
    hub = request.app.state.events
    loop = asyncio.get_running_loop()
    q = hub.subscribe(uid, loop, space_id=space_id)

    async def gen():
        try:
            yield ": connected\n\n"
            while True:
                if await request.is_disconnected():
                    break
                try:
                    payload = await asyncio.wait_for(q.get(), timeout=25.0)
                    if not payload:
                        break
                    if not await run_in_threadpool(_sse_session_live, uid, sid, space_id):
                        break
                    yield f"event: change\ndata: {payload}\n\n"
                except asyncio.TimeoutError:
                    if not await run_in_threadpool(_sse_session_live, uid, sid, space_id):
                        break
                    yield ": ping\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            hub.unsubscribe(uid, q, space_id=space_id)

    return StreamingResponse(
        gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-store",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@router.get("/api/attachments/{attachment_id}/revisions")
def attachment_revisions(attachment_id: str, p: Principal = Depends(require_reader), db: Session = DB):
    return rev_svc.family(db, p, attachment_id)


class ReturnRevisionIn(BaseModel):
    attachment_id: str = Field(min_length=1, max_length=40)
    revises_attachment_id: str = Field(min_length=1, max_length=40)
    client_message_id: str = Field(min_length=8, max_length=100)


@router.post("/api/conversations/{conversation_id}/revisions", status_code=201)
def return_revision(conversation_id: str, body: ReturnRevisionIn, request: Request,
                    p: Principal = Depends(require_user), db: Session = DB):
    """Publish one staged file and its explicit parent as a single retriable write."""
    message, created = rev_svc.return_copy(
        db, p, settings_of(request), conversation_id, body.attachment_id, body.revises_attachment_id,
        body.client_message_id)
    return JSONResponse({"message_id": message.id, "attachment_id": body.attachment_id,
                         "revises_attachment_id": body.revises_attachment_id}, status_code=201 if created else 200)


class RevisionLinkIn(BaseModel):
    revises_attachment_id: str | None = Field(default=None, max_length=40)
    note: str | None = Field(default=None, max_length=rev_svc.MAX_NOTE)


@router.put("/api/attachments/{attachment_id}/revision")
def link_revision(attachment_id: str, body: RevisionLinkIn, p: Principal = Depends(require_user),
                  db: Session = DB):
    """Web admin: declare that an existing file revises another file of the same conversation (or
    remove that link). Nothing is linked automatically."""
    rev_svc.link(db, attachment_id, body.revises_attachment_id, body.note)
    return rev_svc.family(db, p, attachment_id)


class UrlIn(BaseModel):
    ttl_seconds: int | None = None


@router.post("/api/attachments/{attachment_id}/download-url")
def attachment_download_url(attachment_id: str, request: Request, body: UrlIn | None = None,
                            p: Principal = Depends(require_reader), db: Session = DB):
    a = _attachment(db, p, attachment_id, bound_only=True)
    return issue_download(db, settings_of(request), p, "attachment", a.id, f"/api/attachments/{a.id}/content",
                          ttl_seconds=body.ttl_seconds if body else None)
