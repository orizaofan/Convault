"""Multi-user account management & invitation-only signup (`core.users`, `core.signup_invitations`).

New users never self-register publicly. An admin either:
  1. creates an invitation link (`cvr_...`) and shares it out-of-band; the recipient visits
     `/#/join/<secret>` and chooses a username + password; or
  2. creates a user directly in Settings -> 用户管理 (or via `python -m app.cli create-user`).

Schema provisioning is delegated to the dedicated `provisioner` container via `pg_notify`
(`convault_provision`) so `app` keeps zero DDL privileges (in tests, `settings.inline_provisioning`
runs provisioning synchronously in-process).
"""

from __future__ import annotations

import re
import time
from datetime import timedelta
from typing import Any

from sqlalchemy import func, select, text, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import control_session, tenant_schema_for, tenant_session
from ..models import Attachment, Conversation, SignupInvitation, User, WebSession, new_tenant_key
from ..provisioner import CHANNEL as PROVISION_CHANNEL, provision_user_schema
from ..security import SIGNUP_INVITE_PREFIX, hash_password, random_token, revoke_user_download_grants, sha256_hex
from .avatars import avatar_url_for
from .conversations import Invalid, NotFound, iso
from .system_settings import effective_default_user_quota

USERNAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._-]{1,49}$")
INVITE_SECRET_RE = re.compile(r"^cv[rp]_[A-Za-z0-9_\-]{20,}$")
JOIN_HOURS = (1, 24, 168, 720)
MAX_USES = 20
MAX_ACTIVE_INVITES = 50
PROVISION_WAIT_SECONDS = 5.0


class InviteGone(Exception):
    """Expired, revoked, or exhausted signup invitation (HTTP 410)."""


def validate_username(raw: str) -> str:
    u = (raw or "").strip()
    if not USERNAME_RE.fullmatch(u):
        raise Invalid("用户名需为 2–50 位字母、数字、点、下划线或连字符，且以字母或数字开头 / invalid username")
    return u


_clean_username = validate_username


def _check_password(pw: str) -> str:
    if not pw or len(pw) < 10 or len(pw) > 500:
        raise Invalid("密码长度需在 10–500 个字符之间 / password must be 10-500 characters")
    return pw


def _invite_state(inv: SignupInvitation) -> str:
    if inv.revoked_at is not None:
        return "revoked"
    if inv.expires_at <= clock.now():
        return "expired"
    if inv.use_count >= inv.max_uses:
        return "used"
    return "open"


def invite_dict(inv: SignupInvitation) -> dict[str, Any]:
    return {
        "id": inv.id,
        "state": _invite_state(inv),
        "note": inv.note,
        "max_uses": inv.max_uses,
        "use_count": inv.use_count,
        "uses_left": max(0, inv.max_uses - inv.use_count),
        "default_quota_bytes": inv.default_quota_bytes,
        "created_at": iso(inv.created_at),
        "expires_at": iso(inv.expires_at),
        "revoked_at": iso(inv.revoked_at),
    }


def user_summary(u: User, *, stats: dict[str, int] | None = None) -> dict[str, Any]:
    return {
        "id": u.id,
        "username": u.username,
        "role": u.role,
        "status": u.status,
        "disabled": u.disabled_at is not None,
        "disabled_at": iso(u.disabled_at),
        "tenant_schema": u.tenant_schema,
        "storage_quota_bytes": u.storage_quota_bytes,
        "avatar_url": avatar_url_for(u.id, u.avatar_rev),
        "google_email": u.google_email,
        "created_at": iso(u.created_at),
        **(stats or {}),
    }


def _tenant_stats(user_id: int, tenant_schema: str, status: str) -> dict[str, int]:
    """Metadata-only aggregate counts for admin overview (never exposes titles or content)."""
    if status != "active":
        return {"conversation_count": 0, "attachment_bytes": 0}
    try:
        with tenant_session(user_id, tenant_schema) as tdb:
            convs = int(
                tdb.scalar(select(func.count()).select_from(Conversation).where(Conversation.deleted_at.is_(None))) or 0
            )
            att_bytes = int(
                tdb.scalar(select(func.coalesce(func.sum(Attachment.size_bytes), 0)).where(Attachment.status != "deleted"))
                or 0
            )
            return {"conversation_count": convs, "attachment_bytes": att_bytes}
    except Exception:  # noqa: BLE001
        return {"conversation_count": 0, "attachment_bytes": 0}


def list_users() -> list[dict[str, Any]]:
    with control_session() as db:
        rows = [
            (user_summary(u), u.id, u.tenant_schema, u.status)
            for u in db.scalars(select(User).order_by(User.id))
        ]
    return [{**summary, **_tenant_stats(uid, schema, status)} for summary, uid, schema, status in rows]


def _wait_or_provision(settings: Settings, user_id: int, schema: str) -> str:
    if settings.inline_provisioning:
        provision_user_schema(settings.database_url, user_id, schema)
        return "active"
    deadline = time.monotonic() + PROVISION_WAIT_SECONDS
    while time.monotonic() < deadline:
        with control_session() as db:
            st = db.scalar(select(User.status).where(User.id == user_id))
            if st and st != "provisioning":
                return st
        time.sleep(0.1)
    return "provisioning"


def _notify_provisioner(db: Session, user_id: int) -> None:
    try:
        with db.begin_nested():
            db.execute(text("SELECT pg_notify(:ch, :pl)"), {"ch": PROVISION_CHANNEL, "pl": str(user_id)})
    except Exception:  # noqa: BLE001
        pass


def admin_create_user(
    settings: Settings,
    *,
    username: str,
    password: str,
    role: str = "user",
    storage_quota_bytes: int | None = None,
) -> dict[str, Any]:
    clean = _clean_username(username)
    _check_password(password)
    if role not in ("admin", "user"):
        raise Invalid("role must be 'admin' or 'user'")
    if storage_quota_bytes is not None and storage_quota_bytes < 0:
        raise Invalid("storage_quota_bytes must be >= 0")

    try:
        with control_session() as db:
            if db.scalar(select(User.id).where(func.lower(User.username) == clean.lower())):
                raise Invalid("该用户名已存在 / username already exists")
            eff_quota = (
                storage_quota_bytes
                if storage_quota_bytes is not None
                else (effective_default_user_quota(db, settings) if role == "user" else None)
            )
            u = User(
                username=clean,
                password_hash=hash_password(password),
                role=role,
                status="provisioning",
                tenant_schema="__pending__",
                tenant_key=new_tenant_key(),
                storage_quota_bytes=eff_quota,
            )
            db.add(u)
            db.flush()
            u.tenant_schema = tenant_schema_for(u.id)
            db.flush()
            uid, schema = u.id, u.tenant_schema
            _notify_provisioner(db, uid)
    except IntegrityError:
        raise Invalid("该用户名已存在 / username already exists") from None

    _wait_or_provision(settings, uid, schema)
    with control_session() as db:
        u = db.get(User, uid)
        assert u is not None
        out = user_summary(u)
        st = u.status
    return {**out, **_tenant_stats(uid, schema, st)}


def admin_update_user(
    actor_user_id: int,
    target_user_id: int,
    *,
    disabled: bool | None = None,
    role: str | None = None,
    storage_quota_bytes: int | None = None,
    clear_quota: bool = False,
    new_password: str | None = None,
) -> dict[str, Any]:
    revoke_grants = False
    with control_session() as db:
        u = db.scalar(select(User).where(User.id == target_user_id).with_for_update())
        if u is None:
            raise NotFound("用户不存在 / user not found")
        if disabled is not None:
            if disabled and u.id == actor_user_id:
                raise Invalid("不能停用当前登录的管理员账号 / cannot disable your own admin account")
            if disabled and u.disabled_at is None:
                now = clock.now()
                u.disabled_at = now
                revoke_grants = True
                db.execute(
                    update(WebSession)
                    .where(WebSession.user_id == u.id, WebSession.revoked_at.is_(None))
                    .values(revoked_at=now)
                )
            elif not disabled and u.disabled_at is not None:
                u.disabled_at = None
        if role is not None:
            if role not in ("admin", "user"):
                raise Invalid("role must be 'admin' or 'user'")
            if u.id == actor_user_id and role != "admin":
                raise Invalid("不能降级当前管理员账号 / cannot demote your own admin account")
            u.role = role
        if clear_quota:
            u.storage_quota_bytes = None
        elif storage_quota_bytes is not None:
            if storage_quota_bytes < 0:
                raise Invalid("storage_quota_bytes must be >= 0")
            u.storage_quota_bytes = storage_quota_bytes
        if new_password is not None:
            _check_password(new_password)
            now = clock.now()
            u.password_hash = hash_password(new_password)
            u.has_password = True
            u.password_changed_at = now
            revoke_grants = True
            db.execute(
                update(WebSession)
                .where(WebSession.user_id == u.id, WebSession.revoked_at.is_(None))
                .values(revoked_at=now)
            )
        db.flush()
        out = user_summary(u)
        uid, schema, st = u.id, u.tenant_schema, u.status
    if revoke_grants:
        revoke_user_download_grants(uid, schema, st)
    return {**out, **_tenant_stats(uid, schema, st)}


# --------------------------------------------------------------- signup invites


def check_signup_capacity(db: Session) -> None:
    active = db.scalar(
        select(func.count()).select_from(SignupInvitation).where(
            SignupInvitation.revoked_at.is_(None),
            SignupInvitation.expires_at > clock.now(),
            SignupInvitation.use_count < SignupInvitation.max_uses,
        )
    )
    if active >= MAX_ACTIVE_INVITES:
        raise Invalid("有效注册邀请过多，请先撤销不用的 / too many open signup invitations")


def create_signup_invite(
    settings: Settings,
    created_by_user_id: int,
    *,
    hours: int = 24,
    max_uses: int = 1,
    note: str | None = None,
    default_quota_bytes: int | None = None,
) -> dict[str, Any]:
    if hours not in JOIN_HOURS:
        raise Invalid(f"hours must be one of {JOIN_HOURS}")
    if not 1 <= max_uses <= MAX_USES:
        raise Invalid(f"max_uses must be 1-{MAX_USES}")
    if default_quota_bytes is not None and default_quota_bytes < 0:
        raise Invalid("default_quota_bytes must be >= 0")
    clean_note = (note or "").strip()[:200] or None

    with control_session() as db:
        check_signup_capacity(db)
        raw = random_token(SIGNUP_INVITE_PREFIX)
        inv = SignupInvitation(
            token_hash=sha256_hex(raw),
            created_by_user_id=created_by_user_id,
            note=clean_note,
            max_uses=max_uses,
            # None inherits the runtime default when redeemed; explicit 0 stays unlimited.
            default_quota_bytes=default_quota_bytes,
            expires_at=clock.now() + timedelta(hours=hours),
        )
        db.add(inv)
        db.flush()
        return {**invite_dict(inv), "secret": raw, "url": f"{settings.public_base_url}/#/join/{raw}"}


def list_signup_invites() -> list[dict[str, Any]]:
    with control_session() as db:
        rows = list(db.scalars(select(SignupInvitation).order_by(SignupInvitation.created_at.desc()).limit(100)))
    return [invite_dict(r) for r in rows]


def revoke_signup_invite(invite_id: str) -> dict[str, Any]:
    with control_session() as db:
        inv = db.scalar(select(SignupInvitation).where(SignupInvitation.id == invite_id).with_for_update())
        if inv is None:
            raise NotFound("注册邀请不存在 / signup invitation not found")
        if inv.revoked_at is None:
            inv.revoked_at = clock.now()
        db.flush()
        return invite_dict(inv)


def preview_signup_invite(secret: str) -> dict[str, Any]:
    clean = (secret or "").strip()
    if not INVITE_SECRET_RE.fullmatch(clean):
        raise NotFound("注册邀请不存在 / signup invitation not found")
    with control_session() as db:
        inv = db.scalar(select(SignupInvitation).where(SignupInvitation.token_hash == sha256_hex(clean)))
        if inv is None:
            raise NotFound("注册邀请不存在 / signup invitation not found")
        state = _invite_state(inv)
        if state == "open" and clean.startswith("cvp_"):
            from .spaces import signup_allowed
            if not signup_allowed(db, clean, lock=False):
                state = "revoked"
        return {
            "state": state,
            "note": inv.note,
            "uses_left": max(0, inv.max_uses - inv.use_count),
            "expires_at": iso(inv.expires_at),
        }


def signup_invitation(db: Session, secret: str | None) -> SignupInvitation | None:
    """Lock and validate a supplied invite, or enforce the server's registration policy."""
    from .system_settings import registration_requires_invite

    if not secret:
        if registration_requires_invite(db):
            raise InviteGone("请使用管理员提供的注册邀请 / a signup invitation is required")
        return None
    if not INVITE_SECRET_RE.fullmatch(secret):
        raise NotFound("注册邀请不存在 / signup invitation not found")
    # Combined credentials must pass both checks inside the signup transaction.
    # Use the same lock order as accept/revoke (space, project invite, signup).
    if secret.startswith("cvp_"):
        from .spaces import signup_allowed
        if not signup_allowed(db, secret):
            raise InviteGone("项目邀请失效或已满员 / project invite unavailable")
    inv = db.scalar(select(SignupInvitation).where(SignupInvitation.token_hash == sha256_hex(secret)).with_for_update())
    if inv is None:
        raise NotFound("注册邀请不存在 / signup invitation not found")
    state = _invite_state(inv)
    if state != "open":
        raise InviteGone({"expired": "该注册邀请已过期 / invitation expired",
                          "revoked": "该注册邀请已被撤销 / invitation revoked",
                          "used": "该注册邀请已被使用完 / invitation used up"}[state])
    return inv


def register_with_invite(
    settings: Settings,
    *,
    invite_secret: str,
    username: str,
    password: str,
) -> tuple[int, str, str]:
    """Redeem a signup invite (or register openly when permitted), create user + notify provisioner."""
    clean_secret = (invite_secret or "").strip()
    if clean_secret and not INVITE_SECRET_RE.fullmatch(clean_secret):
        raise NotFound("注册邀请不存在 / signup invitation not found")
    clean_user = _clean_username(username)
    _check_password(password)

    try:
        with control_session() as db:
            inv = signup_invitation(db, clean_secret)
            if db.scalar(select(User.id).where(func.lower(User.username) == clean_user.lower())):
                raise Invalid("该用户名已被占用 / username already taken")
            eff_quota = (
                inv.default_quota_bytes
                if (inv is not None and inv.default_quota_bytes is not None)
                else effective_default_user_quota(db, settings)
            )
            u = User(
                username=clean_user,
                password_hash=hash_password(password),
                role="user",
                status="provisioning",
                tenant_schema="__pending__",
                tenant_key=new_tenant_key(),
                storage_quota_bytes=eff_quota,
            )
            db.add(u)
            db.flush()
            u.tenant_schema = tenant_schema_for(u.id)
            if inv is not None:
                inv.use_count += 1
            db.flush()
            uid, schema = u.id, u.tenant_schema
            _notify_provisioner(db, uid)
    except IntegrityError:
        raise Invalid("该用户名已被占用 / username already taken") from None

    status = _wait_or_provision(settings, uid, schema)
    return uid, clean_user, status


def personal_usage(db: Session, settings: Settings, user_id: int) -> dict[str, Any]:
    """Personal workspace storage & conversation summary for the signed-in user."""
    from .conversations import storage_breakdown

    u = db.get(User, user_id)
    quota = u.storage_quota_bytes if (u is not None and u.storage_quota_bytes is not None) else settings.storage_quota_bytes
    sb = storage_breakdown(db)
    convs = int(db.scalar(select(func.count()).select_from(Conversation).where(Conversation.deleted_at.is_(None))) or 0)
    return {
        "user_id": user_id,
        "username": u.username if u else None,
        "role": u.role if u else "user",
        "avatar_url": avatar_url_for(u.id, u.avatar_rev) if u else None,
        "avatar_source": u.avatar_source if u else None,
        "has_password": bool(u.has_password) if u else True,
        "google_email": u.google_email if u else None,
        "google_enabled": settings.google_oauth_enabled,
        "conversation_count": convs,
        "quota_bytes": quota,
        "storage": sb,
    }
