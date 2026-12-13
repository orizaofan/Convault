"""Runtime self-host defaults (`core.system_settings`) & new-user onboarding/bot-risk acknowledgment.

Environment variables (`DEFAULT_USER_QUOTA_BYTES`, `DEFAULT_SPACE_QUOTA_BYTES`) set the out-of-the-box
defaults on fresh self-hosted deployments, while admins can adjust them live in the web UI without
restarting containers.
"""

from __future__ import annotations

from typing import Any

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import control_session
from ..models import SystemSetting, User
from ..security.auth import app_origin
from .conversations import Invalid, NotFound

KEY_DEFAULT_USER_QUOTA = "default_user_quota_bytes"
KEY_DEFAULT_SPACE_QUOTA = "default_space_quota_bytes"
KEY_REQUIRE_INVITE = "require_invite"
MAX_QUOTA_BYTES = 1024 * (1024**4)  # 1 PiB sanity bound


def _read_bool_setting(db: Session, key: str, fallback: bool) -> bool:
    row = db.get(SystemSetting, key)
    if row is not None and isinstance(row.value, dict) and isinstance(row.value.get("enabled"), bool):
        return bool(row.value["enabled"])
    return bool(fallback)


def registration_requires_invite(db: Session | None = None) -> bool:
    """Whether new password / Google registrations require an admin signup invitation (default True)."""
    if db is not None:
        return _read_bool_setting(db, KEY_REQUIRE_INVITE, True)
    with control_session() as cdb:
        return _read_bool_setting(cdb, KEY_REQUIRE_INVITE, True)


def get_registration_policy() -> dict[str, bool]:
    return {"require_invite": registration_requires_invite()}


def update_registration_policy(require_invite: bool) -> dict[str, bool]:
    now = clock.now()
    val = bool(require_invite)
    with control_session() as db:
        stmt = (
            pg_insert(SystemSetting)
            .values(key=KEY_REQUIRE_INVITE, value={"enabled": val}, updated_at=now)
            .on_conflict_do_update(
                index_elements=[SystemSetting.key],
                set_={"value": {"enabled": val}, "updated_at": now},
            )
        )
        db.execute(stmt)
    return {"require_invite": val}


def _read_int_setting(db: Session, key: str, fallback: int) -> int:
    row = db.get(SystemSetting, key)
    if row is not None and isinstance(row.value, dict) and isinstance(row.value.get("bytes"), int):
        v = int(row.value["bytes"])
        if v >= 0:
            return v
    return max(0, int(fallback))


def effective_default_user_quota(db: Session, settings: Settings) -> int:
    """Quota in bytes assigned to newly invited / registered users when no per-invite quota is set.

    Preserve `0` (unlimited); `None` on a user means inherit the global fallback.
    """
    val = _read_int_setting(db, KEY_DEFAULT_USER_QUOTA, settings.default_user_quota_bytes)
    return val


def effective_default_space_quota(db: Session, settings: Settings) -> int:
    """Quota in bytes assigned to newly created shared project spaces when no explicit quota is passed.

    Preserve `0` (unlimited); `None` on a space means inherit the global fallback.
    """
    val = _read_int_setting(db, KEY_DEFAULT_SPACE_QUOTA, settings.default_space_quota_bytes)
    return val


def get_self_host_settings(settings: Settings) -> dict[str, Any]:
    with control_session() as db:
        user_q = _read_int_setting(db, KEY_DEFAULT_USER_QUOTA, settings.default_user_quota_bytes)
        space_q = _read_int_setting(db, KEY_DEFAULT_SPACE_QUOTA, settings.default_space_quota_bytes)
        require_inv = _read_bool_setting(db, KEY_REQUIRE_INVITE, True)
    origin = app_origin(settings)
    cid = (settings.google_client_id or "").strip() or None
    return {
        "public_base_url": settings.public_base_url,
        "mcp_url": f"{settings.public_base_url}/mcp",
        "default_user_quota_bytes": user_q,
        "default_space_quota_bytes": space_q,
        "require_invite": require_inv,
        "global_fallback_quota_bytes": int(settings.storage_quota_bytes),
        "google_oauth": {
            "enabled": settings.google_oauth_enabled,
            "client_id": cid,
            "javascript_origin": origin,
            "callback_url": f"{origin}/api/auth/google/callback",
            "allowed_domains": sorted(settings.google_allowed_domain_set),
            "allowed_emails_count": len(settings.google_allowed_email_set),
        },
    }


def update_self_host_settings(
    settings: Settings,
    *,
    default_user_quota_bytes: int | None = None,
    default_space_quota_bytes: int | None = None,
    require_invite: bool | None = None,
) -> dict[str, Any]:
    now = clock.now()
    updates: list[tuple[str, dict[str, Any]]] = []
    if default_user_quota_bytes is not None:
        if default_user_quota_bytes < 0 or default_user_quota_bytes > MAX_QUOTA_BYTES:
            raise Invalid("受邀用户默认配额须为非负整数 / default_user_quota_bytes must be >= 0")
        updates.append((KEY_DEFAULT_USER_QUOTA, {"bytes": int(default_user_quota_bytes)}))
    if default_space_quota_bytes is not None:
        if default_space_quota_bytes < 0 or default_space_quota_bytes > MAX_QUOTA_BYTES:
            raise Invalid("共享空间默认配额须为非负整数 / default_space_quota_bytes must be >= 0")
        updates.append((KEY_DEFAULT_SPACE_QUOTA, {"bytes": int(default_space_quota_bytes)}))
    if require_invite is not None:
        updates.append((KEY_REQUIRE_INVITE, {"enabled": bool(require_invite)}))

    if updates:
        with control_session() as db:
            for key, val in updates:
                stmt = (
                    pg_insert(SystemSetting)
                    .values(key=key, value=val, updated_at=now)
                    .on_conflict_do_update(
                        index_elements=[SystemSetting.key],
                        set_={"value": val, "updated_at": now},
                    )
                )
                db.execute(stmt)
    return get_self_host_settings(settings)


def acknowledge_onboarding(
    user_id: int,
    *,
    complete_onboarding: bool = True,
    ack_bot_risk: bool = True,
) -> dict[str, Any]:
    now = clock.now()
    with control_session() as db:
        u = db.get(User, user_id, with_for_update=True)
        if u is None or u.disabled_at is not None:
            raise NotFound("用户不存在 / user not found")
        if complete_onboarding and u.onboarding_completed_at is None:
            u.onboarding_completed_at = now
        if ack_bot_risk and u.bot_risk_ack_at is None:
            u.bot_risk_ack_at = now
        return {
            "ok": True,
            "onboarding_pending": u.onboarding_completed_at is None and u.role != "admin",
            "bot_risk_ack": u.bot_risk_ack_at is not None,
        }
