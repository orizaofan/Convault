"""Request authentication: web sessions (cookie + CSRF) and bearer API tokens.

Browser sessions
  * Over HTTPS the cookies use the `__Host-` prefix: Secure, Path=/ and no Domain, so a
    sibling subdomain (e.g. another *.example.com site) can neither set nor overwrite them.
  * The CSRF token is derived from the session secret (HMAC), not an independent random
    value, so a CSRF cookie planted by a sibling subdomain ("cookie tossing") is useless.
  * Unsafe requests authenticated by cookie must also come from the application's own
    origin (Origin header, or Sec-Fetch-Site when Origin is absent).
Bearer tokens (MCP/agents) carry no ambient authority, so they need none of this.
"""

from __future__ import annotations

import hashlib
import hmac
from dataclasses import dataclass
from datetime import datetime, timedelta
from urllib.parse import urlsplit

from fastapi import Depends, HTTPException, Request, Response
from starlette.requests import HTTPConnection
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from .. import clock
from ..config import Settings
from ..db import get_current_tenant, session_scope
from ..models import LoginThrottleEntry, Space, SpaceMember, User, WebSession
from .permissions import USER_PERMISSIONS, PermissionDenied
from . import (
    INGEST_KEY_PREFIX,
    LEASE_TOKEN_PREFIX,
    UPLOAD_GRANT_PREFIX,
    constant_time_eq,
    random_token,
    resolve_upload_grant,
    sha256_hex,
    _authorized_conversation_ids,
    token_conversation_ids,
    token_permissions,
    verify_api_token,
)

SESSION_COOKIE = "cv_session"  # plain-HTTP deployments (development, tests)
CSRF_COOKIE = "cv_csrf"
SECURE_SESSION_COOKIE = "__Host-cv_session"
SECURE_CSRF_COOKIE = "__Host-cv_csrf"
CSRF_HEADER = "x-csrf-token"
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def cookie_names(settings: Settings) -> tuple[str, str]:
    return (SECURE_SESSION_COOKIE, SECURE_CSRF_COOKIE) if settings.secure_cookies else (SESSION_COOKIE, CSRF_COOKIE)


def csrf_for(session_raw: str) -> str:
    return hmac.new(session_raw.encode(), b"convault-csrf-v1", hashlib.sha256).hexdigest()


def _session_raw(request: HTTPConnection) -> str | None:
    # Pre-`__Host-` sessions keep working; /api/auth/me moves them to the new cookie names.
    return request.cookies.get(SECURE_SESSION_COOKIE) or request.cookies.get(SESSION_COOKIE)


def app_origin(settings: Settings) -> str:
    u = urlsplit(settings.public_base_url)
    return f"{u.scheme}://{u.netloc}".lower()


def check_same_origin(request: HTTPConnection) -> None:
    """Reject cross-origin browser requests (sibling subdomains are cross-origin, though same-site)."""
    origin = request.headers.get("origin")
    if origin is not None:
        if origin.lower() != app_origin(request.app.state.settings):
            raise HTTPException(status_code=403, detail="cross-origin request rejected")
        return
    site = request.headers.get("sec-fetch-site")
    if site is not None and site not in ("same-origin", "none"):
        raise HTTPException(status_code=403, detail="cross-site request rejected")


@dataclass
class Principal:
    kind: str  # "user" | "token"
    user_id: int | None = None
    owner_user_id: int | None = None
    role: str = "user"  # "admin" | "user" (system role when kind == "user")
    username: str | None = None
    space_id: int | None = None
    space_role: str | None = None  # "owner" | "admin" | "member" when acting inside a shared space
    token_id: str | None = None
    session_id: str | None = None
    # Tokens: the conversations this token may access, resolved per request (None = all
    # conversations inside the active tenant schema).
    conversation_ids: frozenset[str] | None = None
    token_expires_at: datetime | None = None
    permissions: frozenset[str] = USER_PERMISSIONS
    token_name: str | None = None
    # Set when the request carried an upload capability (cvu_…) instead of the token itself: it
    # acts for its issuing token, but only on that one upload session's progress and chunks.
    upload_grant_id: str | None = None
    # Set when the request carried a conversation-scoped ingest key (cvk_…): append/upload-only on its conversation.
    ingest_stream_id: str | None = None

    @property
    def via(self) -> str:
        return "web" if self.kind == "user" else "api"

    @property
    def is_personal_user(self) -> bool:
        return self.kind == "user" and self.space_id is None

    @property
    def is_admin(self) -> bool:
        return self.kind == "user" and self.role == "admin"

    @property
    def can_manage_space(self) -> bool:
        """True in personal workspace or for owner/admin inside a shared project space."""
        return self.kind == "user" and (self.space_id is None or self.space_role in ("owner", "admin"))

    def allows(self, conversation_id: str) -> bool:
        return self.conversation_ids is None or conversation_id in self.conversation_ids

    def require(self, permission: str) -> None:
        if permission not in self.permissions:
            raise PermissionDenied(f"this token does not have the '{permission}' permission")


def _active_tenant_owner(db: Session) -> User | None:
    ctx = get_current_tenant()
    if ctx is None or ctx.user_id is None:
        return None
    u = db.get(User, ctx.user_id)
    if u is None or u.status != "active" or u.disabled_at is not None:
        return None
    return u


def _active_tenant_space(db: Session) -> Space | None:
    ctx = get_current_tenant()
    if ctx is None or ctx.space_id is None:
        return None
    sp = db.get(Space, ctx.space_id)
    if sp is None or sp.status != "active":
        return None
    return sp


def token_principal(db: Session, raw: str) -> Principal | None:
    ctx = get_current_tenant()
    if ctx is None:
        return None
    if ctx.space_id is not None:
        if _active_tenant_space(db) is None:
            return None
        owner_id = None
    else:
        owner = _active_tenant_owner(db)
        if owner is None:
            return None
        owner_id = owner.id
    tok = verify_api_token(db, raw)
    if tok is None and ctx.space_id is not None:
        from ..services.agent_access import bearer_project_token
        tok = bearer_project_token(db, raw)
    if tok is None:
        return None
    return Principal(
        kind="token", owner_user_id=owner_id, space_id=ctx.space_id, token_id=tok.id,
        conversation_ids=token_conversation_ids(db, tok),
        token_expires_at=tok.expires_at, permissions=token_permissions(db, tok), token_name=tok.name,
    )


def get_settings_dep(request: Request) -> Settings:
    return request.app.state.settings


def _bearer(request: Request) -> str | None:
    h = request.headers.get("authorization", "")
    if h[:7].lower() == "bearer ":
        return h[7:].strip()
    return None


def session_principal(request: HTTPConnection, db: Session) -> Principal | None:
    raw = _session_raw(request)
    if not raw:
        return None
    s = db.get(WebSession, sha256_hex(raw))
    now = clock.now()
    if s is None or s.revoked_at is not None or s.expires_at <= now:
        return None
    u = db.get(User, s.user_id)
    if u is None or u.status != "active" or u.disabled_at is not None:
        return None
    ctx = get_current_tenant()
    if ctx is None:
        return None
    if ctx.space_id is not None:
        if ctx.actor_user_id != u.id:
            return None
        sp = db.get(Space, ctx.space_id)
        if sp is None or sp.status != "active":
            return None
        mem = db.get(SpaceMember, (ctx.space_id, u.id))
        if mem is None:
            return None
        if (now - s.last_seen_at) > timedelta(minutes=5):
            s.last_seen_at = now
        return Principal(
            kind="user", user_id=u.id, owner_user_id=u.id, role=u.role, username=u.username,
            space_id=ctx.space_id, space_role=mem.role, session_id=s.id,
        )
    if ctx.user_id != u.id:
        return None
    if (now - s.last_seen_at) > timedelta(minutes=5):
        s.last_seen_at = now
    return Principal(kind="user", user_id=u.id, owner_user_id=u.id, role=u.role, username=u.username, session_id=s.id)


def _check_csrf(request: Request) -> None:
    if request.method in SAFE_METHODS:
        return
    check_same_origin(request)
    raw = _session_raw(request) or ""
    header = request.headers.get(CSRF_HEADER, "")
    if not raw or not header or not constant_time_eq(csrf_for(raw), header):
        raise HTTPException(status_code=403, detail="CSRF token missing or invalid")


PREVIEW_AUTH_HEADER = "x-convault-preview-auth"


def _preview_principal(request: Request, db: Session) -> Principal | None:
    """Design-preview copy only (design_preview_trust_secret set): the production proxy vouches for the
    signed-in user, so the request acts as this copy's own web user."""
    trust = request.app.state.settings.design_preview_trust_secret
    sent = request.headers.get(PREVIEW_AUTH_HEADER)
    if trust is None or not sent or not constant_time_eq(sent, trust.get_secret_value()):
        return None
    u = db.scalar(select(User).where(User.role == "admin").order_by(User.id).limit(1))
    if u is None or u.status != "active" or u.disabled_at is not None:
        return None
    ctx = get_current_tenant()
    if ctx is None or ctx.user_id != u.id:
        return None
    return Principal(kind="user", user_id=u.id, owner_user_id=u.id, role=u.role)


def authenticate(request: Request) -> Principal | None:
    """Resolve the caller using a short-lived DB session (no connection is held
    for the rest of the request, e.g. during long streamed uploads)."""
    with session_scope() as db:
        bearer = _bearer(request)
        if bearer is not None:
            if bearer.startswith(UPLOAD_GRANT_PREFIX):
                raise HTTPException(status_code=401, detail=CAPABILITY_ONLY_FOR_CHUNKS)
            if bearer.startswith(LEASE_TOKEN_PREFIX):
                raise HTTPException(
                    status_code=401,
                    detail="a lease token (cvl_…) only authorizes POST /api/work-runs/<its run_id>/heartbeat",
                )
            if bearer.startswith(INGEST_KEY_PREFIX):
                raise HTTPException(
                    status_code=401,
                    detail="an ingest key (cvk_…) only authorizes /api/conversations/<its conversation_id>/ingest/* endpoints",
                )
            return token_principal(db, bearer)
        preview = _preview_principal(request, db)
        if preview is not None:
            return preview
        p = session_principal(request, db)
    if p is not None:
        _check_csrf(request)
        read_post = request.method == "POST" and getattr(request.scope.get("route"), "path", None) in (
            "/api/messages/{message_id}/mention-seen", "/api/work-items/{work_item_id}/seen", "/api/attachments/{attachment_id}/download-url",
        )
        if p.space_role == "viewer" and request.method not in SAFE_METHODS and not read_post:
            raise HTTPException(403, "只读成员不能修改项目 / Read-only project")
    return p


def optional_principal(request: Request) -> Principal | None:
    return authenticate(request)


def require_reader(principal: Principal | None = Depends(optional_principal)) -> Principal:
    """Web user or API token. API tokens are read/export only."""
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required", headers={"WWW-Authenticate": "Bearer"})
    return principal


def require_uploader(principal: Principal | None = Depends(optional_principal)) -> Principal:
    """Upload sessions: the web user, or a token (which must hold upload_attachments; the upload
    service checks that, the token's scope and the session's owner on every stage)."""
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required", headers={"WWW-Authenticate": "Bearer"})
    if principal.kind == "token" and "upload_attachments" not in principal.permissions:
        raise HTTPException(status_code=403, detail="this token does not have the 'upload_attachments' permission")
    return principal


CAPABILITY_ONLY_FOR_CHUNKS = (
    "an upload capability (cvu_…) only authorizes GET /api/upload-sessions/<its upload_id> and PUT …/chunks/<offset> "
    "of that one upload; completing, attaching and everything else go through MCP")
CAPABILITY_INVALID = (
    "this upload capability is no longer valid: it expired, was replaced or revoked, or the upload is finished, "
    "cancelled or expired. Bytes already confirmed are kept: over MCP call renew_upload_capability(upload_id) "
    "(or continue_file_transfer) for a fresh one and resume from received_bytes")


def transfer_sender(upload_id: str, request: Request) -> Principal:
    """Upload progress and chunks: an upload capability for exactly this session, or the usual
    web session / bearer token (require_uploader). The capability is re-checked with the issuing
    token's current validity, permission and scope at every stage (services/uploads._authorize)."""
    bearer = _bearer(request)
    if bearer is None or not bearer.startswith(UPLOAD_GRANT_PREFIX):
        return require_uploader(authenticate(request))
    with session_scope() as db:
        g = resolve_upload_grant(db, bearer, upload_id)
        p = token_principal_by_id(db, g.issued_to_token_id) if g is not None and g.issued_to_token_id else None
        if p is None:
            raise HTTPException(status_code=401, detail=CAPABILITY_INVALID)
        p.upload_grant_id = g.id
    return require_uploader(p)


def run_heartbeat_sender(run_id: str, request: Request) -> tuple[Principal, str]:
    """Authenticate a background command heartbeat using only that attempt's `cvl_...` lease token."""
    import hmac
    from ..models import WorkRun
    from . import sha256_hex

    bearer = _bearer(request)
    if bearer is None or not bearer.startswith(LEASE_TOKEN_PREFIX):
        raise HTTPException(
            status_code=401,
            detail="Authentication required (Authorization: Bearer <lease_token>)",
            headers={"WWW-Authenticate": "Bearer"},
        )
    if get_current_tenant() is None:
        raise HTTPException(status_code=401, detail="invalid or expired lease_token")
    with session_scope() as db:
        r = db.execute(select(WorkRun.executor_token_id, WorkRun.lease_token_hash)
                       .where(WorkRun.id == run_id)).first()
        if (
            r is None
            or not r.lease_token_hash
            or not hmac.compare_digest(sha256_hex(bearer), r.lease_token_hash)
        ):
            raise HTTPException(status_code=401, detail="invalid or expired lease_token")
        # The write path checks the specific conversation under the item lock.
        p = token_principal_by_id(db, r.executor_token_id, include_conversations=False)
        if p is None or "execute_work" not in p.permissions:
            raise HTTPException(status_code=401, detail="executor access is no longer active")
    return p, bearer


def token_principal_by_id(db: Session, token_id: str, *, include_conversations: bool = True) -> Principal | None:
    from ..models import ApiToken

    ctx = get_current_tenant()
    if ctx is None:
        return None
    if ctx.space_id is not None:
        if _active_tenant_space(db) is None:
            return None
        owner_id = None
    else:
        owner = _active_tenant_owner(db)
        if owner is None:
            return None
        owner_id = owner.id
    tok = db.get(ApiToken, token_id)
    permissions = token_permissions(db, tok)
    if not permissions:
        return None
    return Principal(kind="token", owner_user_id=owner_id, space_id=ctx.space_id, token_id=tok.id,
                     conversation_ids=_authorized_conversation_ids(db, tok) if include_conversations else frozenset(),
                     token_expires_at=tok.expires_at, permissions=permissions, token_name=tok.name)


def require_user(principal: Principal | None = Depends(optional_principal)) -> Principal:
    """Web user only (all personal write operations and settings)."""
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    if principal.kind != "user":
        raise HTTPException(status_code=403, detail="This operation requires the web user session")
    return principal


def require_space_owner(principal: Principal = Depends(require_user)) -> Principal:
    if principal.space_id is not None and principal.space_role != "owner":
        raise HTTPException(403, "需要项目负责人授权 / Project owner required")
    return principal


def require_space_manager(principal: Principal = Depends(require_user)) -> Principal:
    """Web user in personal space, or owner/admin inside a shared project space."""
    if not principal.can_manage_space:
        raise HTTPException(status_code=403, detail="需要项目空间创建者或管理员权限 / Space owner or admin role required")
    return principal


def require_admin(principal: Principal | None = Depends(optional_principal)) -> Principal:
    """Admin web user only (user management, signup invites, global ops/staging/IM)."""
    if principal is None:
        raise HTTPException(status_code=401, detail="Authentication required")
    if principal.kind != "user" or principal.role != "admin":
        raise HTTPException(status_code=403, detail="Admin privileges required")
    return principal


# -------------------------------------------------------------- sessions


def set_session_cookies(response: Response, settings: Settings, raw: str, max_age: int) -> None:
    session_name, csrf_name = cookie_names(settings)
    response.set_cookie(session_name, raw, max_age=max_age, httponly=True, secure=settings.secure_cookies,
                        samesite="lax", path="/")
    # Readable by the page script (it echoes it in X-CSRF-Token); worthless without the session cookie.
    response.set_cookie(csrf_name, csrf_for(raw), max_age=max_age, httponly=False, secure=settings.secure_cookies,
                        samesite="strict", path="/")
    if settings.secure_cookies:  # drop pre-`__Host-` cookies
        response.delete_cookie(SESSION_COOKIE, path="/")
        response.delete_cookie(CSRF_COOKIE, path="/")


def start_session(db: Session, response: Response, settings: Settings, user_id: int, user_agent: str | None) -> None:
    raw = random_token()
    db.add(
        WebSession(
            id=sha256_hex(raw),
            user_id=user_id,
            expires_at=clock.now() + timedelta(hours=settings.session_ttl_hours),
            user_agent=(user_agent or "")[:300],
        )
    )
    set_session_cookies(response, settings, raw, settings.session_ttl_hours * 3600)


def refresh_session_cookies(db: Session, request: Request, response: Response, settings: Settings) -> None:
    """Re-issue the cookies of a valid session (moves old sessions to the current scheme)."""
    raw = _session_raw(request)
    s = db.get(WebSession, sha256_hex(raw)) if raw else None
    if s is None or s.revoked_at is not None or s.expires_at <= clock.now():
        return
    remaining = int((s.expires_at - clock.now()).total_seconds())
    if request.cookies.get(cookie_names(settings)[1]) != csrf_for(raw) or request.cookies.get(SESSION_COOKIE):
        set_session_cookies(response, settings, raw, remaining)


def end_session(db: Session, request: Request, response: Response) -> None:
    raw = _session_raw(request)
    if raw:
        s = db.get(WebSession, sha256_hex(raw))
        if s and s.revoked_at is None:
            s.revoked_at = clock.now()
    for name in (SESSION_COOKIE, CSRF_COOKIE):
        response.delete_cookie(name, path="/")
    for name in (SECURE_SESSION_COOKIE, SECURE_CSRF_COOKIE):
        response.delete_cookie(name, path="/", secure=True)


class LoginThrottle:
    """Failed-login throttle stored in PostgreSQL, so it holds across workers and restarts.

    Two buckets: the client address (as resolved by the trusted proxy chain) and a global one
    against distributed guessing. Crossing a bucket's threshold within the window locks it for
    a penalty that doubles with each repeated lock, capped (never permanent). A lock affects
    login only; existing sessions and API tokens keep working. `python -m app.cli unlock-login`
    clears all locks.
    """

    GLOBAL = "global"

    def __init__(self, settings: Settings):
        self.s = settings

    def _limits(self, key: str) -> tuple[int, int, int]:
        s = self.s
        if key == self.GLOBAL:
            return s.login_global_max_failures, s.login_global_lockout_seconds, s.login_global_lockout_max_seconds
        return s.login_max_failures, s.login_lockout_seconds, s.login_lockout_max_seconds

    @staticmethod
    def _user_key(client_address: str, clean: str) -> str:
        # A full IPv6 address plus a long username can exceed the 100-character key.
        pair = f"ip_user:{client_address}:{clean}"
        return pair if len(pair) <= 100 else "ip_user:" + hashlib.sha256(pair.encode()).hexdigest()

    def keys(self, client_address: str, username: str | None = None) -> list[str]:
        out = [f"ip:{client_address}", self.GLOBAL]
        if username:
            clean = username.strip().lower()[:60]
            if clean:
                # Pair per-user bucket with client IP so an unauthenticated remote attacker cannot DoS-lock arbitrary users.
                out.append(self._user_key(client_address, clean))
        return out

    def locked_for(self, db: Session, keys: list[str]) -> int:
        """Seconds until login is allowed again (0 = not locked)."""
        now = clock.now()
        wait = 0
        for e in db.scalars(select(LoginThrottleEntry).where(LoginThrottleEntry.key.in_(keys))):
            if e.locked_until and e.locked_until > now:
                wait = max(wait, int((e.locked_until - now).total_seconds()) + 1)
        return wait

    def fail(self, db: Session, keys: list[str]) -> None:
        now = clock.now()
        window = timedelta(seconds=self.s.login_failure_window_seconds)
        for key in keys:
            db.execute(pg_insert(LoginThrottleEntry).values(key=key, failures=0, window_start=now, lock_count=0)
                       .on_conflict_do_nothing(index_elements=["key"]))
            e = db.scalar(select(LoginThrottleEntry).where(LoginThrottleEntry.key == key).with_for_update())
            if now - e.window_start > window:
                e.failures, e.window_start = 0, now
            if e.locked_until and now - e.locked_until > timedelta(hours=24):
                e.lock_count = 0  # old offences expire
            e.failures += 1
            e.last_failure_at = now
            threshold, base, cap = self._limits(key)
            if e.failures >= threshold:
                e.lock_count += 1
                e.locked_until = now + timedelta(seconds=min(base * 2 ** (e.lock_count - 1), cap))
                e.failures, e.window_start = 0, now

    def reset(self, db: Session, client_address: str, username: str | None = None) -> None:
        # Reset only the authenticated (ip, user) bucket; never delete the shared ip:<addr> bucket so
        # a low-privilege user cannot clear IP-wide spray counters by signing into their own account.
        if username and username.strip():
            key = self._user_key(client_address, username.strip().lower()[:60])
            e = db.get(LoginThrottleEntry, key)
            if e is not None:
                db.delete(e)
