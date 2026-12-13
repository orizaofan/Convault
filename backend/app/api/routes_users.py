"""User management (admin-only), registration policy enforcement, avatars, Google OAuth, and personal usage."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse, RedirectResponse
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from .. import clock
from ..db import DB, control_session
from ..models import User, WebSession
from ..security import constant_time_eq, sha256_hex
from ..security.auth import (
    SECURE_SESSION_COOKIE,
    SESSION_COOKIE,
    Principal,
    check_same_origin,
    require_admin,
    require_user,
    start_session,
)
from ..services import avatars as avatar_svc
from ..services import google_oauth as google_svc
from ..services import system_settings as sys_svc
from ..services import users as user_svc
from ..services.conversations import Invalid, NotFound
from .common import settings_of

router = APIRouter()


class AdminCreateUserIn(BaseModel):
    username: str = Field(min_length=2, max_length=50)
    password: str = Field(min_length=10, max_length=500)
    role: str = "user"
    storage_quota_bytes: int | None = None


class AdminUpdateUserIn(BaseModel):
    disabled: bool | None = None
    role: str | None = None
    storage_quota_bytes: int | None = None
    clear_quota: bool = False
    new_password: str | None = Field(default=None, min_length=10, max_length=500)


class SignupInviteIn(BaseModel):
    hours: int = 24
    max_uses: int = 1
    note: str | None = Field(default=None, max_length=200)
    default_quota_bytes: int | None = None


class RegisterIn(BaseModel):
    invite: str = Field(default="", max_length=200)
    username: str = Field(min_length=2, max_length=50)
    password: str = Field(min_length=10, max_length=500)


class SelfHostSettingsIn(BaseModel):
    default_user_quota_bytes: int | None = None
    default_space_quota_bytes: int | None = None
    require_invite: bool | None = None


class RegistrationPolicyIn(BaseModel):
    require_invite: bool


class OnboardingAckIn(BaseModel):
    complete_onboarding: bool = True
    ack_bot_risk: bool = True


# ----------------------------------------------------------- admin user mgmt


@router.get("/api/admin/users")
def list_users(_: Principal = Depends(require_admin)):
    return {"items": user_svc.list_users()}


@router.post("/api/admin/users", status_code=201)
def create_user(body: AdminCreateUserIn, request: Request, _: Principal = Depends(require_admin)):
    return user_svc.admin_create_user(
        settings_of(request),
        username=body.username,
        password=body.password,
        role=body.role,
        storage_quota_bytes=body.storage_quota_bytes,
    )


@router.put("/api/admin/users/{user_id}")
def update_user(user_id: int, body: AdminUpdateUserIn, p: Principal = Depends(require_admin)):
    assert p.user_id is not None
    return user_svc.admin_update_user(
        p.user_id,
        user_id,
        disabled=body.disabled,
        role=body.role,
        storage_quota_bytes=body.storage_quota_bytes,
        clear_quota=body.clear_quota,
        new_password=body.new_password,
    )


@router.get("/api/admin/signup-invites")
def list_signup_invites(_: Principal = Depends(require_admin)):
    return {"items": user_svc.list_signup_invites()}


@router.post("/api/admin/signup-invites", status_code=201)
def create_signup_invite(body: SignupInviteIn, request: Request, p: Principal = Depends(require_admin)):
    assert p.user_id is not None
    return user_svc.create_signup_invite(
        settings_of(request),
        p.user_id,
        hours=body.hours,
        max_uses=body.max_uses,
        note=body.note,
        default_quota_bytes=body.default_quota_bytes,
    )


@router.delete("/api/admin/signup-invites/{invite_id}")
def revoke_signup_invite(invite_id: str, _: Principal = Depends(require_admin)):
    return user_svc.revoke_signup_invite(invite_id)


@router.get("/api/admin/self-host-settings")
def read_self_host_settings(request: Request, _: Principal = Depends(require_admin)):
    return sys_svc.get_self_host_settings(settings_of(request))


@router.put("/api/admin/self-host-settings")
def save_self_host_settings(body: SelfHostSettingsIn, request: Request, _: Principal = Depends(require_admin)):
    return sys_svc.update_self_host_settings(
        settings_of(request),
        default_user_quota_bytes=body.default_user_quota_bytes,
        default_space_quota_bytes=body.default_space_quota_bytes,
        require_invite=body.require_invite,
    )


@router.get("/api/admin/registration-policy")
def read_registration_policy(_: Principal = Depends(require_admin)):
    return sys_svc.get_registration_policy()


@router.put("/api/admin/registration-policy")
def save_registration_policy(body: RegistrationPolicyIn, _: Principal = Depends(require_admin)):
    return sys_svc.update_registration_policy(body.require_invite)


# --------------------------------------------------------- invitation signup


@router.get("/api/auth/signup-invites/{secret}")
def preview_signup_invite(secret: str, request: Request):
    out = user_svc.preview_signup_invite(secret)
    out["google_enabled"] = settings_of(request).google_oauth_enabled
    return out


@router.post("/api/auth/register", status_code=201)
def register(body: RegisterIn, request: Request, response: Response):
    check_same_origin(request)
    # Keep signup traffic separate from existing members' login budget.
    addr = request.client.host if request.client else "?"
    with request.app.state.registration_admission.admit(addr):
        return _register_admitted(body, request, response)


def _register_admitted(body: RegisterIn, request: Request, response: Response):
    settings = settings_of(request)
    try:
        uid, username, status = user_svc.register_with_invite(
            settings,
            invite_secret=body.invite,
            username=body.username,
            password=body.password,
        )
    except user_svc.InviteGone as e:
        raise HTTPException(status_code=410, detail=str(e)) from e
    if status == "active":
        with control_session() as db:
            start_session(db, response, settings, uid, request.headers.get("user-agent"))
        return {
            "ok": True,
            "status": "active",
            "user_id": uid,
            "username": username,
            "role": "user",
            "avatar_url": None,
            "onboarding_pending": True,
            "bot_risk_ack": False,
        }
    response.status_code = 202
    return {
        "ok": True,
        "status": status,
        "user_id": uid,
        "username": username,
        "role": "user",
        "avatar_url": None,
        "onboarding_pending": True,
        "bot_risk_ack": False,
    }


# ------------------------------------------------------------ personal usage & avatars


@router.get("/api/account/usage")
def account_usage(request: Request, p: Principal = Depends(require_user), db: Session = DB):
    assert p.user_id is not None
    return user_svc.personal_usage(db, settings_of(request), p.user_id)


@router.post("/api/account/onboarding-ack")
def account_onboarding_ack(body: OnboardingAckIn, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    return sys_svc.acknowledge_onboarding(
        p.user_id,
        complete_onboarding=body.complete_onboarding,
        ack_bot_risk=body.ack_bot_risk,
    )


@router.put("/api/account/avatar")
async def upload_account_avatar(request: Request, p: Principal = Depends(require_user)):
    assert p.user_id is not None
    chunks: list[bytes] = []
    total = 0
    async for chunk in request.stream():
        if not chunk:
            continue
        total += len(chunk)
        if total > avatar_svc.MAX_AVATAR_UPLOAD_BYTES:
            raise HTTPException(status_code=413, detail="头像文件过大（最大 8 MB）/ avatar image exceeds 8 MB")
        chunks.append(chunk)
    raw = b"".join(chunks)
    url = await run_in_threadpool(avatar_svc.set_user_avatar, p.user_id, raw, source="custom")
    return {"ok": True, "avatar_url": url}


@router.delete("/api/account/avatar")
def remove_account_avatar(p: Principal = Depends(require_user)):
    assert p.user_id is not None
    avatar_svc.delete_user_avatar(p.user_id)
    return {"ok": True, "avatar_url": None}


@router.get("/api/users/{user_id}/avatar")
async def read_user_avatar(
    user_id: int,
    v: int | None = Query(default=None),
    p: Principal = Depends(require_user),
):
    assert p.user_id is not None
    data, mime, rev = await run_in_threadpool(avatar_svc.get_user_avatar_bytes, p.user_id, p.role, user_id)
    if v is not None and v != rev:
        raise HTTPException(status_code=404, detail="Avatar version unavailable")
    cache = "private, no-store"
    return Response(
        data,
        media_type=mime,
        headers={
            "Cache-Control": cache,
            "Content-Security-Policy": "default-src 'none'",
        },
    )


# ------------------------------------------------------------ Google OAuth 2.0


def _active_cookie_session(request: Request) -> tuple[int, str] | None:
    raw = request.cookies.get(SECURE_SESSION_COOKIE if settings_of(request).secure_cookies else SESSION_COOKIE)
    if not raw:
        return None
    sid = sha256_hex(raw)
    now = clock.now()
    with control_session() as db:
        s = db.get(WebSession, sid)
        if s is None or s.revoked_at is not None or s.expires_at <= now:
            return None
        u = db.get(User, s.user_id)
        if u is None or u.disabled_at is not None or u.status != "active":
            return None
        return u.id, sid


def _clear_oauth_cookies(resp: Response, secure: bool) -> None:
    resp.delete_cookie(google_svc.OAUTH_COOKIE, path="/")
    if secure:
        resp.delete_cookie(google_svc.SECURE_OAUTH_COOKIE, path="/", secure=True)


class GoogleRegisterIn(BaseModel):
    next: str | None = Field(default=None, max_length=300)
    invite: str = Field(default="", max_length=200)
    username: str | None = Field(default=None, max_length=60)


@router.post("/api/auth/google/register")
def google_register(request: Request, body: GoogleRegisterIn):
    check_same_origin(request)
    return _google_start(request, "register", body.invite, body.username, next=body.next)


@router.post("/api/auth/google/link")
def google_link(request: Request, _: Principal = Depends(require_user)):
    return _google_start(request, "link")


@router.get("/api/auth/google/start")
def google_oauth_start(request: Request, mode: str = Query(default="login", pattern="^login$"),
                       next: str | None = Query(default=None, max_length=300)):
    return _google_start(request, mode, next=next)


def _google_start(request, mode, invite=None, username=None, next=None):
    settings = settings_of(request)
    link_uid: int | None = None
    link_sid: str | None = None
    if mode == "link":
        sess = _active_cookie_session(request)
        if sess is None:
            raise HTTPException(status_code=401, detail="Sign in before linking Google")
        link_uid, link_sid = sess

    try:
        auth_url, cookie_val = google_svc.build_authorization_start(
            settings,
            mode=mode,
            invite=invite,
            preferred_username=username,
            next_hash=next,
            link_user_id=link_uid,
            session_hash=link_sid,
        )
    except (Invalid, NotFound, user_svc.InviteGone) as exc:
        if mode != "login":
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        return RedirectResponse(
            google_svc.error_redirect_target(mode, invite, next or "/#/", str(exc)),
            status_code=303,
        )

    resp = RedirectResponse(auth_url, status_code=302) if mode == "login" else JSONResponse({"url": auth_url})
    resp.headers["Cache-Control"] = "no-store"
    resp.set_cookie(
        google_svc.oauth_cookie_name(settings),
        cookie_val,
        max_age=google_svc.OAUTH_STATE_TTL_SECONDS,
        httponly=True,
        secure=settings.secure_cookies,
        samesite="lax",
        path="/",
    )
    return resp


@router.get("/api/auth/google/callback")
async def google_oauth_callback(
    request: Request,
    code: str | None = Query(default=None, max_length=2048),
    state: str | None = Query(default=None, max_length=256),
    error: str | None = Query(default=None, max_length=120),
):
    settings = settings_of(request)
    raw_cookie = request.cookies.get(google_svc.oauth_cookie_name(settings))
    cookie_data = google_svc.decode_oauth_cookie(settings, raw_cookie)
    mode = str(cookie_data.get("mode") or "login") if cookie_data else "login"
    invite = cookie_data.get("invite") if cookie_data else None
    next_hash = str(cookie_data.get("next") or "/#/") if cookie_data else "/#/"

    def fail(msg: str) -> RedirectResponse:
        r = RedirectResponse(google_svc.error_redirect_target(mode, invite, next_hash, msg), status_code=303)
        _clear_oauth_cookies(r, settings.secure_cookies)
        return r

    if cookie_data is None or not state or not constant_time_eq(str(cookie_data.get("state") or ""), state):
        return fail("Google 登录会话已过期或状态不匹配，请重试。")
    if error:
        return fail("已取消 Google 授权。")
    if not code:
        return fail("未收到 Google 授权码，请重试。")

    throttle = request.app.state.login_throttle
    addr = request.client.host if request.client else "?"
    keys = throttle.keys(addr)
    with control_session() as db:
        wait = throttle.locked_for(db, keys)
    if wait:
        return fail("登录尝试过于频繁，请稍后再试。")

    try:
        claims = await run_in_threadpool(
            google_svc.exchange_and_verify_google_code,
            settings,
            code=code,
            code_verifier=str(cookie_data.get("verifier") or ""),
        )
        if mode == "link":
            sess = _active_cookie_session(request)
            if sess is None or sess[0] != cookie_data.get("uid") or not constant_time_eq(sess[1], str(cookie_data.get("sid") or "")):
                return fail("登录状态已变更，请重新发起绑定。")
            await run_in_threadpool(google_svc.link_google_to_user, sess[0], claims)
            resp = RedirectResponse("/?google_linked=1#/settings/account", status_code=303)
            _clear_oauth_cookies(resp, settings.secure_cookies)
            return resp

        uid, _, st = await run_in_threadpool(
            google_svc.authenticate_or_register_google,
            settings,
            claims=claims,
            invite_secret=invite,
            preferred_username=cookie_data.get("username"),
        )
    except (Invalid, NotFound, user_svc.InviteGone) as exc:
        with control_session() as db:
            throttle.fail(db, keys)
        return fail(str(exc))

    if st != "active":
        return fail("账号已创建，工作区正在初始化中，请稍后再次点击 Google 登录。")

    dest = google_svc.sanitize_next_hash(next_hash)
    resp = RedirectResponse(dest, status_code=303)
    _clear_oauth_cookies(resp, settings.secure_cookies)
    with control_session() as db:
        start_session(db, resp, settings, uid, request.headers.get("user-agent"))
    return resp


@router.delete("/api/auth/google/link")
def unlink_google_oauth(p: Principal = Depends(require_user)):
    assert p.user_id is not None
    google_svc.unlink_google_from_user(p.user_id)
    return {"ok": True}
