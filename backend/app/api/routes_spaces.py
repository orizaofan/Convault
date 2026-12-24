"""Shared project spaces control-plane API (`/api/spaces`, `/api/space-invites`)."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from ..security.auth import Principal, require_user
from ..services import spaces as space_svc
from .common import settings_of

router = APIRouter()


def _translate_space_error(e: Exception) -> HTTPException:
    if isinstance(e, space_svc.SpaceFull):
        return HTTPException(status_code=409, detail=str(e))
    if isinstance(e, space_svc.SpaceInviteGone):
        return HTTPException(status_code=410, detail=str(e))
    if isinstance(e, space_svc.SpacePermissionDenied):
        return HTTPException(status_code=403, detail=str(e))
    raise e


class SpaceCreateIn(BaseModel):
    name: str = Field(min_length=1, max_length=100)
    description: str = Field(default="", max_length=500)
    kind: str = Field(default="project", pattern="^(project|external_group)$")
    max_members: int = Field(default=space_svc.MAX_SPACE_MEMBERS, ge=1, le=space_svc.MAX_SPACE_MEMBERS)
    storage_quota_bytes: int | None = Field(default=None, ge=0)


class SpacePatchIn(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=100)
    description: str | None = Field(default=None, max_length=500)
    kind: str | None = Field(default=None, pattern="^(project|external_group)$")
    max_members: int | None = Field(default=None, ge=1, le=space_svc.MAX_SPACE_MEMBERS)
    storage_quota_bytes: int | None = Field(default=None, ge=0)
    clear_quota: bool = False
    archived: bool | None = None


class AddMemberIn(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    role: str = Field(default="member", pattern="^(admin|member|viewer)$")


class MemberRoleIn(BaseModel):
    role: str = Field(pattern="^(owner|admin|member|viewer)$")


class SpaceInviteIn(BaseModel):
    include_signup: bool = False
    role: str = Field(default="member", pattern="^(admin|member|viewer|external)$")
    offer_my_agents: bool = False
    require_agents: bool = False
    max_uses: int = Field(default=1, ge=1, le=space_svc.MAX_SPACE_MEMBERS)
    expires_in_hours: int = Field(default=168, ge=1, le=720)
    note: str = Field(default="", max_length=200)


@router.get("/api/spaces")
def list_spaces(p: Principal = Depends(require_user)):
    assert p.user_id is not None
    return {"items": space_svc.list_user_spaces(p.user_id), "max_members": space_svc.MAX_SPACE_MEMBERS}


@router.post("/api/spaces", status_code=201)
def create_space(body: SpaceCreateIn, request: Request, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.create_space(
            settings_of(request),
            p.user_id,
            name=body.name,
            description=body.description,
            kind=body.kind,
            max_members=body.max_members,
            storage_quota_bytes=body.storage_quota_bytes,
            is_system_admin=p.is_admin,
        )
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.get("/api/spaces/{space_id}")
def get_space(space_id: int, members_only: bool = False, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.get_space_detail(space_id, p.user_id, members_only=members_only)
    except space_svc.NotFound as e:
        return JSONResponse({"detail": str(e), "code": "space_not_found"}, status_code=404)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.patch("/api/spaces/{space_id}")
def patch_space(space_id: int, body: SpacePatchIn, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.update_space(
            space_id,
            p.user_id,
            name=body.name,
            description=body.description,
            kind=body.kind,
            max_members=body.max_members,
            storage_quota_bytes=body.storage_quota_bytes,
            clear_quota=body.clear_quota,
            archived=body.archived,
            # Keep the normal membership and metadata rules, including private rooms.
            can_set_quota=p.is_admin,
        )
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.delete("/api/spaces/{space_id}")
def delete_space(space_id: int, request: Request, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        res = space_svc.delete_space(settings_of(request), space_id, p.user_id)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None
    hub = getattr(request.app.state, "events", None)
    if hub is not None:
        for uid in res.get("member_user_ids", ()):
            hub.kick_member(space_id, uid)
    return {"ok": True, "space_id": space_id}


@router.post("/api/spaces/{space_id}/members", status_code=201)
def add_space_member(space_id: int, body: AddMemberIn, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.add_member_by_username(
            space_id, p.user_id, body.username, role=body.role
        )
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.patch("/api/spaces/{space_id}/members/{member_user_id}")
def patch_space_member(space_id: int, member_user_id: int, body: MemberRoleIn, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.update_member_role(
            space_id, p.user_id, member_user_id, body.role
        )
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.delete("/api/spaces/{space_id}/members/{member_user_id}")
def remove_space_member(space_id: int, member_user_id: int, request: Request, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        res = space_svc.remove_member(space_id, p.user_id, member_user_id)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None
    hub = getattr(request.app.state, "events", None)
    if hub is not None:
        hub.kick_member(space_id, member_user_id)
    return res


@router.post("/api/spaces/{space_id}/invites", status_code=201)
def create_space_invite(space_id: int, body: SpaceInviteIn, request: Request, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        res = space_svc.create_invite(
            space_id,
            p.user_id,
            role=body.role,
            max_uses=body.max_uses,
            expires_in_hours=body.expires_in_hours,
            include_signup=body.include_signup,
            offer_my_agents=body.offer_my_agents,
            require_agents=body.require_agents,
            note=body.note,
        )
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None
    base = settings_of(request).public_base_url.rstrip("/")
    res["url"] = f"{base}/#/space-join/{res['secret']}"
    return res


@router.delete("/api/spaces/{space_id}/invites/{invite_id}")
def revoke_space_invite(space_id: int, invite_id: str, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    try:
        return space_svc.revoke_invite(space_id, p.user_id, invite_id)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.get("/api/space-invites/{secret}")
def preview_space_invite(secret: str):
    """Public metadata preview of a space invitation link (never exposes space content)."""
    try:
        return space_svc.preview_invite(secret)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


class AcceptSpaceInviteIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    space_id: int | None = Field(default=None, strict=True, gt=0)


@router.post("/api/space-invites/{secret}/accept")
def accept_space_invite(secret: str, request: Request, body: AcceptSpaceInviteIn | None = None,
                        p: Principal = Depends(require_user)):
    assert p.user_id is not None
    # Old clients send no body or {}. A supplied target is an assertion only.
    if request.query_params or (body and "space_id" in body.model_fields_set and body.space_id is None):
        raise HTTPException(status_code=400, detail="请核对邀请中的项目空间 / Invalid invitation target")
    try:
        return space_svc.accept_invite(secret, p.user_id, settings=settings_of(request),
                                       expected_space_id=body.space_id if body else None)
    except (space_svc.SpaceFull, space_svc.SpaceInviteGone, space_svc.SpacePermissionDenied) as e:
        raise _translate_space_error(e) from None


@router.get("/api/spaces/{space_id}/external-agents")
def external_agents(space_id: int, p: Principal = Depends(require_user)):
    from ..services.external_members import available
    return available(p.user_id, space_id)


@router.post("/api/spaces/{space_id}/external-agents/{agent_id}", status_code=201)
def activate_external_agent(space_id: int, agent_id: str, p: Principal = Depends(require_user)):
    from ..services.external_members import activate
    return activate(p.user_id, space_id, agent_id)


class CopyMessage(BaseModel):
    id: str
    revision: int
    attachment_ids: list[str] = Field(max_length=50)


class CopySelection(BaseModel):
    title: str = Field(min_length=1, max_length=200)
    target_conversation_id: str | None = Field(default=None, max_length=40)
    messages: list[CopyMessage] = Field(min_length=1, max_length=100)
    member_ids: list[int] = Field(max_length=8)
    request_id: str = Field(min_length=16, max_length=64)


@router.post("/api/spaces/{space_id}/copy", status_code=201)
def copy_selection(space_id: int, body: CopySelection, request: Request, p: Principal = Depends(require_user)):
    """Copy only reviewed text and original bytes. Never carry personal context or grants."""
    from sqlalchemy import select
    from ..db import tenant_session, space_session
    from ..models import Message, Space, SpaceMember
    from ..services import conversations, recorder
    from ..services.attachments import store_chunks
    from .common import store_of

    store, settings = store_of(request), settings_of(request)
    with space_session(space_id, actor_user_id=p.user_id) as dst:
        space = dst.get(Space, space_id, with_for_update=True)
        roles = dict(dst.execute(select(SpaceMember.user_id, SpaceMember.role)
                                 .where(SpaceMember.space_id == space_id)).all())
        if not space or space.status != "active" or roles.get(p.user_id) not in ("owner","admin","member"):
            raise HTTPException(403, "无法写入项目 / Project unavailable")
        if space.archived_at:
            raise HTTPException(409, "项目已归档 / Archived project")
        receipt = recorder.reserve_web_write(dst, body.request_id, "space_copy",
                                              dict(actor=p.user_id, **body.model_dump(exclude_none=True)))
        if receipt.result_id:
            return {"id": receipt.result_id}
        if set(roles) != set(body.member_ids):
            raise HTTPException(409, "成员已变化，请重新确认 / Review members again")
        selected = {m.id: m for m in body.messages}
        with tenant_session(p.user_id) as src:
            rows = src.scalars(select(Message).where(Message.id.in_(selected)).order_by(Message.seq)).all()
            if len(rows) != len(body.messages) or len({m.conversation_id for m in rows}) != 1:
                raise HTTPException(409, "请重新选择资料 / Review selection")
            conversations.get_conversation(src, rows[0].conversation_id)
            material = []
            for m in rows:
                spec = selected[m.id]
                files = [a for a in m.attachments if a.status == "bound" and a.id in spec.attachment_ids]
                if m.text_revision != spec.revision or len(files) != len(spec.attachment_ids):
                    raise HTTPException(409, "资料已变化，请重新选择 / Review selection")
                material.append((m.text, files))
        target = (conversations.get_conversation(dst, body.target_conversation_id, lock=True)
                  if body.target_conversation_id else conversations.create_conversation(dst, body.title, private=False))
        if target.archived_at:
            raise HTTPException(409, "目标会话已归档 / Target conversation archived")
        for wording, files in material:
            ids = []
            for original in files:
                with store.open(original.storage_key) as stream:
                    a = store_chunks(dst, settings, store, iter(lambda: stream.read(65536), b""),
                                     conversation_id=target.id, original_name=original.original_name,
                                     reported_mime=original.reported_mime, source_kind="web")
                if a.sha256 != original.sha256:
                    raise HTTPException(409, "附件校验失败 / File integrity check failed")
                ids.append(a.id)
            conversations.post_message(dst, target.id, wording, ids, author_user_id=p.user_id,
                                       author_name=p.username)
        receipt.result_id = target.id
        return {"id": target.id}


@router.get('/api/spaces/{space_id}/copy-targets')
def copy_targets(space_id: int, p: Principal = Depends(require_user)):
    from sqlalchemy import select
    from ..db import space_session
    from ..models import Conversation, ApiToken, Space, SpaceMember
    from ..security.auth import token_permissions
    from .. import clock
    with space_session(space_id, actor_user_id=p.user_id) as db:
        space = db.get(Space, space_id)
        member = db.get(SpaceMember, (space_id, p.user_id))
        if not space or space.status != 'active' or space.archived_at or not member or member.role == 'viewer':
            raise HTTPException(403, 'Project unavailable')
        conversations = db.scalars(select(Conversation).where(Conversation.deleted_at.is_(None),
            Conversation.archived_at.is_(None)).order_by(Conversation.updated_at.desc()).limit(500)).all()
        agents = [
            t for t in db.scalars(select(ApiToken).where(
                ApiToken.revoked_at.is_(None),
                (ApiToken.expires_at.is_(None)) | (ApiToken.expires_at > clock.now()),
            ).order_by(ApiToken.name)).all()
            if token_permissions(db, t)
        ]
        return {'conversations': [{'id': c.id, 'title': c.title} for c in conversations],
                'agents': [{'id': t.id, 'name': t.name} for t in agents]}
