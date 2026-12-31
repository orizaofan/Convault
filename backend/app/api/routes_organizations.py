"""Human-managed organizations and project access for reusable agents."""
from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy import select

from .. import clock
from ..db import tenant_session
from ..models import ApiToken
from ..security.auth import Principal, require_user
from ..services import organizations as svc

router = APIRouter()


class ConnectionIn(BaseModel):
    token_id: str = Field(min_length=1, max_length=40)


class CardIn(BaseModel):
    action: str = Field(pattern="^(publish|withdraw|request|cancel)$")
    version: int = Field(ge=0)
    description: str = Field(default="", max_length=300)
    tags: list[str] = Field(default_factory=list, max_length=6)


@router.put("/api/agents/{aid}/card")
def update_card(aid: str, body: CardIn, p: Principal = Depends(require_user)):
    from ..services import agent_cards
    return agent_cards.change(p.user_id, aid, **body.model_dump())


class AcceptingIn(BaseModel):
    accepting_work: bool


class ParticipationPatchIn(BaseModel, extra="forbid"):
    accepting_work: bool | None = None
    policy: dict | None = None
    expected_expires_at: str | None = Field(default=None, max_length=50)
    duration_mode: str | None = Field(default=None, pattern="^(extend|limit|expire_now|unlimited)$")
    duration_unit: str | None = Field(default=None, pattern="^(day|week|month)$")
    duration_value: int | None = Field(default=None, ge=1, le=365)


class JoinIn(BaseModel, extra="forbid"):
    agent_id: str = Field(min_length=1, max_length=40)
    policy: dict | None = None
    duration_unit: str | None = Field(default=None, pattern="^(day|week|month)$")
    duration_value: int | None = Field(default=None, ge=1, le=365)
    require_key_activation: bool = False
    unlimited: bool = False


class ExtensionKeyCreateIn(BaseModel, extra="forbid"):
    duration_unit: str = Field(default="week", pattern="^(day|week|month)$")
    duration_value: int = Field(default=1, ge=1, le=365)
    max_uses: int = Field(default=1, ge=1, le=100)
    space_id: int | None = Field(default=None, gt=0)
    key_valid_days: int | None = Field(default=90, ge=1, le=365)
    note: str = Field(default="", max_length=200)


class ExtensionKeyRevokeIn(BaseModel, extra="forbid"):
    reclaim_duration: bool = True
    expected_use_count: int | None = Field(default=None, ge=0)


class ExtensionKeyRedeemIn(BaseModel, extra="forbid"):
    request_id: str | None = Field(default=None, pattern=r"^[A-Za-z0-9_-]{8,80}$")
    agent_id: str | None = Field(default=None, min_length=1, max_length=40)
    key: str = Field(min_length=10, max_length=160)


class InboxAckIn(BaseModel):
    space_id: int | None = Field(default=None, gt=0)
    entries: list[dict] = Field(max_length=100)


class FollowIn(BaseModel):
    space_id: int | None = Field(default=None, gt=0)
    conversation_id: str = Field(min_length=1, max_length=40)
    enabled: bool


class ExternalDecision(BaseModel):
    room_id: int = Field(gt=0, le=2147483647)
    version: str = Field(min_length=1, max_length=64)
    approve: bool


@router.post("/api/agents/{aid}/external-requests/{wid}")
def external_decision(aid: str, wid: str, body: ExternalDecision, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.decide_external_request(p.user_id, aid, body.room_id, wid, body.version, body.approve)


@router.get("/api/agents/{aid}/inbox")
def agent_inbox(aid: str, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.owner_inbox(p.user_id, aid)


@router.post("/api/agents/{aid}/inbox/seen")
def inbox_seen(aid: str, body: InboxAckIn, p: Principal = Depends(require_user)):
    from ..services import agents, attention
    with agents.owner_principal(p.user_id, aid, body.space_id, write=True) as (db, principal):
        return attention.acknowledge(db, principal, body.entries)


@router.put("/api/agents/{aid}/follows")
def follow_conversation(aid: str, body: FollowIn, p: Principal = Depends(require_user)):
    from ..services import agents, attention
    with agents.owner_principal(p.user_id, aid, body.space_id, write=True) as (db, principal):
        return attention.follow(db, principal, body.conversation_id, body.enabled)


@router.get("/api/agents")
def my_agents(request: Request, p: Principal = Depends(require_user)):
    from ..services import agents
    from .common import settings_of
    return agents.mine(p.user_id, settings_of(request))


@router.get("/api/agents/{aid}/follows")
def agent_follows(aid: str, space_id: int | None = None, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.follows(p.user_id, aid, space_id)


@router.post("/api/agents", status_code=201)
def register_identity(body: ConnectionIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.register(p.user_id, body.token_id)


@router.delete("/api/agents/{aid}")
def unregister_identity(aid: str, body: ConnectionIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.unregister(p.user_id, aid, body.token_id)


@router.patch("/api/agents/{aid}")
def configure_identity(aid: str, body: AcceptingIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.configure(p.user_id, aid, body.accepting_work)


@router.put("/api/agents/{aid}/connection")
def rotate_identity(aid: str, body: ConnectionIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.rotate(p.user_id, aid, body.token_id)


@router.get("/api/spaces/{sid}/participants")
def participants(sid: int, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.participants(p.user_id, sid)


@router.post("/api/spaces/{sid}/participants", status_code=201)
def join_identity(sid: int, body: JoinIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.join(
        p.user_id,
        sid,
        body.agent_id,
        policy=body.policy,
        duration_unit=body.duration_unit,
        duration_value=body.duration_value,
        require_key_activation=body.require_key_activation,
        unlimited=body.unlimited,
    )


@router.post("/api/spaces/{sid}/participants/{aid}/wake")
def wake_participant(sid: int, aid: str, request: Request, p: Principal = Depends(require_user)):
    from ..services import agents
    from .common import settings_of
    return agents.wake_participant(settings_of(request), p.user_id, sid, aid)


@router.delete("/api/spaces/{sid}/participants/{aid}")
def leave_identity(sid: int, aid: str, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.change_participation(p.user_id, sid, aid, leave=True)


@router.patch("/api/spaces/{sid}/participants/{aid}")
def pause_participation(sid: int, aid: str, body: ParticipationPatchIn, p: Principal = Depends(require_user)):
    from ..services import agents
    return agents.change_participation(
        p.user_id,
        sid,
        aid,
        accepting_work=body.accepting_work,
        policy=body.policy,
        duration_mode=body.duration_mode,
        expected_expires_at=body.expected_expires_at,
        duration_unit=body.duration_unit,
        duration_value=body.duration_value,
    )


@router.get("/api/agents/{aid}/extension-keys")
def get_extension_keys(aid: str, space_id: int | None = None, cursor: str | None = None,
                       p: Principal = Depends(require_user)):
    from ..services import extension_keys
    return extension_keys.list_extension_keys(p.user_id, aid, space_id=space_id, cursor=cursor)


@router.post("/api/agents/{aid}/extension-keys", status_code=201)
def mint_extension_key(aid: str, body: ExtensionKeyCreateIn, p: Principal = Depends(require_user)):
    from ..services import extension_keys
    return extension_keys.create_extension_key(
        p.user_id,
        aid,
        duration_unit=body.duration_unit,
        duration_value=body.duration_value,
        max_uses=body.max_uses,
        space_id=body.space_id,
        key_valid_days=body.key_valid_days,
        note=body.note,
    )


@router.post("/api/agents/{aid}/extension-keys/{kid}/revoke")
def revoke_extension_key(aid: str, kid: str, body: ExtensionKeyRevokeIn, p: Principal = Depends(require_user)):
    from ..services import extension_keys
    return extension_keys.revoke_extension_key(
        p.user_id, aid, kid, reclaim_duration=body.reclaim_duration, expected_use_count=body.expected_use_count,
    )


@router.post("/api/spaces/{sid}/extension-keys/redeem")
def redeem_space_extension_key(sid: int, body: ExtensionKeyRedeemIn, p: Principal = Depends(require_user)):
    from ..services import extension_keys
    return extension_keys.redeem_extension_key(p.user_id, sid, body.key, expected_agent_id=body.agent_id,
                                                 request_id=body.request_id)


class NameIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)


class MemberIn(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    role: str = "member"


class OrgRoleIn(BaseModel):
    role: str = Field(min_length=1, max_length=20)


class OrgInviteIn(BaseModel):
    role: str = Field(default="member", max_length=20)
    max_uses: int = Field(default=5, ge=1, le=50)
    expires_in_hours: int = Field(default=168, ge=1, le=720)
    note: str = Field(default="", max_length=200)


class AgentIn(BaseModel):
    token_id: str = Field(min_length=1, max_length=40)
    permissions: list[str] | None = Field(default=None, max_length=8)


class GrantIn(BaseModel, extra="forbid"):
    organization_agent_id: int = Field(gt=0)
    permissions: list[str] | None = Field(default=None, max_length=8)
    conversation_ids: list[str] | None = Field(default=None, max_length=200)


@router.get("/api/organizations")
def organizations(p: Principal = Depends(require_user)):
    return {"items": svc.list_organizations(p.user_id)}


@router.post("/api/organizations", status_code=201)
def create_organization(body: NameIn, p: Principal = Depends(require_user)):
    return svc.create(p.user_id, body.name)


@router.get("/api/organizations/available-agents")
def available_agents(p: Principal = Depends(require_user)):
    with tenant_session(p.user_id) as db:
        return {"items": [{"token_id": t.id, "name": t.name, "has_webhook": bool(t.webhook_url), "permissions": list(t.scopes or [])}
                          for t in db.scalars(select(ApiToken).where(ApiToken.revoked_at.is_(None),
                          (ApiToken.expires_at.is_(None)) | (ApiToken.expires_at > clock.now()))
                          .order_by(ApiToken.created_at))]}


@router.get("/api/organizations/{oid}")
def organization(oid: int, p: Principal = Depends(require_user)):
    return svc.detail(oid, p.user_id)


@router.post("/api/organizations/{oid}/members", status_code=201)
def add_member(oid: int, body: MemberIn, p: Principal = Depends(require_user)):
    return svc.add_member(oid, p.user_id, body.username, body.role)


@router.patch("/api/organizations/{oid}/members/{uid}")
def update_member_role(oid: int, uid: int, body: OrgRoleIn, p: Principal = Depends(require_user)):
    return svc.update_member_role(oid, p.user_id, uid, body.role)


@router.delete("/api/organizations/{oid}/members/{uid}")
def remove_member(oid: int, uid: int, p: Principal = Depends(require_user)):
    return svc.remove_member(oid, p.user_id, uid)


@router.post("/api/organizations/{oid}/invites", status_code=201)
def create_org_invite(oid: int, body: OrgInviteIn, request: Request, p: Principal = Depends(require_user)):
    from .common import settings_of
    res = svc.create_invite(
        oid,
        p.user_id,
        role=body.role,
        max_uses=body.max_uses,
        expires_in_hours=body.expires_in_hours,
        note=body.note,
    )
    base = settings_of(request).public_base_url.rstrip("/")
    res["url"] = f"{base}/#/org-join/{res['secret']}"
    return res


@router.delete("/api/organizations/{oid}/invites/{invite_id}")
def revoke_org_invite(oid: int, invite_id: str, p: Principal = Depends(require_user)):
    return svc.revoke_invite(oid, p.user_id, invite_id)


@router.get("/api/org-invites/{secret}")
def preview_org_invite(secret: str):
    """Public metadata preview of an organization invitation link (never exposes members or agents)."""
    try:
        return svc.preview_invite(secret)
    except svc.OrgInviteGone as e:
        raise HTTPException(410, str(e)) from None
    except svc.OrgFull as e:
        raise HTTPException(409, str(e)) from None


@router.post("/api/org-invites/{secret}/accept")
def accept_org_invite(secret: str, p: Principal = Depends(require_user)):
    try:
        return svc.accept_invite(secret, p.user_id)
    except svc.OrgInviteGone as e:
        raise HTTPException(410, str(e)) from None
    except svc.OrgFull as e:
        raise HTTPException(409, str(e)) from None


@router.post("/api/organizations/{oid}/agents", status_code=201)
def add_agent(oid: int, body: AgentIn, p: Principal = Depends(require_user)):
    return svc.register_agent(oid, p.user_id, body.token_id, body.permissions)


@router.delete("/api/organizations/{oid}/agents/{aid}")
def remove_agent(oid: int, aid: int, p: Principal = Depends(require_user)):
    return svc.revoke_agent(oid, p.user_id, aid)


@router.post("/api/organizations/{oid}/projects/{sid}")
def link_project(oid: int, sid: int, p: Principal = Depends(require_user)):
    return svc.attach_project(oid, p.user_id, sid)


@router.delete("/api/organizations/{oid}/projects/{sid}")
def unlink_project(oid: int, sid: int, p: Principal = Depends(require_user)):
    return svc.detach_project(oid, p.user_id, sid)


@router.get("/api/spaces/{sid}/agents")
def project_agents(sid: int, p: Principal = Depends(require_user)):
    return svc.project_agents(sid, p.user_id)


@router.post("/api/spaces/{sid}/agents", status_code=201)
def grant_project(sid: int, body: GrantIn, p: Principal = Depends(require_user)):
    return svc.grant_project(sid, p.user_id, body.organization_agent_id, body.permissions, body.conversation_ids)


@router.delete("/api/spaces/{sid}/agents/{gid}")
def revoke_project(sid: int, gid: int, p: Principal = Depends(require_user)):
    return svc.revoke_project(sid, p.user_id, gid)
