"""Tenant routing primitives: resolve which `u_<id>` schema an incoming request or credential targets.

All routing lookups execute inside `control_session()` (strictly `core.*` tables) and enforce
`User.status == 'active'` and `User.disabled_at IS NULL`, so a disabled or unprovisioned account
is blocked before any tenant schema is even entered.
"""

from __future__ import annotations

import re
import urllib.parse
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session
from starlette.requests import cookie_parser

from .config import Settings
from .db import TenantCtx, control_session, validate_tenant_schema
from .models import ImConnection, Space, SpaceMember, User, WebSession

# New multi-user credential format: `cv<type>_<8-char-tenant-key>_<random>`.
# All characters stay within [A-Za-z0-9_-], matching every existing redaction & validation regex.
_ROUTED_SECRET_RE = re.compile(r"^cv[tduislkq]_([a-z0-9]{8})_[A-Za-z0-9_-]{20,}$")
_LEGACY_SECRET_RE = re.compile(r"^cv[tduislk]_[A-Za-z0-9_-]{20,}$")
_PATH_SECRET_RE = re.compile(r"^/(?:dl|s|i|p)/([^/]+)")
_IM_WEBHOOK_RE = re.compile(r"^/api/im/webhooks/([^/]+)$")
SPACE_HEADER = b"x-convault-space"


def extract_tenant_key(secret: str | None) -> str | None:
    """Return the embedded 8-char `tenant_key` from a routed credential, or None for legacy tokens."""
    if not secret:
        return None
    m = _ROUTED_SECRET_RE.match(secret.strip())
    return m.group(1) if m else None


def _active_ctx(u: User | None) -> TenantCtx | None:
    if u is None or u.status != "active" or u.disabled_at is not None:
        return None
    return TenantCtx(user_id=u.id, schema=validate_tenant_schema(u.tenant_schema), actor_user_id=u.id)


def _active_space_ctx(s: Space | None, *, actor_user_id: int | None = None) -> TenantCtx | None:
    if s is None or s.status != "active":
        return None
    return TenantCtx(user_id=None, schema=validate_tenant_schema(s.tenant_schema), space_id=s.id, actor_user_id=actor_user_id, archived=s.archived_at is not None)


def legacy_tenant(db: Session) -> TenantCtx | None:
    """The account to which c0001 moved single-user data, irrespective of its current role."""
    return _active_ctx(db.scalar(select(User).where(User.legacy_tenant_owner)))


def im_connection_tenant(db: Session, conn: ImConnection | None) -> TenantCtx | None:
    if conn is None:
        return None
    if conn.target_user_id is None:
        return legacy_tenant(db)
    return _active_ctx(db.get(User, conn.target_user_id))


def resolve_tenant_for_secret(db: Session, secret: str | None) -> TenantCtx | None:
    """Resolve an active personal (`u_<id>`) or shared space (`s_<id>`) tenant from a credential.

    Routed secrets (`cv<x>_<8-char-key>_<rand>`) fail closed (return None) if the key does not belong
    to an active user or active shared space — they NEVER fall back to the admin tenant.
    """
    clean = (secret or "").strip()
    if not clean:
        return None
    tkey = extract_tenant_key(clean)
    if tkey is not None:
        u = db.scalar(select(User).where(User.tenant_key == tkey))
        if u is not None:
            return _active_ctx(u)
        s = db.scalar(select(Space).where(Space.tenant_key == tkey))
        return _active_space_ctx(s)
    # Pre-multi-user legacy credentials (issued before tenant_key existed) belong to the initial admin.
    if _LEGACY_SECRET_RE.match(clean):
        return legacy_tenant(db)
    return None


def _requested_space_id(scope: dict[str, Any], headers: list[tuple[bytes, bytes]]) -> int | None:
    raw = _header(headers, SPACE_HEADER)
    if not raw:
        qs = (scope.get("query_string") or b"").decode("latin-1")
        if qs:
            vals = urllib.parse.parse_qs(qs, keep_blank_values=False).get("space_id")
            if vals:
                raw = vals[0]
    if not raw:
        return None
    s = raw.strip()
    if s.isdigit():
        val = int(s)
        return val if val >= 1 else None
    return -1  # invalid non-numeric space selector -> fail closed


def resolve_tenant_for_session_raw(
    db: Session, raw_cookie: str | None, *, requested_space_id: int | None = None,
) -> TenantCtx | None:
    if not raw_cookie:
        return None
    from .security import sha256_hex

    s = db.get(WebSession, sha256_hex(raw_cookie))
    if s is None or s.revoked_at is not None:
        return None
    u = db.get(User, s.user_id)
    if u is None or u.status != "active" or u.disabled_at is not None:
        return None
    if requested_space_id is None:
        return _active_ctx(u)
    if requested_space_id < 1:
        return None
    mem = db.get(SpaceMember, (requested_space_id, u.id))
    if mem is None:
        return None
    sp = db.get(Space, requested_space_id)
    return _active_space_ctx(sp, actor_user_id=u.id)


def _header(headers: list[tuple[bytes, bytes]], name: bytes) -> str | None:
    for k, v in headers:
        if k.lower() == name:
            return v.decode("latin-1")
    return None


def _session_cookie_from_headers(headers: list[tuple[bytes, bytes]], secure_cookies: bool) -> str | None:
    from .security.auth import SECURE_SESSION_COOKIE, SESSION_COOKIE

    # Merge all Cookie headers (HTTP/2 may split them across frames) and parse identically to Starlette's request.cookies.
    parts = [v.decode("latin-1") for k, v in headers if k.lower() == b"cookie"]
    if not parts:
        return None
    cookies = cookie_parser("; ".join(parts))
    return cookies.get(SECURE_SESSION_COOKIE) or cookies.get(SESSION_COOKIE) or None


def resolve_asgi_tenant(scope: dict[str, Any], settings: Settings) -> TenantCtx | None:
    """Resolve the active tenant for an HTTP ASGI scope using `control_session()` only."""
    from .security import constant_time_eq
    from .security.auth import PREVIEW_AUTH_HEADER

    path: str = scope.get("path") or ""
    headers: list[tuple[bytes, bytes]] = scope.get("headers") or []

    # 1. Capability path secrets take precedence over any incidental Authorization header:
    #    /dl/{token}, /s/{secret}[/...], /i/{secret}, /p/{secret}
    m = _PATH_SECRET_RE.match(path)
    if m:
        with control_session() as db:
            return resolve_tenant_for_secret(db, m.group(1))

    # 2. Inbound IM webhooks: /api/im/webhooks/{connection_id}
    im_m = _IM_WEBHOOK_RE.match(path)
    if im_m:
        with control_session() as db:
            return im_connection_tenant(db, db.get(ImConnection, im_m.group(1)))

    # 3. Explicit Authorization: Bearer <cvt_... | cvu_...>
    auth = _header(headers, b"authorization")
    if auth:
        scheme, _, value = auth.partition(" ")
        if scheme.lower() == "bearer" and value.strip():
            with control_session() as db:
                origin = resolve_tenant_for_secret(db, value.strip())
            from .services.agent_access import route_bearer
            return route_bearer(origin, value.strip(), _requested_space_id(scope, headers), path)

    # 4. Design-preview trusted proxy header
    trust = settings.design_preview_trust_secret
    sent = _header(headers, PREVIEW_AUTH_HEADER.encode("latin-1"))
    if trust is not None and sent and constant_time_eq(sent, trust.get_secret_value()):
        with control_session() as db:
            return _active_ctx(db.scalar(select(User).where(User.role == "admin").order_by(User.id).limit(1)))

    # 5. Browser session cookie (personal space by default, or explicit space via X-Convault-Space / ?space_id=)
    raw_cookie = _session_cookie_from_headers(headers, settings.secure_cookies)
    if raw_cookie:
        req_space = _requested_space_id(scope, headers)
        # Control-plane /api/spaces*, /api/space-invites*, /api/org-invites*, /api/auth/*, /api/account/* & /api/users/* routes must still authenticate without a space schema.
        if path.startswith(("/api/spaces", "/api/agents", "/api/organizations", "/api/space-invites", "/api/org-invites", "/api/auth/", "/api/account/", "/api/users/")):
            req_space = None
        with control_session() as db:
            return resolve_tenant_for_session_raw(db, raw_cookie, requested_space_id=req_space)

    return None
