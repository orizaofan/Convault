"""Exports, capability downloads (/dl) and MCP token management."""

from __future__ import annotations

from ..security import token_permissions

from datetime import timedelta
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from .. import clock, request_trace
from ..db import DB
from ..models import (
    ExecutorStatus,
    ApiToken,
    Attachment,
    Conversation,
    Export,
    StagedObject,
    StewardRun,
    WorkRun,
)
from ..security import (
    create_api_token,
    lock_token,
    resolve_download_grant,
    revoke_api_token,
    explicit_conversation_ids,
    remove_token_conversation,
    set_token_conversations,
    token_reaches,
)
from ..security.auth import Principal, require_reader, require_space_owner, require_user
from ..security.permissions import CREATE_CONVERSATIONS, EXECUTE_WORK, EXPORT, READ, READ_EXPORT, WRITE
from ..security.permissions import may_start_empty, normalize as normalize_permissions
from ..services import capacity as cap_svc
from ..services import conversations as conv_svc
from ..services import exports as exp_svc
from ..services import webhooks as wh_svc
from ..services import handoff
from ..services.access import grant_token_allows, visible_conversation, visible_export
from ..services.conversations import Invalid, NotFound, get_conversation, iso
from ..services.downloads import issue_download
from ..staging.service import ref_for
from .common import (
    attachment_response,
    file_download,
    settings_of,
    staging_of,
    store_of,
    stream_download,
)

router = APIRouter()


def export_filename(e: Export) -> str:
    return f"{exp_svc.safe_component(e.conversation_title, 80)}_{e.id}.zip"


def export_payload(db: Session, request: Request, e: Export, p: Principal, ttl: int | None = None) -> dict:
    data = exp_svc.export_dict(e)
    if e.status == "ready":
        data["download"] = {
            **issue_download(db, settings_of(request), p, "export", e.id, f"/api/exports/{e.id}/archive", ttl_seconds=ttl),
            "filename": export_filename(e),
            "size_bytes": e.archive_bytes,
            "sha256": e.archive_sha256,
        }
    return data


class ExportIn(BaseModel):
    reuse_existing: bool = True


@router.post("/api/conversations/{conversation_id}/exports", status_code=202)
def create_export(conversation_id: str, request: Request, body: ExportIn | None = None,
                  p: Principal = Depends(require_reader), db: Session = DB):
    visible_conversation(db, p, conversation_id, need=EXPORT)
    e, reused = exp_svc.create_export(db, settings_of(request), conversation_id, via=p.via, token_id=p.token_id,
                                      reuse=body.reuse_existing if body else True)
    return {**export_payload(db, request, e, p), "reused_existing": reused}


@router.get("/api/conversations/{conversation_id}/exports")
def list_exports(conversation_id: str, p: Principal = Depends(require_reader), db: Session = DB):
    visible_conversation(db, p, conversation_id, need=EXPORT)
    rows = db.scalars(select(Export).where(Export.conversation_id == conversation_id).order_by(Export.created_at.desc()).limit(20))
    return {"items": [exp_svc.export_dict(e) for e in rows]}


@router.get("/api/exports/{export_id}")
def get_export(export_id: str, request: Request, p: Principal = Depends(require_reader), db: Session = DB):
    return export_payload(db, request, visible_export(db, p, export_id), p)


@router.get("/api/exports/{export_id}/archive")
def export_archive(export_id: str, request: Request, p: Principal = Depends(require_reader), db: Session = DB):
    e = visible_export(db, p, export_id)
    if e.status != "ready":
        raise HTTPException(status_code=409, detail=f"export is not ready (status={e.status})")
    return file_download(exp_svc.archive_path(settings_of(request), e.id), export_filename(e), e.archive_sha256)


# ------------------------------------------------------ capability downloads


@router.api_route("/dl/{token}", methods=["GET", "HEAD", "OPTIONS"])
@router.api_route("/dl/{token}/{filename}", methods=["GET", "HEAD", "OPTIONS"])
def capability_download(token: str, request: Request, filename: str | None = None, db: Session = DB):
    del filename  # URL suffix is for desktop URI handlers (e.g. ms-word:ofv|u|.../report.docx); headers use stored name.
    if request.method == "OPTIONS":
        return Response(status_code=200, headers={"Allow": "GET, HEAD, OPTIONS"})
    g = resolve_download_grant(db, token)
    if g is None:
        raise HTTPException(status_code=401, detail="download link is invalid, revoked or expired; request a fresh one")

    def in_scope(conversation_id: str) -> None:
        # A token's link follows the token's current scope: removing the conversation kills it.
        need = EXPORT if g.scope_kind == "export" else READ
        if g.issued_to_token_id is not None and not grant_token_allows(db, g.issued_to_token_id, conversation_id, need):
            raise HTTPException(status_code=401, detail="download link is invalid, revoked or expired; request a fresh one")

    if g.scope_kind == "attachment":
        a = db.get(Attachment, g.scope_id)
        if a is not None:
            in_scope(a.conversation_id)
        db.commit()
        if a is None or a.status != "bound":
            raise HTTPException(status_code=404, detail="attachment not found")
        return attachment_response(store_of(request), a, request=request)
    if g.scope_kind == "export":
        e = db.get(Export, g.scope_id)
        if e is not None:
            in_scope(e.conversation_id)
        db.commit()
        if e is None or e.status != "ready":
            request_trace.fail("export_download", "export_not_ready")
            raise HTTPException(status_code=410, detail="export is no longer available; prepare a new export")
        return file_download(exp_svc.archive_path(settings_of(request), e.id), export_filename(e), e.archive_sha256)
    db.commit()
    if g.scope_kind == "staged":
        from ..db import get_current_tenant

        ctx = get_current_tenant()
        o = db.get(StagedObject, g.scope_id)
        if o is None or o.state != "active" or o.expires_at <= clock.now():
            request_trace.fail("staged_download", "copy_unavailable")
            raise HTTPException(status_code=410, detail="staged copy is no longer available")
        if o.space_id is not None:
            if ctx is None or o.space_id != ctx.space_id:
                raise HTTPException(status_code=401, detail="download link is invalid, revoked or expired; request a fresh one")
        elif o.user_id is not None and (ctx is None or ctx.space_id is not None or o.user_id != ctx.user_id):
            raise HTTPException(status_code=401, detail="download link is invalid, revoked or expired; request a fresh one")
        p = staging_of(request).get(o.provider)
        return stream_download(p.open_stream(ref_for(o)), o.object_name, o.size_bytes, o.sha256)
    raise HTTPException(status_code=400, detail="unknown grant scope")


# ----------------------------------------------------------------- tokens


def token_dict(db: Session, t: ApiToken, facts: dict | None = None) -> dict:
    from ..security.permissions import in_shared_space
    shared = in_shared_space()
    wide = shared and not t.legacy_space_scope
    f = (facts if facts is not None else _activity(db, [t.id]))[t.id]
    effective = token_permissions(db, t)
    ids = explicit_conversation_ids(db, t)  # a broad token's other conversations are "all but private"
    convs = []
    if ids:
        convs = [
            {"id": c.id, "title": c.title, "archived": c.archived_at is not None}
            for c in db.scalars(select(Conversation).where(Conversation.id.in_(ids), Conversation.deleted_at.is_(None))
                                .order_by(Conversation.title))
        ]
    return {
        "id": t.id,
        "name": t.name,
        "prefix": t.token_prefix,
        "scopes": sorted(effective) if shared else t.scopes,
        # read / export / create_conversations / append_messages / upload_attachments
        "permissions": sorted(effective) if shared else list(t.scopes or []),
        "space_wide": wide,
        "legacy_space_scope": t.legacy_space_scope,
        "organization_agent": t.token_prefix == "org-agent",
        "recorder": bool(set(effective if shared else t.scopes or []) & set(WRITE)),
        # Legacy tokens predate conversation scopes and can read every conversation.
        "all_conversations": t.all_conversations and not wide,
        "legacy": t.all_conversations and not wide,
        "conversations": convs,
        # Every conversation not marked private, plus `conversations` (explicit, the only way into a private one).
        "all_but_private": t.all_but_private and not wide,
        # A participant credential issued by accepting this collaboration invitation (not an owner-made token).
        "invitation_id": t.invitation_id,
        "scope_updated_at": iso(t.scope_updated_at),
        "created_at": iso(t.created_at),
        "last_used_at": iso(t.last_used_at),
        "last_mcp_success_at": iso(f.get("last_mcp")),
        "expires_at": iso(t.expires_at),
        "revoked_at": iso(t.revoked_at),
        "active": bool(effective),
        # What an executor's runtime last reported about its machine (services/capacity.py).
        "executor_status": cap_svc.status_dict(f["status"]) if EXECUTE_WORK in effective else None,
        # When it last checked in as an executor (null: never). Ordinary requests do not count.
        "last_check_in_at": iso(f["status"].reported_at) if f["status"] else None,
        # Attempts it holds right now with a live lease: task runs and a Steward pass.
        "running": f["running"],
        # When it last claimed a task (any outcome; null: never). A past claim says nothing about now.
        "last_claim_at": iso(f["last_claim"]),
        # Optional outbound wake-up webhook (Grok Bot Standard Webhooks / Bearer / custom header).
        "webhook": ({**wh_svc.webhook_view(t), "configured": wh_svc.has_connection(db, t)}
                    if t.token_prefix == "org-agent" else wh_svc.webhook_view(t)),
    }


def _activity(db: Session, ids: list[str]) -> dict[str, dict]:
    """Recorded activity for these tokens, a fixed number of queries however many there are: the
    executor status row, attempts holding a live lease, and the last task claim."""
    now = clock.now()
    out = {i: {"status": None, "running": {"work": 0, "steward": False}, "last_claim": None} for i in ids}
    from ..models import ToolTrace
    # A bearer request alone does not establish a working MCP integration.
    successes = (select(ToolTrace.token_id, func.max(ToolTrace.created_at))
                 .where(ToolTrace.token_id.in_(ids), ToolTrace.source == "mcp", ToolTrace.ok.is_(True))
                 .group_by(ToolTrace.token_id))
    for tid, at in db.execute(successes):
        out[tid]["last_mcp"] = at
    for row in db.scalars(select(ExecutorStatus).where(ExecutorStatus.token_id.in_(ids))):
        out[row.token_id]["status"] = row
    for m, key in ((WorkRun, "work"), (StewardRun, "steward")):
        live = (select(m.executor_token_id, func.count()).where(m.executor_token_id.in_(ids), m.status == "active",
                                                                m.lease_expires_at > now).group_by(m.executor_token_id))
        for tid, n in db.execute(live):
            out[tid]["running"][key] = n if key == "work" else n > 0
    claims = (select(WorkRun.executor_token_id, func.max(WorkRun.claimed_at))
              .where(WorkRun.executor_token_id.in_(ids)).group_by(WorkRun.executor_token_id))
    for tid, at in db.execute(claims):
        out[tid]["last_claim"] = at
    return out


@router.get("/api/tokens")
def list_tokens(_: Principal = Depends(require_user), db: Session = DB):
    tokens = list(db.scalars(select(ApiToken).order_by(ApiToken.created_at.desc())))
    facts = _activity(db, [t.id for t in tokens])
    return {"items": [token_dict(db, t, facts) for t in tokens]}


DEFAULT_TOKEN_DAYS = 30
MAX_TOKEN_DAYS = 365


def _existing_conversations(db: Session, ids: list[str], *, may_be_empty: bool = False) -> list[str]:
    ids = list(dict.fromkeys(ids))
    if not ids and not may_be_empty:
        raise Invalid("请至少选择一个会话（或允许令牌创建会话）/ select at least one conversation")
    found = set(db.scalars(select(Conversation.id).where(Conversation.id.in_(ids), Conversation.deleted_at.is_(None))))
    missing = [i for i in ids if i not in found]
    if missing:
        raise Invalid(f"conversation(s) not found: {', '.join(missing[:5])}")
    return ids


class TokenIn(BaseModel, extra="forbid"):
    name: str = Field(min_length=1, max_length=200)
    # Personal tokens must supply their scope. Shared-space tokens omit it and use the fixed role.
    conversation_ids: list[str] = Field(default_factory=list, max_length=1000)
    expires_in_days: int = Field(default=DEFAULT_TOKEN_DAYS, ge=1, le=MAX_TOKEN_DAYS)
    permissions: list[str] = Field(default_factory=lambda: list(READ_EXPORT), max_length=10)
    # "all_but_private": every conversation not marked private (the web form's default); "selected":
    # only conversation_ids. The API default stays "selected" so existing scripts keep their meaning.
    scope: Literal["selected", "all_but_private"] = "selected"


@router.post("/api/tokens", status_code=201)
def create_token(body: TokenIn, _: Principal = Depends(require_space_owner), db: Session = DB):
    from ..security.permissions import SHARED_SPACE_PERMISSIONS
    if _.space_id is not None:
        from ..security.permissions import validate_shared_request
        validate_shared_request(body.permissions if "permissions" in body.model_fields_set else None,
                                scoped=bool(body.model_fields_set & {"conversation_ids", "scope"}))
    if _.space_id is None and "conversation_ids" not in body.model_fields_set:
        raise HTTPException(status_code=422, detail="conversation_ids is required for personal tokens")
    try:
        perms = list(SHARED_SPACE_PERMISSIONS) if _.space_id is not None else normalize_permissions(body.permissions)
    except ValueError as e:
        raise Invalid(str(e)) from e
    broad = _.space_id is None and body.scope == "all_but_private"
    ids = [] if _.space_id is not None else _existing_conversations(db, body.conversation_ids, may_be_empty=broad or may_start_empty(perms))
    exp = clock.now() + timedelta(days=body.expires_in_days)
    t, raw = create_api_token(db, body.name.strip(), exp, conversation_ids=ids, permissions=perms, all_but_private=broad)
    return {**token_dict(db, t), "token": raw, "note": "This token is shown only once. Store it in your agent's MCP config."}


class TokenScopeIn(BaseModel):
    conversation_ids: list[str] = Field(max_length=1000)
    # The list the editor started from. When given, only the editor's own additions and removals
    # are applied, so grants made meanwhile (agent panel, other tab, Recorder) are not overwritten.
    base_conversation_ids: list[str] | None = Field(default=None, max_length=1000)


@router.put("/api/tokens/{token_id}/conversations")
def set_token_scope(token_id: str, body: TokenScopeIn, _: Principal = Depends(require_space_owner), db: Session = DB):
    """Replace a scoped token's conversations; applies to the token's very next request and its links."""
    _personal_token_settings(_)
    t = lock_token(db, token_id)
    if t is None or t.revoked_at is not None:
        raise NotFound("token not found or revoked")
    if t.all_conversations:
        raise Invalid("旧版全权限令牌不能直接修改范围，请创建限定会话的替代令牌后再吊销它 / "
                      "legacy all-conversations tokens are not converted; create a scoped replacement")
    may_be_empty = may_start_empty(t.scopes) or t.all_but_private or body.base_conversation_ids is not None
    ids = _existing_conversations(db, body.conversation_ids, may_be_empty=may_be_empty)
    try:
        set_token_conversations(db, t, ids, base_ids=body.base_conversation_ids)
    except ValueError as e:
        raise Invalid("请至少保留一个会话（或允许令牌创建会话）/ " + str(e)) from e
    return token_dict(db, t)


class ExpiryIn(BaseModel):
    expires_in_days: int = Field(ge=1, le=MAX_TOKEN_DAYS)


@router.put("/api/tokens/{token_id}/expiry")
def set_token_expiry(token_id: str, body: ExpiryIn, _: Principal = Depends(require_space_owner), db: Session = DB):
    """Set an active token's expiry to `expires_in_days` from now (shorter or longer). A revoked or expired
    token is not revived; there is no "never". Links it issued never outlive it (checked when used)."""
    t = lock_token(db, token_id)
    if t is None:
        raise NotFound("token not found")
    if t.token_prefix == "org-agent":
        raise Invalid("组织共享智能体的有效期随原令牌变化，请在项目设置中管理授权 / Manage this agent in project settings")
    if t.revoked_at is not None or (t.expires_at is not None and t.expires_at <= clock.now()):
        raise Invalid("已吊销或已过期的令牌不能修改有效期，也不会因此恢复 / a revoked or expired token cannot be edited")
    t.expires_at = clock.now() + timedelta(days=body.expires_in_days)
    db.flush()
    return token_dict(db, t)


class ScopeModeIn(BaseModel):
    all_but_private: bool


@router.put("/api/tokens/{token_id}/scope-mode")
def set_scope_mode(token_id: str, body: ScopeModeIn, _: Principal = Depends(require_space_owner), db: Session = DB):
    """Switch a scoped token between "all but private" and "only the selected conversations". Its explicit
    grants, permissions, expiry and secret stay; the next request uses the new scope."""
    _personal_token_settings(_)
    t = lock_token(db, token_id)
    if t is None:
        raise NotFound("token not found")
    if t.revoked_at is not None or (t.expires_at is not None and t.expires_at <= clock.now()):
        raise Invalid("已吊销或已过期的令牌不能修改 / a revoked or expired token cannot be edited")
    if t.token_prefix == "org-agent":
        raise Invalid("请在项目空间的组织智能体中管理授权 / Manage this agent in project settings")
    if t.all_conversations:
        raise Invalid("旧版令牌不能切换范围；请创建替代令牌 / legacy tokens are not converted; create a replacement")
    if not body.all_but_private and not explicit_conversation_ids(db, t) and not may_start_empty(t.scopes):
        raise Invalid("请先在范围中选择至少一个会话 / select at least one conversation first")
    if _.space_id is not None and body.all_but_private:
        raise Invalid("请选择项目会话 / Select specific project conversations")
    t.all_but_private = body.all_but_private
    t.scope_updated_at = clock.now()
    db.flush()
    return token_dict(db, t)


def stale_page(request: Request) -> None:
    """A page from before a deployment may not know every permission, and could drop one it never showed."""
    sent, served = request.headers.get("x-convault-ui"), getattr(request.app.state, "ui_build", None)
    if sent and served and sent != served:
        raise HTTPException(status_code=409, detail={"code": "page_outdated", "message":
                            "Convault 已更新，这个页面还是旧版本。请刷新页面后再保存（不会更换令牌）。 / Convault has been updated and this page is out of date. Refresh, then save again (the token is not replaced)."})


def _personal_token_settings(p: Principal) -> None:
    if p.space_id is not None:
        raise Invalid("共享空间权限和会话范围固定，无需逐项配置 / Shared space permissions and conversation access are fixed")


class TokenPermissionsIn(BaseModel):
    permissions: list[str] = Field(max_length=10)
    # The permissions the editor started from: a change made meanwhile (another tab) is not overwritten.
    base_permissions: list[str] = Field(max_length=10)


@router.put("/api/tokens/{token_id}/permissions")
def set_token_permissions(token_id: str, body: TokenPermissionsIn, request: Request,
                          _: Principal = Depends(require_space_owner), db: Session = DB):
    """Change what an active token may do (web admin only; tokens can never call this). The secret,
    name, expiry, conversation scope and the authorship of everything it wrote stay as they are. The
    next request of the token (also on an open MCP session) is authorized with the new permissions:
    every request re-reads them, and writes re-lock the token row."""
    _personal_token_settings(_)
    stale_page(request)
    t = lock_token(db, token_id)
    if t is None:
        raise NotFound("token not found")
    if t.revoked_at is not None or (t.expires_at is not None and t.expires_at <= clock.now()):
        raise Invalid("已吊销或已过期的令牌不能修改权限，也不会因此恢复 / a revoked or expired token cannot be edited")
    try:
        perms = normalize_permissions(body.permissions)
    except ValueError as e:
        raise Invalid(str(e)) from e
    if t.all_conversations and set(perms) - set(READ_EXPORT):
        raise Invalid("旧版全会话令牌只能有读取 / 导出权限；请创建限定会话的替代令牌 / "
                      "legacy all-conversations tokens can only hold read and export")
    if t.token_prefix == "org-agent":
        raise Invalid("请在项目空间的组织智能体中撤销并重新授权 / Re-authorize this agent in project settings")
    current = list(t.scopes or [])
    if sorted(current) != sorted(body.base_permissions):
        raise HTTPException(status_code=409, detail={"code": "permissions_changed", "current": current,
                                                     "message": "这个令牌的权限刚被修改过，请查看当前权限后重试 / This token's permissions were just changed; check them and try again"})
    t.scopes = perms
    db.flush()
    return {**token_dict(db, t), "added": [p for p in perms if p not in current],
            "removed": [p for p in current if p not in perms]}


# ------------------------------------------- handoff: grant one conversation (web admin only)


class PrivateIn(BaseModel):
    private: bool
    # Explicit grants to withdraw at the same time (the dialog lists them, checked by default).
    withdraw_token_ids: list[str] = Field(default_factory=list, max_length=200)


@router.put("/api/conversations/{conversation_id}/private")
def set_private(conversation_id: str, body: PrivateIn, _: Principal = Depends(require_space_owner),
                db: Session = DB):
    """Mark a conversation private (or not). Private: broad tokens (legacy, "all but private") no longer
    reach it from their next request; explicitly granted tokens keep it unless withdrawn here."""
    _personal_token_settings(_)
    c = get_conversation(db, conversation_id, lock=True)
    c.private = body.private
    withdrawn = []
    for tid in sorted(set(body.withdraw_token_ids)):
        t = lock_token(db, tid)
        if t is not None and not t.all_conversations and remove_token_conversation(db, t, conversation_id):
            withdrawn.append(tid)
    db.flush()
    return {**conv_svc.conversation_dict(c, detail=True), "withdrawn": withdrawn}


@router.get("/api/conversations/{conversation_id}/agent-access")
def agent_access(conversation_id: str, _: Principal = Depends(require_user), db: Session = DB):
    """Existing tokens and whether each can access / be granted this conversation (agent panel)."""
    return handoff.access_overview(db, conversation_id)


@router.put("/api/tokens/{token_id}/conversations/{conversation_id}")
def grant_conversation(token_id: str, conversation_id: str, _: Principal = Depends(require_space_owner),
                       db: Session = DB):
    """Add exactly this conversation to a qualifying token's scope (idempotent). Nothing else changes."""
    try:
        return handoff.grant(db, token_id, conversation_id)
    except handoff.GrantRefused as e:
        raise HTTPException(status_code=409, detail={"code": e.code, "message": str(e)}) from e


@router.delete("/api/tokens/{token_id}/conversations/{conversation_id}")
def remove_conversation(token_id: str, conversation_id: str, _: Principal = Depends(require_space_owner),
                        db: Session = DB):
    """Withdraw exactly this conversation from a scoped token (idempotent); the token stays valid."""
    try:
        return handoff.revoke(db, token_id, conversation_id)
    except handoff.GrantRefused as e:
        raise HTTPException(status_code=409, detail={"code": e.code, "message": str(e)}) from e


class TokenWebhookIn(BaseModel):
    url: str | None = Field(default=None, max_length=2000)
    auth_mode: Literal["standard_webhooks", "bearer", "header", "none"] = "standard_webhooks"
    header_name: str | None = Field(default=None, max_length=80)
    secret: str | None = Field(default=None, max_length=2000)
    events: list[str] | None = Field(default=None, max_length=10)


@router.put("/api/tokens/{token_id}/webhook")
def update_token_webhook(token_id: str, body: TokenWebhookIn, request: Request,
                         _: Principal = Depends(require_space_owner), db: Session = DB):
    """Configure, update, or clear a token's outbound wake-up webhook (e.g. Grok Bot routine)."""
    t = lock_token(db, token_id)
    if t is not None and t.token_prefix == "org-agent":
        raise Invalid("组织共享智能体的 Webhook 不在项目内单独配置 / Webhooks are not configured on project agent grants")
    t = wh_svc.configure_webhook(
        db,
        settings_of(request),
        token_id,
        url=body.url,
        auth_mode=body.auth_mode,
        header_name=body.header_name,
        secret=body.secret,
        events=body.events,
    )
    return token_dict(db, t)


@router.post("/api/tokens/{token_id}/webhook/test")
async def test_token_webhook(token_id: str, request: Request, _: Principal = Depends(require_space_owner)):
    """Send a synchronous test wake-up POST to verify the configured webhook URL and secret."""
    return await run_in_threadpool(wh_svc.send_direct_wake, settings_of(request), token_id, event="test")


class TokenWakeIn(BaseModel):
    conversation_id: str | None = Field(default=None, max_length=40)
    work_item_id: str | None = Field(default=None, max_length=40)
    message_id: str | None = Field(default=None, max_length=40)


@router.post("/api/tokens/{token_id}/wake")
async def wake_token_now(token_id: str, request: Request, body: TokenWakeIn | None = None,
                         _: Principal = Depends(require_space_owner)):
    """Send an immediate manual wake-up POST to this token's configured webhook."""
    b = body or TokenWakeIn()
    return await run_in_threadpool(
        wh_svc.send_direct_wake,
        settings_of(request),
        token_id,
        event="manual",
        conversation_id=b.conversation_id,
        work_item_id=b.work_item_id,
        message_id=b.message_id,
    )


@router.delete("/api/tokens/{token_id}")
def revoke_token(token_id: str, _: Principal = Depends(require_space_owner), db: Session = DB):
    t = lock_token(db, token_id)
    if t is not None and t.token_prefix == "org-agent":
        raise Invalid("请在项目空间的组织智能体中撤销授权 / Revoke this agent in project settings")
    if not revoke_api_token(db, token_id):
        raise NotFound("token not found or already revoked")
    return {"ok": True}


@router.get("/api/conversations/{conversation_id}/token-access")
def conversation_token_access(conversation_id: str, _: Principal = Depends(require_user), db: Session = DB):
    """Which active tokens can reach this conversation (for the agent panel's prerequisites note)."""
    get_conversation(db, conversation_id)
    now = clock.now()
    active = select(ApiToken).where(ApiToken.revoked_at.is_(None),
                                    (ApiToken.expires_at.is_(None)) | (ApiToken.expires_at > now))
    reach = [t for t in db.scalars(active) if token_reaches(db, t, conversation_id)]
    scoped = [t for t in reach if not t.all_conversations]
    legacy = [t for t in reach if t.all_conversations]
    def item(t: ApiToken) -> dict:
        return {"id": t.id, "name": t.name, "expires_at": iso(t.expires_at)}

    return {"scoped": [item(t) for t in scoped], "legacy": [item(t) for t in legacy]}
