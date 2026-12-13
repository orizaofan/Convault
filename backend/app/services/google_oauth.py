"""Google OAuth 2.0 Authorization Code + PKCE sign-in, invite registration, and account linking.

Security invariants:
  * Entirely optional: disabled when `GOOGLE_CLIENT_ID` or `GOOGLE_CLIENT_SECRET` is unset.
  * No external JS SDK loaded on the login page; uses standard OAuth 2.0 redirect + PKCE (S256).
  * State + PKCE verifier + flow metadata (`mode`, `invite`, `next`, `uid`, `sid`) are bound in a
    short-lived (10 min), `HttpOnly`, `SameSite=Lax`, HMAC-SHA256-signed cookie keyed from
    `GOOGLE_CLIENT_SECRET`, preventing login CSRF and OAuth account-linking CSRF across workers.
  * Invite-only preserved: unknown Google `sub` values can register a new account ONLY when
    redeeming a valid signup invitation (`cvr_...`) OR matching `GOOGLE_ALLOWED_EMAILS` /
    `GOOGLE_ALLOWED_DOMAINS` (with `email_verified=True`).
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import secrets
import time
from typing import Any
from urllib.parse import urlencode

import requests
from google.auth.transport import requests as google_requests
from google.oauth2 import id_token as google_id_token
from sqlalchemy import func, select
from sqlalchemy.exc import IntegrityError

from .. import clock
from ..config import Settings
from ..db import control_session, tenant_schema_for
from ..models import SignupInvitation, User, new_tenant_key
from ..security import constant_time_eq, hash_password, random_token, sha256_hex
from ..security.auth import app_origin
from .avatars import sync_google_picture_best_effort
from .conversations import Invalid, NotFound
from .system_settings import effective_default_user_quota
from .users import (
    INVITE_SECRET_RE,
    USERNAME_RE,
    InviteGone,
    _invite_state,
    _notify_provisioner,
    _wait_or_provision,
    preview_signup_invite,
)

GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token"
OAUTH_COOKIE = "cv_google_oauth"
SECURE_OAUTH_COOKIE = "__Host-cv_google_oauth"
OAUTH_STATE_TTL_SECONDS = 600
VALID_ISSUERS = ("https://accounts.google.com", "accounts.google.com")


def oauth_cookie_name(settings: Settings) -> str:
    return SECURE_OAUTH_COOKIE if settings.secure_cookies else OAUTH_COOKIE


def _signing_key(settings: Settings) -> bytes:
    secret = settings.google_client_secret.get_secret_value() if settings.google_client_secret else ""
    if not secret:
        raise Invalid("当前服务未配置 Google 登录 / Google sign-in is not configured")
    return hmac.new(secret.encode("utf-8"), b"convault-google-oauth-state-v1", hashlib.sha256).digest()


def _b64u_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def _b64u_decode(data: str) -> bytes:
    pad = "=" * ((4 - len(data) % 4) % 4)
    return base64.urlsafe_b64decode((data + pad).encode("ascii"))


def encode_oauth_cookie(settings: Settings, payload: dict[str, Any]) -> str:
    raw = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    body = _b64u_encode(raw)
    sig = hmac.new(_signing_key(settings), body.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{body}.{sig}"


def decode_oauth_cookie(settings: Settings, token: str | None) -> dict[str, Any] | None:
    if not settings.google_oauth_enabled or not token or not token.isascii() or len(token) > 4096 or "." not in token:
        return None
    body, _, sig = token.partition(".")
    if not body or not sig:
        return None
    expected = hmac.new(_signing_key(settings), body.encode("ascii"), hashlib.sha256).hexdigest()
    if not constant_time_eq(expected, sig):
        return None
    try:
        payload = json.loads(_b64u_decode(body).decode("utf-8"))
    except Exception:  # noqa: BLE001
        return None
    if not isinstance(payload, dict):
        return None
    exp = payload.get("exp")
    if not isinstance(exp, int) or exp < int(time.time()):
        return None
    return payload


def sanitize_next_hash(raw: str | None) -> str:
    """Allow only clean in-app hash routes (`/#/...`), rejecting external URLs or control chars."""
    if not raw:
        return "/#/"
    s = raw.strip()
    if len(s) > 300 or any(ord(c) < 32 for c in s):
        return "/#/"
    if s.startswith("#/"):
        s = "/" + s
    if not s.startswith("/#/"):
        return "/#/"
    return s


def error_redirect_target(mode: str, invite: str | None, next_hash: str, message: str) -> str:
    qs = urlencode({"google_error": message[:240]})
    if mode == "link":
        return f"/?{qs}#/settings/account"
    if mode == "register":
        if invite and INVITE_SECRET_RE.fullmatch(invite):
            return f"/?{qs}#/join/{invite}"
        destination = sanitize_next_hash(next_hash)
        if destination.startswith(("/#/space-join/", "/#/org-join/")):
            return f"/?{qs}{destination[1:]}"
        return f"/?{qs}#/register"
    clean_next = sanitize_next_hash(next_hash)
    frag = clean_next[1:]  # strip leading '/'
    return f"/?{qs}{frag}"


def redirect_uri_for(settings: Settings) -> str:
    return f"{app_origin(settings)}/api/auth/google/callback"


def build_authorization_start(
    settings: Settings,
    *,
    mode: str = "login",
    invite: str | None = None,
    preferred_username: str | None = None,
    next_hash: str | None = None,
    link_user_id: int | None = None,
    session_hash: str | None = None,
) -> tuple[str, str]:
    """Validate start parameters and return `(authorize_url, signed_cookie_value)`."""
    if not settings.google_oauth_enabled or not settings.google_client_id:
        raise Invalid("当前服务未启用 Google 登录 / Google sign-in is not enabled")
    if mode not in ("login", "register", "link"):
        raise Invalid("不支持的登录模式 / invalid OAuth mode")

    clean_invite: str | None = None
    if mode == "register":
        raw_inv = (invite or "").strip()
        if raw_inv:
            # Fail fast before sending user to Google if the invitation link is missing/expired/used.
            info = preview_signup_invite(raw_inv)
            if info.get("state") != "open":
                raise InviteGone("该注册邀请已失效，请联系管理员 / signup invitation is no longer valid")
            clean_invite = raw_inv
        else:
            from .system_settings import registration_requires_invite

            if registration_requires_invite():
                raise InviteGone("请使用管理员提供的注册邀请 / a signup invitation is required")
    elif invite and INVITE_SECRET_RE.fullmatch(invite.strip()):
        clean_invite = invite.strip()

    clean_pref: str | None = None
    if preferred_username and preferred_username.strip():
        cand = preferred_username.strip()
        if not USERNAME_RE.fullmatch(cand):
            raise Invalid("用户名需为 2–50 位字母、数字、点、下划线或连字符，且以字母或数字开头 / invalid username")
        clean_pref = cand

    if mode == "link" and (not link_user_id or not session_hash):
        raise Invalid("绑定 Google 账号需要先登录当前账号 / active session required to link Google")

    state = _b64u_encode(secrets.token_bytes(24))
    verifier = _b64u_encode(secrets.token_bytes(36))
    challenge = _b64u_encode(hashlib.sha256(verifier.encode("ascii")).digest())

    cookie_val = encode_oauth_cookie(
        settings,
        {
            "state": state,
            "verifier": verifier,
            "mode": mode,
            "invite": clean_invite,
            "username": clean_pref,
            "next": sanitize_next_hash(next_hash),
            "uid": link_user_id,
            "sid": session_hash,
            "exp": int(time.time()) + OAUTH_STATE_TTL_SECONDS,
        },
    )

    params = {
        "client_id": settings.google_client_id.strip(),
        "redirect_uri": redirect_uri_for(settings),
        "response_type": "code",
        "scope": "openid email profile",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
        "prompt": "select_account",
    }
    return f"{GOOGLE_AUTH_URL}?{urlencode(params)}", cookie_val


def exchange_and_verify_google_code(settings: Settings, *, code: str, code_verifier: str) -> dict[str, Any]:
    """Exchange OAuth authorization `code` + PKCE `code_verifier` and verify the Google ID token."""
    if not settings.google_oauth_enabled or not settings.google_client_id or not settings.google_client_secret:
        raise Invalid("当前服务未启用 Google 登录 / Google sign-in is not enabled")
    client_id = settings.google_client_id.strip()
    client_secret = settings.google_client_secret.get_secret_value().strip()
    try:
        resp = requests.post(
            GOOGLE_TOKEN_URL,
            data={
                "code": code,
                "client_id": client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri_for(settings),
                "grant_type": "authorization_code",
                "code_verifier": code_verifier,
            },
            timeout=10,
        )
    except requests.RequestException as exc:
        raise Invalid("连接 Google 认证服务超时，请稍后重试 / failed to reach Google token endpoint") from exc

    if resp.status_code != 200:
        raise Invalid("Google 授权码校验失败，请重新发起登录 / Google code exchange failed")
    try:
        token_data = resp.json()
    except ValueError as exc:
        raise Invalid("Google 响应格式异常 / invalid Google token response") from exc

    raw_id_token = token_data.get("id_token")
    if not isinstance(raw_id_token, str) or not raw_id_token:
        raise Invalid("Google 未返回身份令牌 / missing Google ID token")

    try:
        claims = google_id_token.verify_oauth2_token(
            raw_id_token,
            google_requests.Request(),
            audience=client_id,
            clock_skew_in_seconds=15,
        )
    except Exception as exc:  # noqa: BLE001
        raise Invalid("Google 身份令牌校验未通过 / invalid Google ID token") from exc

    if claims.get("iss") not in VALID_ISSUERS:
        raise Invalid("Google 令牌签发方不匹配 / invalid token issuer")
    sub = str(claims.get("sub") or "").strip()
    email = str(claims.get("email") or "").strip().lower()
    if not sub or len(sub) > 128 or not email or len(email) > 254:
        raise Invalid("Google 账号信息不完整 / incomplete Google identity")
    if claims.get("email_verified") is not True:
        raise Invalid("该 Google 邮箱尚未完成验证 / Google email is not verified")

    return {
        "sub": sub,
        "email": email,
        "name": str(claims.get("name") or "").strip(),
        "picture": str(claims.get("picture") or "").strip() or None,
    }


def _email_allowed_for_auto_signup(settings: Settings, email: str) -> bool:
    clean = email.strip().lower()
    if clean in settings.google_allowed_email_set:
        return True
    _, _, domain = clean.partition("@")
    return bool(domain and domain in settings.google_allowed_domain_set)


def _derive_unique_username(db, preferred: str | None, email: str, display_name: str) -> str:  # noqa: ANN001
    if preferred and USERNAME_RE.fullmatch(preferred):
        exists = db.scalar(select(User.id).where(func.lower(User.username) == preferred.lower()))
        if not exists:
            return preferred
        raise Invalid("所填用户名已被占用，请换一个名称重试 / chosen username is already taken")

    local = email.partition("@")[0]
    base = re.sub(r"[^a-zA-Z0-9._-]", "_", local).strip("._-")
    if not base or not base[0].isalnum():
        alt = re.sub(r"[^a-zA-Z0-9._-]", "_", display_name).strip("._-")
        base = alt if (alt and alt[0].isalnum()) else f"user_{secrets.token_hex(3)}"
    if len(base) < 2:
        base = f"{base}1"
    base = base[:42]

    cand = base
    suffix = 2
    while db.scalar(select(User.id).where(func.lower(User.username) == cand.lower())):
        tag = f"_{suffix}"
        cand = f"{base[: 50 - len(tag)]}{tag}"
        suffix += 1
        if suffix > 999:
            cand = f"user_{secrets.token_hex(4)}"
            break
    return cand


def link_google_to_user(user_id: int, claims: dict[str, Any]) -> None:
    sub = claims["sub"]
    email = claims["email"]
    with control_session() as db:
        other = db.scalar(select(User).where(User.google_sub == sub))
        if other is not None and other.id != user_id:
            raise Invalid("该 Google 账号已绑定到其他用户 / this Google account is already linked to another user")
        u = db.get(User, user_id, with_for_update=True)
        if u is None or u.disabled_at is not None or u.status != "active":
            raise NotFound("当前账号不可用 / account unavailable")
        if u.google_sub and u.google_sub != sub:
            raise Invalid("请先解绑原 Google 账号 / unlink the existing Google account first")
        u.google_sub = sub
        u.google_email = email
    sync_google_picture_best_effort(user_id, claims.get("picture"))


def unlink_google_from_user(user_id: int) -> None:
    with control_session() as db:
        u = db.get(User, user_id, with_for_update=True)
        if u is None:
            raise NotFound("用户不存在 / user not found")
        if not u.google_sub:
            return
        if not u.has_password:
            raise Invalid("请先设置登录密码后再解绑 Google 账号，以免无法登录 / set a password before unlinking Google")
        u.google_sub = None
        u.google_email = None


def authenticate_or_register_google(
    settings: Settings,
    *,
    claims: dict[str, Any],
    invite_secret: str | None = None,
    preferred_username: str | None = None,
) -> tuple[int, str, str]:
    """Sign in an existing linked user or (when invited / allowlisted) provision a new user.

    Returns `(user_id, username, status)`.
    """
    sub = claims["sub"]
    email = claims["email"]

    with control_session() as db:
        existing = db.scalar(select(User).where(User.google_sub == sub).with_for_update())
        if existing is not None:
            if existing.disabled_at is not None:
                raise Invalid("该账号已被停用，请联系管理员 / account disabled")
            if existing.status != "active":
                raise Invalid("账号正在初始化，请稍后再试 / account is still initializing")
            if existing.google_email != email:
                existing.google_email = email
            uid, uname, st = existing.id, existing.username, existing.status
        else:
            existing = None

    if existing is not None:
        sync_google_picture_best_effort(uid, claims.get("picture"))
        return uid, uname, st

    # Not linked to any existing user -> check invite, allowlist, or open registration policy.
    from .system_settings import registration_requires_invite

    clean_invite = (invite_secret or "").strip() if invite_secret else ""
    allowlisted = _email_allowed_for_auto_signup(settings, email)
    if not clean_invite and not allowlisted and registration_requires_invite():
        raise Invalid(
            "该 Google 账号尚未绑定现有用户；已有账号请先用密码登录后在「设置 → 账户」绑定，新用户请通过管理员发放的注册邀请链接加入。"
        )

    try:
        with control_session() as db:
            if not clean_invite and not allowlisted and registration_requires_invite(db):
                raise InviteGone("请使用管理员提供的注册邀请 / a signup invitation is required")
            quota: int | None = None
            if clean_invite:
                if not INVITE_SECRET_RE.fullmatch(clean_invite):
                    raise NotFound("注册邀请不存在 / signup invitation not found")
                inv = db.scalar(
                    select(SignupInvitation)
                    .where(SignupInvitation.token_hash == sha256_hex(clean_invite))
                    .with_for_update()
                )
                if inv is None:
                    raise NotFound("注册邀请不存在 / signup invitation not found")
                st_inv = _invite_state(inv)
                if st_inv != "open":
                    raise InviteGone(
                        {
                            "expired": "该注册邀请已过期 / invitation expired",
                            "revoked": "该注册邀请已被撤销 / invitation revoked",
                            "used": "该注册邀请已被使用完 / invitation used up",
                        }[st_inv]
                    )
                quota = inv.default_quota_bytes
                inv.use_count += 1
            if quota is None:
                quota = effective_default_user_quota(db, settings)

            uname = _derive_unique_username(db, preferred_username, email, claims.get("name") or "")
            u = User(
                username=uname,
                password_hash=hash_password(random_token()),
                has_password=False,
                role="user",
                status="provisioning",
                tenant_schema="__pending__",
                tenant_key=new_tenant_key(),
                storage_quota_bytes=quota,
                google_sub=sub,
                google_email=email,
                password_changed_at=clock.now(),
            )
            db.add(u)
            db.flush()
            u.tenant_schema = tenant_schema_for(u.id)
            db.flush()
            uid, schema = u.id, u.tenant_schema
            _notify_provisioner(db, uid)
    except IntegrityError as exc:
        raise Invalid("账号创建冲突，请重试 / account creation conflict, please retry") from exc

    status = _wait_or_provision(settings, uid, schema)
    sync_google_picture_best_effort(uid, claims.get("picture"))
    return uid, uname, status
