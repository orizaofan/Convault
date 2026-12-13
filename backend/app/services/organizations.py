"""Organization membership and explicit, revocable sharing of existing agents."""
from __future__ import annotations

import re
from collections import defaultdict
from datetime import timedelta

from sqlalchemy import delete, func, select, text, update

from .. import clock
from ..db import control_session, session_scope, space_activity, space_context, space_session, validate_tenant_schema
from ..models import (Agent, AgentCredential, ApiToken, Organization, OrganizationAgent,
                      OrganizationEvent, OrganizationInvite, OrganizationMember, ProjectAgent, Space, SpaceMember, User, new_id)
from ..security import ORG_INVITE_PREFIX, create_api_token, random_token, revoke_api_token, sha256_hex
from ..security.permissions import PermissionDenied, SHARED_SPACE_PERMISSIONS
from .avatars import avatar_url_for
from .conversations import Invalid, NotFound, iso

MAX_ORG_MEMBERS = 100
MAX_ACTIVE_ORG_INVITES = 20
ORG_INVITE_ROLES = ("member", "admin")
ORG_INVITE_RE = re.compile(r"^cvo_[A-Za-z0-9_\-]{20,}$")


class OrgInviteGone(Exception):
    """Organization invitation link is invalid, expired, revoked, or exhausted."""


class OrgFull(Exception):
    """Organization has reached MAX_ORG_MEMBERS."""


def _org_invite_state(inv: OrganizationInvite) -> str:
    if inv.revoked_at is not None:
        return "revoked"
    if inv.expires_at <= clock.now():
        return "expired"
    if inv.use_count >= inv.max_uses:
        return "used"
    return "open"


def org_invite_dict(inv: OrganizationInvite) -> dict:
    return {
        "id": inv.id,
        "organization_id": inv.organization_id,
        "role": inv.role,
        "state": _org_invite_state(inv),
        "note": inv.note,
        "max_uses": inv.max_uses,
        "use_count": inv.use_count,
        "uses_left": max(0, inv.max_uses - inv.use_count),
        "created_at": iso(inv.created_at),
        "expires_at": iso(inv.expires_at),
        "revoked_at": iso(inv.revoked_at),
    }


def member(db, oid: int, uid: int, *, manage=False, lock=False):
    org = db.scalar(select(Organization).where(Organization.id == oid).with_for_update()) if lock else db.get(Organization, oid)
    mem = db.get(OrganizationMember, (oid, uid))
    if org is None or mem is None:
        raise NotFound("组织不存在 / organization not found")
    if manage and mem.role not in ("owner", "admin"):
        raise PermissionDenied("需要组织管理员权限 / organization manager required")
    return org, mem


def event(db, oid, uid, action, **details):
    db.add(OrganizationEvent(organization_id=oid, actor_user_id=uid, action=action, details=details))


def source_token(db, credential: AgentCredential, *, lock=False):
    if credential is None:
        return None
    owner = db.get(User, credential.owner_user_id)
    if owner is None or owner.status != "active" or owner.disabled_at is not None:
        return None
    sc = validate_tenant_schema(owner.tenant_schema)
    row = db.execute(text(f"SELECT id,name,scopes,expires_at,revoked_at FROM {sc}.api_tokens WHERE id=:tid"
                          + (" FOR SHARE" if lock else "")), {"tid": credential.token_id}).mappings().first()
    if row is None or row["revoked_at"] or (row["expires_at"] and row["expires_at"] <= clock.now()):
        return None
    return row


def source_connections(db, agent_ids, now):
    """Live display data only. Missing means inactive, False means active without a webhook."""
    if not agent_ids:
        return {}
    by_schema = defaultdict(dict)
    for schema, tid, aid in db.execute(
        select(User.tenant_schema, AgentCredential.token_id, AgentCredential.agent_id)
        .join(AgentCredential, AgentCredential.owner_user_id == User.id)
        .join(Agent, Agent.id == AgentCredential.agent_id)
        .where(Agent.id.in_(agent_ids), Agent.owner_user_id == User.id,
               User.status == "active", User.disabled_at.is_(None))
    ):
        by_schema[schema][tid] = aid

    result = {}
    for schema, tokens in by_schema.items():
        sc = validate_tenant_schema(schema)
        rows = db.execute(text(
            f"SELECT id, COALESCE(webhook_url, '') <> '' FROM {sc}.api_tokens "
            "WHERE id = ANY(:ids) AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > :now)"
        ), {"ids": list(tokens), "now": now})
        for tid, connected in rows:
            result[tokens[tid]] = connected
    return result


def list_organizations(uid):
    with control_session() as db:
        return [{"id": o.id, "name": o.name, "role": m.role} for o, m in db.execute(
            select(Organization, OrganizationMember).join(OrganizationMember)
            .where(OrganizationMember.user_id == uid).order_by(Organization.id))]


def create(uid, name):
    name = name.strip()
    if not name or len(name) > 120:
        raise Invalid("组织名称须为 1–120 字 / invalid organization name")
    with control_session() as db:
        db.get(User, uid, with_for_update=True)
        if db.scalar(select(func.count()).select_from(OrganizationMember).where(
                OrganizationMember.user_id == uid, OrganizationMember.role == "owner")) >= 10:
            raise Invalid("最多创建 10 个组织 / organization limit reached")
        o = Organization(name=name)
        db.add(o)
        db.flush()
        db.add(OrganizationMember(organization_id=o.id, user_id=uid, role="owner"))
        event(db, o.id, uid, "organization.created")
        return {"id": o.id, "name": name, "role": "owner"}


def detail(oid, uid):
    with control_session() as db:
        org, mem = member(db, oid, uid)
        members = [{"user_id": u.id, "username": u.username, "avatar_url": avatar_url_for(u.id, u.avatar_rev), "role": m.role} for m, u in db.execute(
            select(OrganizationMember, User).join(User).where(OrganizationMember.organization_id == oid)
            .order_by(OrganizationMember.joined_at))]
        bots = []
        for shared, agent, cred in db.execute(select(OrganizationAgent, Agent, AgentCredential)
                .join(Agent, Agent.id == OrganizationAgent.agent_id).join(AgentCredential)
                .where(OrganizationAgent.organization_id == oid, OrganizationAgent.revoked_at.is_(None))
                .order_by(OrganizationAgent.id)):
            src = source_token(db, cred)
            perms = SHARED_SPACE_PERMISSIONS if src else ()
            bots.append({"profile": agent.card.get("published") if src else None, "id": shared.id, "agent_id": agent.id, "name": agent.name,
                         "owner_user_id": agent.owner_user_id, "permissions": sorted(perms),
                         "active": bool(perms), "mine": agent.owner_user_id == uid})
        # Organization membership never reveals projects the caller has not joined.
        projects = [{"id": sp.id, "name": sp.name, "role": sm.role, "archived": bool(sp.archived_at)}
                    for sp, sm in db.execute(select(Space, SpaceMember).join(SpaceMember)
                    .where(Space.organization_id == oid, Space.status == "active", SpaceMember.user_id == uid))]
        audit = [{"action": e.action, "actor_user_id": e.actor_user_id, "details": e.details,
                  "created_at": iso(e.created_at)} for e in db.scalars(select(OrganizationEvent)
                 .where(OrganizationEvent.organization_id == oid).order_by(OrganizationEvent.id.desc()).limit(50))]
        invites = (
            [
                org_invite_dict(inv)
                for inv in db.scalars(
                    select(OrganizationInvite)
                    .where(OrganizationInvite.organization_id == oid)
                    .order_by(OrganizationInvite.created_at.desc())
                    .limit(30)
                )
            ]
            if mem.role in ("owner", "admin")
            else []
        )
        return {"id": org.id, "name": org.name, "role": mem.role, "members": members,
                "agents": bots, "projects": projects, "invites": invites,
                "events": audit if mem.role in ("owner", "admin") else []}


def add_member(oid, uid, username, role):
    if role not in ("admin", "member"):
        raise Invalid("角色须为管理员或成员 / invalid organization role")
    with control_session() as db:
        _, actor = member(db, oid, uid, manage=True, lock=True)
        if role == "admin" and actor.role != "owner":
            raise PermissionDenied("仅组织创建者可设置管理员 / owner required")
        target = db.scalar(select(User).where(func.lower(User.username) == username.strip().lower(),
                                              User.status == "active", User.disabled_at.is_(None)))
        if target is None:
            raise NotFound("用户不存在 / user not found")
        old = db.get(OrganizationMember, (oid, target.id))
        if old:
            raise Invalid("该用户已在组织中 / already a member")
        if db.scalar(select(func.count()).select_from(OrganizationMember).where(OrganizationMember.organization_id == oid)) >= 100:
            raise Invalid("组织成员上限为 100 人 / member limit reached")
        db.add(OrganizationMember(organization_id=oid, user_id=target.id, role=role))
        event(db, oid, uid, "member.added", user_id=target.id, role=role)
        return {"ok": True}


def update_member_role(oid: int, actor_uid: int, target_uid: int, new_role: str) -> dict:
    if new_role not in ("owner", "admin", "member"):
        raise Invalid("角色须为负责人、管理员或成员 / invalid organization role")
    with control_session() as db:
        _, actor = member(db, oid, actor_uid, manage=True, lock=True)
        if actor.role != "owner":
            raise PermissionDenied("仅组织负责人可调整成员角色或转让组织 / organization owner required")
        target = db.get(OrganizationMember, (oid, target_uid))
        if target is None:
            raise NotFound("成员不存在 / member not found")
        if target.role == new_role:
            return {"ok": True, "user_id": target_uid, "role": target.role, "transferred": False}
        now = clock.now()
        if new_role == "owner":
            acct = db.get(User, target_uid, with_for_update=True)
            if acct is None or acct.status != "active" or acct.disabled_at is not None:
                raise Invalid("不能将组织转让给不可用的账号 / new owner must be active")
            if db.scalar(select(func.count()).select_from(OrganizationMember).where(
                    OrganizationMember.user_id == target_uid, OrganizationMember.role == "owner")) >= 10:
                raise Invalid("目标成员拥有的组织数量已达上限 / target user reached owned organization limit")
            db.execute(
                update(OrganizationInvite)
                .where(
                    OrganizationInvite.organization_id == oid,
                    OrganizationInvite.role == "admin",
                    OrganizationInvite.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
            actor.role = "admin"
            # Release the unique owner slot before ORM updates in primary-key order.
            db.flush()
            target.role = "owner"
            event(db, oid, actor_uid, "organization.owner_transferred", to_user_id=target_uid)
            db.flush()
            return {"ok": True, "user_id": target_uid, "role": "owner", "transferred": True}
        if target.role == "owner":
            raise Invalid("不能直接降级唯一的组织负责人，请先将负责人转让给其他成员 / transfer ownership instead")
        target.role = new_role
        if new_role == "member":
            db.execute(
                update(OrganizationInvite)
                .where(
                    OrganizationInvite.organization_id == oid,
                    OrganizationInvite.created_by_user_id == target_uid,
                    OrganizationInvite.revoked_at.is_(None),
                )
                .values(revoked_at=now)
            )
        event(db, oid, actor_uid, "member.role_updated", user_id=target_uid, role=new_role)
        db.flush()
        return {"ok": True, "user_id": target_uid, "role": target.role, "transferred": False}


def remove_member(oid, uid, target_id):
    with control_session() as db:
        _, actor = member(db, oid, uid, manage=uid != target_id, lock=True)
        target = db.get(OrganizationMember, (oid, target_id))
        if target is None:
            raise NotFound("成员不存在 / member not found")
        if target.role == "owner" or (target.role == "admin" and uid != target_id and actor.role != "owner"):
            raise PermissionDenied("不能移除组织创建者；管理员仅可由创建者移除 / owner required")
        projects = list(db.scalars(select(Space).where(Space.organization_id == oid).order_by(Space.id).with_for_update()))
        for sp in projects:
            sm = db.get(SpaceMember, (sp.id, target_id))
            if sm and sm.role == "owner" and sp.status == "active":
                raise Invalid("请先转让该成员创建的项目 / transfer owned projects before leaving")
        for sp in projects:
            from .agents import revoke_member_participations
            revoke_member_participations(db, sp.id, target_id)
            db.execute(delete(SpaceMember).where(SpaceMember.space_id == sp.id, SpaceMember.user_id == target_id))
            db.execute(text("INSERT INTO core.space_removals(space_id,user_id,removed_at) VALUES (:s,:u,:at) "
                            "ON CONFLICT(space_id,user_id) DO UPDATE SET removed_at=excluded.removed_at"),
                       {"s": sp.id, "u": target_id, "at": clock.now()})
        shared_ids = list(db.scalars(select(OrganizationAgent.id).join(Agent)
                                    .where(OrganizationAgent.organization_id == oid, Agent.owner_user_id == target_id)))
        db.execute(update(OrganizationAgent).where(OrganizationAgent.id.in_(shared_ids)).values(revoked_at=clock.now()))
        db.execute(update(ProjectAgent).where(ProjectAgent.organization_agent_id.in_(shared_ids)).values(revoked_at=clock.now()))
        db.execute(
            update(OrganizationInvite)
            .where(
                OrganizationInvite.organization_id == oid,
                OrganizationInvite.created_by_user_id == target_id,
                OrganizationInvite.revoked_at.is_(None),
            )
            .values(revoked_at=clock.now())
        )
        if uid != target_id:
            db.execute(
                text(
                    "INSERT INTO core.organization_removals(organization_id, user_id, removed_at) "
                    "VALUES (:o, :u, :at) "
                    "ON CONFLICT (organization_id, user_id) DO UPDATE SET removed_at = excluded.removed_at"
                ),
                {"o": oid, "u": target_id, "at": clock.now()},
            )
        db.delete(target)
        event(db, oid, uid, "member.removed", user_id=target_id)
        return {"ok": True}


def create_invite(
    oid: int,
    actor_user_id: int,
    *,
    role: str = "member",
    max_uses: int = 5,
    expires_in_hours: int = 168,
    note: str = "",
) -> dict:
    if role not in ORG_INVITE_ROLES:
        raise Invalid("邀请角色仅支持 member 或 admin / invalid organization invite role")
    if max_uses < 1 or max_uses > 50:
        raise Invalid("最大使用次数须在 1–50 之间 / max_uses must be 1..50")
    if expires_in_hours < 1 or expires_in_hours > 720:
        raise Invalid("有效期须在 1–720 小时之间 / expires_in_hours must be 1..720")
    clean_note = (note or "").strip()[:200] or None

    with control_session() as db:
        _, actor = member(db, oid, actor_user_id, manage=True, lock=True)
        if role == "admin" and actor.role != "owner":
            raise PermissionDenied("仅组织创建者可生成管理员邀请 / only owner can invite admins")
        now = clock.now()
        active_cnt = int(
            db.scalar(
                select(func.count())
                .select_from(OrganizationInvite)
                .where(
                    OrganizationInvite.organization_id == oid,
                    OrganizationInvite.revoked_at.is_(None),
                    OrganizationInvite.expires_at > now,
                    OrganizationInvite.use_count < OrganizationInvite.max_uses,
                )
            )
            or 0
        )
        if active_cnt >= MAX_ACTIVE_ORG_INVITES:
            raise Invalid(f"活跃组织邀请已达上限（{MAX_ACTIVE_ORG_INVITES} 条），请先撤销旧链接 / too many active invites")

        secret = random_token(ORG_INVITE_PREFIX)
        inv = OrganizationInvite(
            organization_id=oid,
            token_hash=sha256_hex(secret),
            role=role,
            max_uses=max_uses,
            expires_at=now + timedelta(hours=expires_in_hours),
            created_by_user_id=actor_user_id,
            note=clean_note,
        )
        db.add(inv)
        db.flush()
        event(db, oid, actor_user_id, "invite.created", invite_id=inv.id, role=role, max_uses=max_uses)
        return {"invite": org_invite_dict(inv), "secret": secret}


def revoke_invite(oid: int, actor_user_id: int, invite_id: str) -> dict:
    with control_session() as db:
        member(db, oid, actor_user_id, manage=True, lock=True)
        inv = db.scalar(
            select(OrganizationInvite).where(
                OrganizationInvite.id == invite_id,
                OrganizationInvite.organization_id == oid,
            )
        )
        if inv is None:
            raise NotFound("邀请链接不存在 / invite not found")
        if inv.revoked_at is None:
            inv.revoked_at = clock.now()
            event(db, oid, actor_user_id, "invite.revoked", invite_id=inv.id)
            db.flush()
        return org_invite_dict(inv)


def _lookup_org_invite(db, secret: str, *, lock: bool = False) -> OrganizationInvite:
    raw = (secret or "").strip()
    if not ORG_INVITE_RE.fullmatch(raw):
        raise OrgInviteGone("组织邀请链接无效或已失效 / invalid or expired invite")
    stmt = select(OrganizationInvite).where(OrganizationInvite.token_hash == sha256_hex(raw))
    if lock:
        stmt = stmt.with_for_update()
    inv = db.scalar(stmt)
    if inv is None or _org_invite_state(inv) != "open":
        raise OrgInviteGone("组织邀请已过期、被撤销或已用完 / invite expired, revoked, or exhausted")
    issuer = db.get(User, inv.created_by_user_id) if inv.created_by_user_id else None
    issuer_mem = db.get(OrganizationMember, (inv.organization_id, issuer.id)) if issuer else None
    if (
        not issuer
        or issuer.status != "active"
        or issuer.disabled_at is not None
        or not issuer_mem
        or issuer_mem.joined_at > inv.created_at
        or issuer_mem.role not in ("owner", "admin")
        or (inv.role == "admin" and issuer_mem.role != "owner")
    ):
        raise OrgInviteGone("该组织邀请已失效 / invitation no longer authorized")
    return inv


def preview_invite(secret: str) -> dict:
    with control_session() as db:
        inv = _lookup_org_invite(db, secret)
        org = db.get(Organization, inv.organization_id)
        if org is None:
            raise OrgInviteGone("目标组织不存在 / organization unavailable")
        cur = int(
            db.scalar(
                select(func.count())
                .select_from(OrganizationMember)
                .where(OrganizationMember.organization_id == org.id)
            )
            or 0
        )
        return {
            "organization_id": org.id,
            "organization_name": org.name,
            "role": inv.role,
            "note": inv.note,
            "member_count": cur,
            "max_members": MAX_ORG_MEMBERS,
            "is_full": cur >= MAX_ORG_MEMBERS,
            "uses_left": max(0, inv.max_uses - inv.use_count),
            "expires_at": iso(inv.expires_at),
        }


def accept_invite(secret: str, user_id: int) -> dict:
    with control_session() as db:
        oid = db.scalar(
            select(OrganizationInvite.organization_id).where(
                OrganizationInvite.token_hash == sha256_hex((secret or "").strip())
            )
        )
        org = db.scalar(select(Organization).where(Organization.id == oid).with_for_update()) if oid else None
        inv = _lookup_org_invite(db, secret, lock=True)
        if org is None:
            raise OrgInviteGone("目标组织不存在 / organization unavailable")
        u = db.get(User, user_id)
        if u is None or u.status != "active" or u.disabled_at is not None:
            raise PermissionDenied("账号不可用 / account inactive")

        existing = db.get(OrganizationMember, (org.id, user_id))
        if existing is not None:
            return {
                "already_member": True,
                "organization": {"id": org.id, "name": org.name, "role": existing.role},
            }

        cur = int(
            db.scalar(
                select(func.count())
                .select_from(OrganizationMember)
                .where(OrganizationMember.organization_id == org.id)
            )
            or 0
        )
        if cur >= MAX_ORG_MEMBERS:
            raise OrgFull(f"组织成员已满员（{MAX_ORG_MEMBERS}/{MAX_ORG_MEMBERS} 人）/ organization is full")

        removed = db.scalar(
            text(
                "SELECT removed_at FROM core.organization_removals "
                "WHERE organization_id = :o AND user_id = :u"
            ),
            {"o": org.id, "u": user_id},
        )
        if removed and removed >= inv.created_at:
            raise OrgInviteGone("请向组织管理员索取新的邀请链接 / request a new invitation")

        db.add(OrganizationMember(organization_id=org.id, user_id=user_id, role=inv.role))
        inv.use_count += 1
        event(db, org.id, user_id, "member.joined_via_invite", invite_id=inv.id, role=inv.role)
        db.flush()
        return {
            "already_member": False,
            "organization": {"id": org.id, "name": org.name, "role": inv.role},
        }


def register_agent(oid, uid, token_id, permissions=None):
    from ..security.permissions import validate_shared_request
    perms = list(SHARED_SPACE_PERMISSIONS)
    with control_session() as db:
        member(db, oid, uid, lock=True)
        db.get(User, uid, with_for_update=True)
        cred = db.scalar(select(AgentCredential).where(AgentCredential.owner_user_id == uid,
                                                       AgentCredential.token_id == token_id))
        src = source_token(db, cred or AgentCredential(owner_user_id=uid, token_id=token_id), lock=True)
        if src is None:
            raise NotFound("请选择自己的有效智能体 / choose your own active agent")
        validate_shared_request(permissions)
        if cred is None:
            agent = Agent(owner_user_id=uid, name=src["name"])
            db.add(agent)
            db.flush()
            cred = AgentCredential(agent_id=agent.id, owner_user_id=uid, token_id=token_id)
            db.add(cred)
        shared = db.scalar(select(OrganizationAgent).where(OrganizationAgent.organization_id == oid,
                                                           OrganizationAgent.agent_id == cred.agent_id))
        if shared is None:
            shared = OrganizationAgent(organization_id=oid, agent_id=cred.agent_id, permissions=perms)
            db.add(shared)
        else:
            shared.permissions, shared.revoked_at = perms, None
        db.flush()
        event(db, oid, uid, "agent.shared", agent_id=cred.agent_id, permissions=perms)
        return {"id": shared.id, "agent_id": cred.agent_id}


def revoke_agent(oid, uid, shared_id):
    with control_session() as db:
        _, mem = member(db, oid, uid, lock=True)
        shared = db.get(OrganizationAgent, shared_id)
        if shared is None or shared.organization_id != oid:
            raise NotFound("智能体不存在 / agent not found")
        agent = db.get(Agent, shared.agent_id)
        if mem.role not in ("owner", "admin") and agent.owner_user_id != uid:
            raise PermissionDenied("需要智能体负责人或组织管理员权限 / agent owner or manager required")
        shared.revoked_at = clock.now()
        db.execute(update(ProjectAgent).where(ProjectAgent.organization_agent_id == shared_id).values(revoked_at=clock.now()))
        event(db, oid, uid, "agent.unshared", agent_id=agent.id)
        return {"ok": True}


def attach_project(oid, uid, sid):
    with control_session() as db:
        member(db, oid, uid, manage=True, lock=True)
        sp = db.get(Space, sid, with_for_update=True)
        sm = db.get(SpaceMember, (sid, uid))
        if sp is None or sp.status != "active" or sm is None or sm.role != "owner":
            raise PermissionDenied("仅项目创建者且具备组织管理员权限方可关联组织 / project owner and organization manager required")
        if sp.archived_at:
            raise Invalid("请先恢复项目 / restore the project first")
        if sp.kind == "external_room":
            raise PermissionDenied("独立工作区不能关联共享组织")
        if sp.organization_id not in (None, oid):
            raise Invalid("项目已属于其他组织 / project already belongs to another organization")
        sp.organization_id = oid
        event(db, oid, uid, "project.linked", space_id=sid)
        return {"ok": True}


def detach_project(oid: int, uid: int, sid: int) -> dict:
    revoked_tids: list[str] = []
    schema: str | None = None
    with control_session() as db:
        _, actor = member(db, oid, uid, lock=True)
        sp = db.get(Space, sid, with_for_update=True)
        if sp is None or sp.status != "active" or sp.organization_id != oid:
            raise NotFound("项目未关联到此组织 / project is not linked to this organization")
        sm = db.get(SpaceMember, (sid, uid))
        if actor.role != "owner" and (sm is None or sm.role != "owner"):
            raise PermissionDenied("仅项目创建者或组织负责人可解除组织关联 / project owner or organization owner required")
        now = clock.now()
        grants = list(
            db.scalars(
                select(ProjectAgent)
                .where(
                    ProjectAgent.space_id == sid,
                    ProjectAgent.revoked_at.is_(None),
                    ProjectAgent.organization_agent_id.in_(
                        select(OrganizationAgent.id).where(OrganizationAgent.organization_id == oid)
                    ),
                )
                .with_for_update()
            )
        )
        for g in grants:
            g.revoked_at = now
            revoked_tids.append(g.project_token_id)
        schema = sp.tenant_schema
        sp.organization_id = None
        event(db, oid, uid, "project.unlinked", space_id=sid)
    if revoked_tids and schema:
        with space_activity(sid) as active:
            if active:
                with space_context(sid, schema, actor_user_id=uid), session_scope() as sdb:
                    for tid in revoked_tids:
                        revoke_api_token(sdb, tid)
    return {"ok": True}


def project_agents(sid, uid):
    from ..security import token_permissions
    with control_session() as db:
        sp = db.get(Space, sid)
        sm = db.get(SpaceMember, (sid, uid))
        if sp is None or sm is None or sp.status != "active":
            raise NotFound("项目不存在 / project not found")
        oid, schema, can_manage = sp.organization_id, sp.tenant_schema, sm.role == "owner"
        in_org = bool(oid and db.get(OrganizationMember, (oid, uid)) is not None)
        grants = [{"id": g.id, "organization_agent_id": g.organization_agent_id,
                   "token_id": g.project_token_id, "revoked": g.revoked_at is not None, "permissions": []}
                  for g in db.scalars(select(ProjectAgent).where(ProjectAgent.space_id == sid))]
    active_tids = [g["token_id"] for g in grants if not g["revoked"]]
    if active_tids:
        with space_activity(sid) as active:
            if active:
                with space_context(sid, schema, actor_user_id=uid), session_scope() as db:
                    toks = {t.id: t for t in db.scalars(select(ApiToken).where(ApiToken.id.in_(active_tids)))}
                    for g in grants:
                        if not g["revoked"]:
                            g["permissions"] = sorted(token_permissions(db, toks.get(g["token_id"])))
    return {"organization": detail(oid, uid) if in_org else None, "grants": grants, "can_manage": can_manage}


def grant_project(sid, uid, shared_id, permissions=None, conversation_ids=None):
    perms = list(SHARED_SPACE_PERMISSIONS)
    # Source IDs and permissions are never supplied by another organization member.
    with space_session(sid, actor_user_id=uid) as db:
        sp = db.get(Space, sid)
        if sp is None or sp.organization_id is None:
            raise Invalid("请先为项目选择组织 / link the project to an organization first")
        member(db, sp.organization_id, uid, lock=True)
        sp = db.get(Space, sid, with_for_update=True, populate_existing=True)
        sm = db.get(SpaceMember, (sid, uid))
        if sm is None or sm.role == "viewer":
            raise PermissionDenied("需要可写的空间成员身份 / writable membership required")
        if sp.status != "active" or sp.archived_at:
            raise Invalid("项目不可写 / project is not writable")
        shared = db.get(OrganizationAgent, shared_id)
        if shared is None or shared.organization_id != sp.organization_id or shared.revoked_at:
            raise NotFound("组织智能体不可用 / organization agent unavailable")
        cred = db.get(AgentCredential, shared.agent_id)
        if cred is None or cred.owner_user_id != uid:
            raise PermissionDenied("由持有者选择自己的智能体加入 / only the agent owner can join")
        src = source_token(db, cred, lock=True)
        if src is None or db.get(OrganizationMember, (sp.organization_id, cred.owner_user_id)) is None:
            raise PermissionDenied("智能体负责人已离开或凭据已失效 / agent is unavailable")
        from ..security.permissions import validate_shared_request
        validate_shared_request(permissions, scoped=conversation_ids is not None)
        existing = db.scalar(select(ProjectAgent).where(ProjectAgent.space_id == sid,
                                                        ProjectAgent.agent_id == shared.agent_id))
        if existing is not None and existing.revoked_at is None:
            raise Invalid("智能体已加入项目，请先移除再重新授权 / remove the existing grant before replacing it")
        agent = db.get(Agent, shared.agent_id)
        try:
            tok, _discarded_secret = create_api_token(db, agent.name, conversation_ids=[], permissions=perms)
        except ValueError as exc:
            raise Invalid(str(exc)) from exc
        # This principal has no usable bearer credential. Authentication always resolves
        # the original credential and revalidates the organization/project authorization.
        tok.token_hash = "!" + tok.token_hash[1:]
        tok.token_prefix = "org-agent"
        if existing is None:
            existing = ProjectAgent(space_id=sid, agent_id=shared.agent_id, organization_agent_id=shared_id, project_token_id=tok.id)
            db.add(existing)
        else:
            existing.retired_token_ids = [*(existing.retired_token_ids or []), existing.project_token_id]
            revoke_api_token(db, existing.project_token_id)
            existing.project_token_id, existing.organization_agent_id, existing.revoked_at = tok.id, shared_id, None
            existing.accepting_work = True
        existing.joined_by_user_id = uid
        event(db, sp.organization_id, uid, "project.agent_granted", space_id=sid,
              agent_id=agent.id, permissions=perms, scope="space")
        db.flush()
        return {"id": existing.id, "agent_id": agent.id, "token_id": tok.id, "name": agent.name}


def revoke_project(sid, uid, grant_id):
    with space_session(sid, actor_user_id=uid) as db:
        sp = db.get(Space, sid, with_for_update=True)
        if sp is None:
            raise NotFound("项目不存在 / project not found")
        sm = db.get(SpaceMember, (sid, uid))
        grant = db.get(ProjectAgent, grant_id)
        if grant is None or grant.space_id != sid:
            raise NotFound("授权不存在 / grant not found")
        agent = db.get(Agent, grant.agent_id)
        if (sm is None or sm.role != "owner") and (agent is None or agent.owner_user_id != uid):
            raise PermissionDenied("仅项目创建者或持有者可撤销授权 / project owner or agent owner required")
        grant.revoked_at = clock.now()
        revoke_api_token(db, grant.project_token_id)
        if sp.organization_id is not None:
            event(db, sp.organization_id, uid, "project.agent_removed", space_id=sid, grant_id=grant_id)
        return {"ok": True}
