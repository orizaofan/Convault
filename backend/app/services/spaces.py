"""Shared project spaces (`core.spaces`, `core.space_members`, `core.space_invites`).

Each shared space provisions an isolated PostgreSQL schema `s_<space_id>` running the exact same
tenant Alembic schema as personal `u_<user_id>` workspaces, capped at `MAX_SPACE_MEMBERS` (8) members.
Schema creation/dropping is delegated to `app.provisioner` via `pg_notify('convault_provision', ...)`
so the `app` role remains strictly DDL-free (tests with `settings.inline_provisioning=True` run inline).
"""

from __future__ import annotations

import re
import time
from datetime import timedelta
from typing import Any

from sqlalchemy import func, select, text
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import control_session, space_schema_for, space_session
from ..models import Attachment, Conversation, SignupInvitation, Space, SpaceInvite, SpaceMember, User, new_tenant_key
from ..provisioner import CHANNEL as PROVISION_CHANNEL, provision_space_schema
from ..security import SPACE_INVITE_PREFIX, random_token, sha256_hex
from .avatars import avatar_url_for
from .conversations import Invalid, NotFound, iso
from .system_settings import effective_default_space_quota

MAX_SPACE_MEMBERS = 8
MAX_OWNED_SPACES_PER_USER = 5
SPACE_ROLES = ("owner", "admin", "member", "viewer")
SPACE_KINDS = ("project", "external_group")
INVITE_ROLES = ("member", "admin", "viewer", "external")
SPACE_INVITE_RE = re.compile(r"^cvp_[A-Za-z0-9_\-]{20,}$")
MAX_ACTIVE_INVITES = 20
PROVISION_WAIT_SECONDS = 5.0


class SpaceFull(Exception):
    """Space has reached its member cap (HTTP 409)."""


class SpaceInviteGone(Exception):
    """Expired, revoked, or exhausted space invitation (HTTP 410)."""


class SpacePermissionDenied(Exception):
    """Caller lacks permission for this space operation (HTTP 403)."""


def _clean_space_name(raw: str) -> str:
    name = " ".join((raw or "").split())
    if not name:
        raise Invalid("项目空间名称不能为空 / space name must not be empty")
    if len(name) > 100:
        raise Invalid("项目空间名称不能超过 100 字 / space name too long (max 100 chars)")
    return name


def _clean_description(raw: str | None) -> str:
    desc = (raw or "").strip()
    if len(desc) > 500:
        raise Invalid("空间简介不能超过 500 字 / space description too long (max 500 chars)")
    return desc


def _notify_provisioner(db: Session, space_id: int) -> None:
    try:
        with db.begin_nested():
            db.execute(text("SELECT pg_notify(:ch, :pl)"), {"ch": PROVISION_CHANNEL, "pl": f"space:{space_id}"})
    except Exception:  # noqa: BLE001
        pass


def _wait_or_provision_space(settings: Settings, space_id: int, schema: str) -> str:
    if settings.inline_provisioning:
        provision_space_schema(settings.database_url, space_id, schema)
        return "active"
    deadline = time.monotonic() + PROVISION_WAIT_SECONDS
    while time.monotonic() < deadline:
        with control_session() as db:
            st = db.scalar(select(Space.status).where(Space.id == space_id))
            if st and st != "provisioning":
                return st
        time.sleep(0.1)
    return "provisioning"


def _space_stats(space_id: int, schema: str, status: str) -> dict[str, int]:
    if status != "active":
        return {"conversation_count": 0, "attachment_bytes": 0}
    try:
        with space_session(space_id, schema) as sdb:
            convs = int(
                sdb.scalar(select(func.count()).select_from(Conversation).where(Conversation.deleted_at.is_(None))) or 0
            )
            att_bytes = int(
                sdb.scalar(select(func.coalesce(func.sum(Attachment.size_bytes), 0)).where(Attachment.status != "deleted"))
                or 0
            )
            return {"conversation_count": convs, "attachment_bytes": att_bytes}
    except Exception:  # noqa: BLE001
        return {"conversation_count": 0, "attachment_bytes": 0}


def _invite_state(inv: SpaceInvite) -> str:
    if inv.revoked_at is not None:
        return "revoked"
    if inv.expires_at <= clock.now():
        return "expired"
    if inv.use_count >= inv.max_uses:
        return "used"
    return "open"


def invite_dict(inv: SpaceInvite) -> dict[str, Any]:
    return {
        "id": inv.id,
        "space_id": inv.space_id,
        "role": inv.role,
        "state": _invite_state(inv),
        **({"offered_agent_count": len(inv.offered_tokens or [])} if inv.role == "external" else {}),
        "note": inv.note,
        "max_uses": inv.max_uses,
        "use_count": inv.use_count,
        "uses_left": max(0, inv.max_uses - inv.use_count),
        "created_at": iso(inv.created_at),
        "expires_at": iso(inv.expires_at),
        "revoked_at": iso(inv.revoked_at),
    }


def _space_summary(sp: Space, *, role: str | None, member_count: int, stats: dict[str, int] | None = None) -> dict[str, Any]:
    return {
        "id": sp.id,
        "organization_id": sp.organization_id,
        "kind": sp.kind or "project",
        "name": sp.name,
        "description": sp.description,
        "status": sp.status,
        "role": role,
        "member_count": member_count,
        "max_members": sp.max_members,
        "storage_quota_bytes": sp.storage_quota_bytes,
        "archived": sp.archived_at is not None,
        "archived_at": iso(sp.archived_at),
        "created_at": iso(sp.created_at),
        **(stats or {}),
    }


def _require_space_and_membership(
    db: Session,
    space_id: int,
    actor_user_id: int,
    *,
    is_system_admin: bool = False,
    lock: bool = False,
) -> tuple[Space, SpaceMember | None]:
    stmt = select(Space).where(Space.id == space_id)
    if lock:
        stmt = stmt.with_for_update()
    sp = db.scalar(stmt)
    if sp is None or sp.status in ("deleting", "cleanup_complete"):
        raise NotFound("项目空间不存在 / space not found")
    mem = db.scalar(select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.user_id == actor_user_id))
    if mem is None and (not is_system_admin or sp.kind == "external_room"):
        raise NotFound("项目空间不存在 / space not found")
    return sp, mem


def _member_count(db: Session, space_id: int) -> int:
    return int(db.scalar(select(func.count()).select_from(SpaceMember).where(SpaceMember.space_id == space_id)) or 0)


def list_user_spaces(user_id: int) -> list[dict[str, Any]]:
    with control_session() as db:
        rows = db.execute(
            select(Space, SpaceMember.role, User.username)
            .join(SpaceMember, SpaceMember.space_id == Space.id)
            .outerjoin(User, (Space.kind == "external_room") & (Space.created_by_user_id == User.id))
            .where(SpaceMember.user_id == user_id, Space.status.in_(("active", "provisioning")))
            .order_by(Space.created_at.asc(), Space.id.asc())
        ).all()
        if not rows:
            return []
        space_ids = [sp.id for sp, _, _ in rows]
        counts = dict(
            db.execute(
                select(SpaceMember.space_id, func.count(SpaceMember.user_id))
                .where(SpaceMember.space_id.in_(space_ids))
                .group_by(SpaceMember.space_id)
            ).all()
        )
        return [
            {**_space_summary(sp, role=role, member_count=int(counts.get(sp.id, 0))),
             **({"room_owner": owner} if owner and role != "owner" else {})}
            for sp, role, owner in rows
        ]


def create_space(
    settings: Settings,
    creator_user_id: int,
    *,
    name: str,
    description: str = "",
    kind: str = "project",
    max_members: int = MAX_SPACE_MEMBERS,
    storage_quota_bytes: int | None = None,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    clean_name = _clean_space_name(name)
    clean_desc = _clean_description(description)
    clean_kind = (kind or "project").strip()
    if clean_kind not in SPACE_KINDS:
        raise Invalid("空间类型仅支持标准共享空间(project)或外部协作组(external_group) / invalid space kind")
    if max_members < 1 or max_members > MAX_SPACE_MEMBERS:
        raise Invalid(f"成员上限须在 1–{MAX_SPACE_MEMBERS} 人之间 / max_members must be 1..{MAX_SPACE_MEMBERS}")
    if storage_quota_bytes is not None:
        if not is_system_admin:
            raise SpacePermissionDenied("仅系统管理员可设置空间配额 / system administrator required for space quotas")
        if storage_quota_bytes < 0:
            raise Invalid("storage_quota_bytes must be >= 0")

    with control_session() as db:
        u = db.get(User, creator_user_id)
        if u is None or u.status != "active" or u.disabled_at is not None:
            raise SpacePermissionDenied("账号不可用 / account inactive")
        if not is_system_admin:
            owned = int(
                db.scalar(
                    select(func.count())
                    .select_from(SpaceMember)
                    .join(Space, Space.id == SpaceMember.space_id)
                    .where(
                        SpaceMember.user_id == creator_user_id,
                        SpaceMember.role == "owner",
                        Space.status.notin_(("deleting", "cleanup_complete")),
                    )
                )
                or 0
            )
            if owned >= MAX_OWNED_SPACES_PER_USER:
                raise Invalid(
                    f"每位用户最多创建 {MAX_OWNED_SPACES_PER_USER} 个项目空间 / "
                    f"at most {MAX_OWNED_SPACES_PER_USER} owned spaces per user"
                )
        eff_quota = (
            storage_quota_bytes
            if storage_quota_bytes is not None
            else effective_default_space_quota(db, settings)
        )
        sp = Space(
            name=clean_name,
            description=clean_desc,
            kind=clean_kind,
            status="provisioning",
            tenant_schema="__pending__",
            tenant_key=new_tenant_key(),
            max_members=max_members,
            storage_quota_bytes=eff_quota,
            created_by_user_id=creator_user_id,
        )
        db.add(sp)
        db.flush()
        sp.tenant_schema = space_schema_for(sp.id)
        db.add(SpaceMember(space_id=sp.id, user_id=creator_user_id, role="owner"))
        db.flush()
        sid, schema = sp.id, sp.tenant_schema
        _notify_provisioner(db, sid)

    _wait_or_provision_space(settings, sid, schema)
    with control_session() as db:
        sp = db.get(Space, sid)
        assert sp is not None
        out = _space_summary(sp, role="owner", member_count=_member_count(db, sid))
        st = sp.status
    return {**out, **_space_stats(sid, schema, st)}


def _members_list(db: Session, space_id: int) -> list[dict[str, Any]]:
    rows = db.execute(
        select(SpaceMember, User)
        .join(User, User.id == SpaceMember.user_id)
        .where(SpaceMember.space_id == space_id)
        .order_by(SpaceMember.joined_at.asc(), SpaceMember.user_id.asc())
    ).all()
    role_order = {"owner": 0, "admin": 1, "member": 2, "viewer": 3}
    items = [
        {
            "user_id": u.id,
            "username": u.username,
            "avatar_url": avatar_url_for(u.id, u.avatar_rev),
            "role": m.role,
            "disabled": u.disabled_at is not None or u.status != "active",
            "joined_at": iso(m.joined_at),
        }
        for m, u in rows
    ]
    items.sort(key=lambda item: (role_order.get(item["role"], 9), item["joined_at"] or ""))
    return items


def get_space_detail(space_id: int, actor_user_id: int, *, is_system_admin: bool = False,
                     members_only: bool = False) -> dict[str, Any]:
    with control_session() as db:
        sp, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin)
        role = mem.role if mem is not None else None
        can_manage = is_system_admin or role in ("owner", "admin")
        members = _members_list(db, space_id)
        # The composer only needs a roster, not invite history or tenant statistics.
        if members_only:
            return {"members": [m for m in members if not m["disabled"]]}
        invites = (
            [{**invite_dict(i), "include_signup": signup_id is not None}
             for i, signup_id in db.execute(
                 select(SpaceInvite, SignupInvitation.id)
                 .outerjoin(SignupInvitation, (SignupInvitation.token_hash == SpaceInvite.token_hash)
                            & SignupInvitation.revoked_at.is_(None))
                 .where(SpaceInvite.space_id == space_id).order_by(SpaceInvite.created_at.desc()))]
            if can_manage
            else []
        )
        if invites and sp.kind == "external_group":
            from collections import Counter
            from ..models import ExternalMember
            mappings = db.scalars(select(ExternalMember.pending_invites).where(ExternalMember.group_id == sp.id))
            pending = Counter(iid for mapping in mappings for iid in mapping.values())
            for item in invites:
                if item["role"] == "external":
                    item["pending_agent_count"] = pending[item["id"]]
        summary = _space_summary(sp, role=role, member_count=len(members))
        schema, st = sp.tenant_schema, sp.status
    return {
        **summary,
        **_space_stats(space_id, schema, st),
        "can_manage": can_manage,
        "members": members,
        "invites": invites,
    }


def update_space(
    space_id: int,
    actor_user_id: int,
    *,
    name: str | None = None,
    description: str | None = None,
    kind: str | None = None,
    max_members: int | None = None,
    storage_quota_bytes: int | None = None,
    clear_quota: bool = False,
    archived: bool | None = None,
    is_system_admin: bool = False,
    can_set_quota: bool = False,
) -> dict[str, Any]:
    with control_session() as db:
        sp, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        role = mem.role if mem is not None else None
        if not is_system_admin and role not in ("owner", "admin"):
            raise SpacePermissionDenied("需要空间创建者或管理员权限 / owner or admin role required")
        if (clear_quota or storage_quota_bytes is not None) and not (can_set_quota or is_system_admin):
            raise SpacePermissionDenied("仅系统管理员可设置空间配额 / system administrator required for space quotas")
        has_meta_edits = (
            name is not None
            or description is not None
            or kind is not None
            or max_members is not None
            or clear_quota
            or storage_quota_bytes is not None
        )
        if sp.archived_at is not None and archived is not False and has_meta_edits:
            raise Invalid("项目已归档，请先恢复后再修改 / Restore archived project before editing")
        if name is not None:
            sp.name = _clean_space_name(name)
        if description is not None:
            sp.description = _clean_description(description)
        if kind is not None:
            if not is_system_admin and role != "owner":
                raise SpacePermissionDenied("仅空间创建者可切换外部协作组模式 / only owner can change space kind")
            if sp.kind == "external_room" and kind != sp.kind:
                raise Invalid("独立工作区不能转换类型")
            clean_kind = kind.strip()
            if clean_kind not in SPACE_KINDS:
                raise Invalid("空间类型仅支持标准共享空间(project)或外部协作组(external_group) / invalid space kind")
            if sp.kind == "external_group" and clean_kind != sp.kind:
                from ..models import ExternalMember
                if db.scalar(select(ExternalMember.room_id).where(ExternalMember.group_id == sp.id).limit(1)):
                    raise Invalid("已有独立工作区，不能切换协作模式")
                for invite in db.scalars(select(SpaceInvite).where(
                        SpaceInvite.space_id == sp.id, SpaceInvite.role == "external", SpaceInvite.revoked_at.is_(None))):
                    invite.revoked_at = clock.now()
            sp.kind = clean_kind
        if max_members is not None:
            if max_members < 1 or max_members > MAX_SPACE_MEMBERS:
                raise Invalid(f"成员上限须在 1–{MAX_SPACE_MEMBERS} 人之间 / max_members must be 1..{MAX_SPACE_MEMBERS}")
            cur = _member_count(db, space_id)
            if max_members < cur:
                raise Invalid(f"当前已有 {cur} 名成员，上限不能低于当前人数 / max_members cannot be below current count ({cur})")
            sp.max_members = max_members
        if clear_quota or storage_quota_bytes is not None:
            if clear_quota:
                sp.storage_quota_bytes = None
            elif storage_quota_bytes is not None:
                if storage_quota_bytes < 0:
                    raise Invalid("storage_quota_bytes must be >= 0")
                sp.storage_quota_bytes = storage_quota_bytes
        if archived is not None:
            if not is_system_admin and role != "owner":
                raise SpacePermissionDenied("仅空间创建者可归档或恢复空间 / only owner can archive or unarchive space")
            sp.archived_at = clock.now() if archived else None
        db.flush()
    return get_space_detail(space_id, actor_user_id, is_system_admin=is_system_admin)


def delete_space(
    settings: Settings,
    space_id: int,
    actor_user_id: int,
    *,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    with control_session() as db:
        sp, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        role = mem.role if mem is not None else None
        if not is_system_admin and role != "owner":
            raise SpacePermissionDenied("仅空间创建者可删除项目空间 / only owner can delete space")
        member_ids = [int(uid) for uid in db.scalars(select(SpaceMember.user_id).where(SpaceMember.space_id == space_id))]
        sp.status = "deleting"
        db.flush()
        _notify_provisioner(db, space_id)
    # The worker retains the schema until physical cleanup succeeds.
    return {"ok": True, "space_id": space_id, "member_user_ids": member_ids}


def add_member_by_username(
    space_id: int,
    actor_user_id: int,
    username: str,
    role: str = "member",
    *,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    if role not in ("admin", "member", "viewer"):
        raise Invalid("成员角色仅支持 member、viewer 或 admin / invalid role")
    clean_user = (username or "").strip()
    if not clean_user:
        raise Invalid("请输入用户名 / username is required")

    with control_session() as db:
        sp, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        actor_role = mem.role if mem is not None else None
        if not is_system_admin and actor_role not in ("owner", "admin"):
            raise SpacePermissionDenied("需要空间创建者或管理员权限 / owner or admin role required")
        if role == "admin" and not is_system_admin and actor_role != "owner":
            raise SpacePermissionDenied("仅空间创建者可指定管理员 / only space owner can add admins")
        if sp.status != "active":
            raise Invalid("空间尚未就绪 / space is not active")
        if sp.archived_at is not None:
            raise Invalid("项目已归档，无法添加成员 / Archived project is read-only")

        if sp.kind == "external_room":
            raise SpacePermissionDenied("独立工作区仅可通过邀请加入")
        target = db.scalar(select(User).where(func.lower(User.username) == clean_user.lower()))
        if target is None or target.status != "active" or target.disabled_at is not None:
            raise NotFound("未找到可用的用户账号 / active user not found")

        existing = db.scalar(select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.user_id == target.id))
        if existing is not None:
            raise Invalid("该用户已是空间成员 / user is already a member of this space")

        cur = _member_count(db, space_id)
        if cur >= sp.max_members:
            raise SpaceFull(f"项目空间已达成员上限（{sp.max_members} 人）/ space has reached its {sp.max_members}-member limit")

        row = SpaceMember(space_id=space_id, user_id=target.id, role=role)
        db.add(row)
        db.flush()
        return {
            "user_id": target.id,
            "username": target.username,
            "avatar_url": avatar_url_for(target.id, target.avatar_rev),
            "role": row.role,
            "disabled": False,
            "joined_at": iso(row.joined_at),
        }


def update_member_role(
    space_id: int,
    actor_user_id: int,
    target_user_id: int,
    new_role: str,
    *,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    if new_role not in SPACE_ROLES:
        raise Invalid("角色须为 owner、admin、member 或 viewer / invalid space role")

    with control_session() as db:
        sp, actor_mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        actor_role = actor_mem.role if actor_mem is not None else None
        if not is_system_admin and actor_role != "owner":
            raise SpacePermissionDenied("仅空间创建者可调整成员角色 / only space owner can change member roles")
        if sp.status != "active":
            raise Invalid("空间尚未就绪 / space is not active")
        if sp.archived_at is not None:
            raise Invalid("项目已归档，请先恢复后再调整成员角色 / Restore archived project before changing roles")

        target = db.scalar(select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.user_id == target_user_id))
        if target is None:
            raise NotFound("该用户不是空间成员 / member not found")

        if sp.kind == "external_room" and new_role in ("admin", "owner"):
            raise Invalid("独立工作区不能转让或指定管理员")
        if new_role == "owner":
            if target.role == "owner":
                return {"user_id": target_user_id, "role": "owner"}
            account = db.get(User, target_user_id, with_for_update=True)
            if not account or account.status != "active" or account.disabled_at:
                raise Invalid("不能转让给不可用的账号 / New owner must be active")
            if sp.organization_id is not None:
                from ..models import OrganizationMember

                if db.get(OrganizationMember, (sp.organization_id, target_user_id)) is None:
                    raise Invalid("该项目已关联组织，请先将新负责人加入所属组织或先解除组织关联 / new owner must belong to the linked organization")
            now = clock.now()
            db.execute(
                text(
                    "UPDATE core.space_invites SET revoked_at = :now "
                    "WHERE space_id = :sid AND role = 'admin' AND revoked_at IS NULL"
                ),
                {"sid": space_id, "now": now},
            )
            schema = space_schema_for(space_id)
            for table in ("share_links", "consultations", "invitations", "conversation_ingest_streams"):
                db.execute(
                    text(f"UPDATE {schema}.{table} SET revoked_at = :now WHERE revoked_at IS NULL"),
                    {"now": now},
                )
            # Transfer ownership: demote current owner(s) to admin.
            for cur_owner in db.scalars(
                select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.role == "owner")
            ):
                cur_owner.role = "admin"
            target.role = "owner"
            db.flush()
            return {"user_id": target_user_id, "role": "owner", "transferred": True}

        if target.role == "owner":
            owners = int(
                db.scalar(
                    select(func.count())
                    .select_from(SpaceMember)
                    .where(SpaceMember.space_id == space_id, SpaceMember.role == "owner")
                )
                or 0
            )
            if owners <= 1:
                raise Invalid("不能降级唯一的空间创建者，请先转让创建者身份 / cannot demote sole owner; transfer ownership first")
        target.role = new_role
        if new_role not in ("owner", "admin"):
            schema = space_schema_for(space_id)
            db.execute(
                text(
                    f"UPDATE {schema}.conversation_ingest_streams SET revoked_at = :now "
                    "WHERE created_by_user_id = :uid AND revoked_at IS NULL"
                ),
                {"now": clock.now(), "uid": target_user_id},
            )
        if new_role == "viewer":
            from .agents import revoke_member_participations
            revoke_member_participations(db, space_id, target_user_id)
        db.flush()
        return {"user_id": target_user_id, "role": target.role}


def remove_member(
    space_id: int,
    actor_user_id: int,
    target_user_id: int,
    *,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    with control_session() as db:
        _, actor_mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        actor_role = actor_mem.role if actor_mem is not None else None

        target = db.scalar(select(SpaceMember).where(SpaceMember.space_id == space_id, SpaceMember.user_id == target_user_id))
        if target is None:
            raise NotFound("该用户不是空间成员 / member not found")

        is_self = actor_user_id == target_user_id
        if is_self:
            if target.role == "owner":
                owners = int(
                    db.scalar(
                        select(func.count())
                        .select_from(SpaceMember)
                        .where(SpaceMember.space_id == space_id, SpaceMember.role == "owner")
                    )
                    or 0
                )
                if owners <= 1:
                    raise Invalid("创建者不能直接退出空间，请先转让创建者身份或删除空间 / owner cannot leave; transfer ownership or delete space")
        else:
            if is_system_admin or actor_role == "owner":
                if target.role == "owner":
                    raise Invalid("不能移除空间创建者 / cannot remove space owner")
            elif actor_role == "admin":
                if target.role not in ("member", "viewer"):
                    raise SpacePermissionDenied("管理员只能移除普通成员 / admin can only remove regular members")
            else:
                raise SpacePermissionDenied("无权移除其他成员 / permission denied")

        now = clock.now()
        db.execute(text("""INSERT INTO core.space_removals VALUES (:sid, :uid, :at)
                            ON CONFLICT (space_id,user_id) DO UPDATE SET removed_at=excluded.removed_at"""),
                   dict(sid=space_id, uid=target_user_id, at=now))
        schema = space_schema_for(space_id)
        db.execute(
            text(
                f"UPDATE {schema}.conversation_ingest_streams SET revoked_at = :now "
                "WHERE created_by_user_id = :uid AND revoked_at IS NULL"
            ),
            {"now": now, "uid": target_user_id},
        )
        from .agents import revoke_member_participations
        revoke_member_participations(db, space_id, target_user_id)
        db.delete(target)
        db.flush()
        return {"ok": True, "space_id": space_id, "removed_user_id": target_user_id}


def create_invite(
    space_id: int,
    actor_user_id: int,
    *,
    include_signup: bool = False,
    role: str = "member",
    max_uses: int = 1,
    expires_in_hours: int = 168,
    note: str = "",
    offer_my_agents: bool = False,
    require_agents: bool = False,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    if role not in INVITE_ROLES:
        raise Invalid("邀请角色仅支持 member、viewer 或 admin / invalid role")
    if max_uses < 1 or max_uses > MAX_SPACE_MEMBERS:
        raise Invalid(f"最大使用次数须在 1–{MAX_SPACE_MEMBERS} 之间 / max_uses must be 1..{MAX_SPACE_MEMBERS}")
    if expires_in_hours < 1 or expires_in_hours > 720:
        raise Invalid("有效期须在 1–720 小时之间 / expires_in_hours must be 1..720")
    clean_note = (note or "").strip()[:200]

    with control_session() as db:
        sp, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        actor_role = mem.role if mem is not None else None
        if not is_system_admin and actor_role not in ("owner", "admin"):
            raise SpacePermissionDenied("需要空间创建者或管理员权限 / owner or admin role required")
        if role == "admin" and not is_system_admin and actor_role != "owner":
            raise SpacePermissionDenied("仅空间创建者可生成管理员邀请链接 / only owner can invite admins")
        if sp.status != "active":
            raise Invalid("空间尚未就绪 / space is not active")
        if sp.archived_at is not None:
            raise Invalid("项目已归档，无法添加成员 / Archived project is read-only")

        now = clock.now()
        active_cnt = int(
            db.scalar(
                select(func.count())
                .select_from(SpaceInvite)
                .where(
                    SpaceInvite.space_id == space_id,
                    SpaceInvite.revoked_at.is_(None),
                    SpaceInvite.expires_at > now,
                    SpaceInvite.use_count < SpaceInvite.max_uses,
                )
            )
            or 0
        )
        if active_cnt >= MAX_ACTIVE_INVITES:
            raise Invalid(f"活跃邀请链接已达上限（{MAX_ACTIVE_INVITES} 条），请先撤销旧链接 / too many active invites")

        if sp.kind == "external_room" and (actor_role != "owner" or role == "admin"):
            raise SpacePermissionDenied("只有本人可发出独立工作区邀请，且不可授予管理权限")
        if role == "external" and sp.kind != "external_group":
            raise Invalid("只能从外部协作组发出外部成员邀请")
        if offer_my_agents and role != "external":
            raise Invalid("仅外部成员邀请支持提供智能体")
        from .external_members import offered_tokens
        offers = offered_tokens(db, sp.id, actor_user_id) if offer_my_agents else None
        if require_agents and not offers:
            raise Invalid("没有可提供的智能体。请检查你在本组共享的智能体是否已连接、接收任务且未到期。"
                          " / No eligible agents. Check your shared agents' connection, availability and expiration.")
        secret = random_token(SPACE_INVITE_PREFIX)
        inv = SpaceInvite(
            space_id=space_id,
            token_hash=sha256_hex(secret),
            role=role,
            max_uses=max_uses,
            expires_at=now + timedelta(hours=expires_in_hours),
            created_by_user_id=actor_user_id,
            note=clean_note,
            offered_tokens=offers,
        )
        db.add(inv)
        db.flush()
        if include_signup:
            from .users import check_signup_capacity
            issuer = db.get(User, actor_user_id)
            if (not issuer or issuer.role != "admin" or issuer.status != "active" or issuer.disabled_at
                    or actor_role not in ("owner", "admin") or sp.kind != "project" or role not in ("viewer", "member")):
                raise SpacePermissionDenied("仅系统管理员可为普通项目成员附带注册邀请")
            if max_uses > sp.max_members - _member_count(db, sp.id):
                raise SpaceFull("注册名额超过项目剩余席位")
            check_signup_capacity(db)
            # One secret, two independently counted grants. No plaintext is persisted.
            db.add(SignupInvitation(token_hash=inv.token_hash, created_by_user_id=actor_user_id,
                                    max_uses=max_uses, expires_at=inv.expires_at,
                                    note=f"项目邀请 · {sp.name}"[:200]))
            db.flush()
        return {"invite": {**invite_dict(inv), "include_signup": include_signup}, "secret": secret}


def revoke_invite(
    space_id: int,
    actor_user_id: int,
    invite_id: str,
    *,
    is_system_admin: bool = False,
) -> dict[str, Any]:
    with control_session() as db:
        _, mem = _require_space_and_membership(db, space_id, actor_user_id, is_system_admin=is_system_admin, lock=True)
        actor_role = mem.role if mem is not None else None
        if not is_system_admin and actor_role not in ("owner", "admin"):
            raise SpacePermissionDenied("需要空间创建者或管理员权限 / owner or admin role required")
        inv = db.scalar(select(SpaceInvite).where(SpaceInvite.id == invite_id, SpaceInvite.space_id == space_id).with_for_update())
        if inv is None:
            raise NotFound("邀请链接不存在 / invite not found")
        if inv.revoked_at is None:
            if inv.role == "external":
                from .external_members import withdraw_pending
                withdraw_pending(db, inv)
            inv.revoked_at = clock.now()
            signup = db.scalar(select(SignupInvitation).where(
                SignupInvitation.token_hash == inv.token_hash).with_for_update())
            if signup and signup.revoked_at is None:
                signup.revoked_at = inv.revoked_at
            db.flush()
        return invite_dict(inv)


def _lookup_invite(db: Session, secret: str, *, lock: bool = False) -> SpaceInvite:
    raw = (secret or "").strip()
    if not SPACE_INVITE_RE.fullmatch(raw):
        raise SpaceInviteGone("邀请链接无效或已失效 / invalid or expired invite")
    stmt = select(SpaceInvite).where(SpaceInvite.token_hash == sha256_hex(raw))
    if lock:
        stmt = stmt.with_for_update()
    inv = db.scalar(stmt)
    if inv is None or _invite_state(inv) != "open":
        raise SpaceInviteGone("邀请链接已过期、被撤销或已用完 / invite expired, revoked, or exhausted")
    issuer = db.get(User, inv.created_by_user_id) if inv.created_by_user_id else None
    member = db.get(SpaceMember, (inv.space_id, issuer.id)) if issuer else None
    if (not issuer or issuer.status != "active" or issuer.disabled_at or not member
            or member.joined_at > inv.created_at or member.role not in ("owner", "admin")
            or (inv.role == "admin" and member.role != "owner")):
        raise SpaceInviteGone("邀请已失效 / Invitation no longer authorized")
    if inv.role == "external" and db.get(Space, inv.space_id).kind != "external_group":
        raise SpaceInviteGone("外部协作组邀请已失效")
    return inv


def signup_allowed(db: Session, secret: str, *, lock: bool = True) -> bool:
    sid = db.scalar(select(SpaceInvite.space_id).where(SpaceInvite.token_hash == sha256_hex(secret)))
    sp = db.get(Space, sid, with_for_update=lock) if sid else None
    if not sp or sp.kind != "project" or sp.status != "active" or sp.archived_at:
        return False
    try:
        inv = _lookup_invite(db, secret, lock=lock)
    except SpaceInviteGone:
        return False
    return (inv.role in ("viewer", "member") and db.get(User, inv.created_by_user_id).role == "admin"
            and _member_count(db, sp.id) < sp.max_members)


def preview_invite(secret: str) -> dict[str, Any]:
    with control_session() as db:
        inv = _lookup_invite(db, secret)
        sp = db.get(Space, inv.space_id)
        if sp is None or sp.status != "active" or sp.archived_at is not None:
            raise SpaceInviteGone("目标项目空间已不可用 / target space is unavailable")
        external = inv.role == "external"
        if external:
            from .external_members import live_offers
            live_offers(db, inv)
        cur = 0 if external else _member_count(db, sp.id)
        signup = db.scalar(select(SignupInvitation).where(SignupInvitation.token_hash == inv.token_hash))
        return {
            "include_signup": bool(signup and signup.revoked_at is None and signup.expires_at > clock.now()
                                   and signup.use_count < signup.max_uses and signup_allowed(db, secret, lock=False)),
            "space_id": sp.id,
            "space_kind": sp.kind or "project",
            "space_name": sp.name,
            "space_description": "" if external else sp.description,
            "role": inv.role,
            "note": inv.note,
            "member_count": cur,
            "max_members": 0 if external else sp.max_members,
            "is_full": False if external else cur >= sp.max_members,
            "uses_left": 1 if external else max(0, inv.max_uses - inv.use_count),
            "expires_at": iso(inv.expires_at),
        }


def accept_invite(secret: str, user_id: int, *, settings: Settings | None = None,
                  expected_space_id: int | None = None) -> dict[str, Any]:
    result = _accept_invite(secret, user_id, settings=settings, expected_space_id=expected_space_id)
    if "provision" in result:
        room = result["space"]
        room["status"] = _wait_or_provision_space(settings, room["id"], result.pop("provision"))
    return result


def _accept_invite(secret: str, user_id: int, *, settings: Settings | None,
                   expected_space_id: int | None = None) -> dict[str, Any]:
    with control_session() as db:
        # Resolve only the target first. Membership changes take this same space lock.
        sid = db.scalar(select(SpaceInvite.space_id).where(
            SpaceInvite.token_hash == sha256_hex((secret or "").strip())))
        sp = db.scalar(select(Space).where(Space.id == sid).with_for_update())
        # Re-read authorization after acquiring the lock, never before waiting for it.
        inv = _lookup_invite(db, secret, lock=True)
        if expected_space_id is not None and inv.space_id != expected_space_id:
            raise Invalid("邀请与所选空间不一致，请重新打开邀请 / Invitation target mismatch")
        if sp is None or sp.status != "active" or sp.archived_at is not None:
            raise SpaceInviteGone("目标项目空间已不可用 / target space is unavailable")
        u = db.get(User, user_id)
        if u is None or u.status != "active" or u.disabled_at is not None:
            raise SpacePermissionDenied("账号不可用 / account inactive")

        if inv.role == "external":
            from .external_members import accept_external
            return accept_external(db, settings, sp, inv, user_id)

        existing = db.scalar(select(SpaceMember).where(SpaceMember.space_id == sp.id, SpaceMember.user_id == user_id))
        if existing is not None:
            cur = _member_count(db, sp.id)
            return {
                "already_member": True,
                "space": _space_summary(sp, role=existing.role, member_count=cur),
            }

        cur = _member_count(db, sp.id)
        if cur >= sp.max_members:
            raise SpaceFull(f"项目空间已满员（{sp.max_members}/{sp.max_members} 人）/ space is full")

        removed = db.scalar(text("SELECT removed_at FROM core.space_removals WHERE space_id=:sid AND user_id=:uid"),
                            dict(sid=sp.id, uid=user_id))
        if removed and removed >= inv.created_at:
            raise SpaceInviteGone("请索取新的邀请 / Request a new invitation")
        db.add(SpaceMember(space_id=sp.id, user_id=user_id, role=inv.role))
        inv.use_count += 1
        db.flush()
        return {
            "already_member": False,
            "space": _space_summary(sp, role=inv.role, member_count=cur + 1),
        }
