"""Credential primitives: password hashing, opaque tokens, download grants."""

from __future__ import annotations

import base64
import hashlib
import hmac
import secrets
from collections.abc import Iterable
from datetime import datetime, timedelta

from argon2 import PasswordHasher
from argon2.exceptions import InvalidHashError, VerificationError
from sqlalchemy import delete, select, update
from sqlalchemy.orm import Session

from .. import clock
from ..db import get_current_tenant, tenant_schema_for
from ..models import ApiToken, ApiTokenConversation, DownloadGrant, Space, User, WebSession, new_tenant_key

_hasher = PasswordHasher()  # argon2id with library defaults

API_TOKEN_PREFIX = "cvt_"
GRANT_TOKEN_PREFIX = "cvd_"
UPLOAD_GRANT_PREFIX = "cvu_"  # upload capabilities: one upload session, sent as a bearer value
LEASE_TOKEN_PREFIX = "cvl_"  # per-attempt lease fencing & heartbeat secret
INGEST_KEY_PREFIX = "cvk_"  # conversation-scoped external message sink credential
SIGNUP_INVITE_PREFIX = "cvr_"  # admin-issued registration invite link
SPACE_INVITE_PREFIX = "cvp_"  # shared project space invite link
ORG_INVITE_PREFIX = "cvo_"  # organization invite link
AGENT_EXT_KEY_PREFIX = "cvx_"  # owner-issued shared-bot lease extension key


def hash_password(password: str) -> str:  # noqa: D103
    return _hasher.hash(password)


DUMMY_HASH = _hasher.hash(secrets.token_urlsafe(16))


def verify_password(password_hash: str, password: str) -> bool:
    try:
        return _hasher.verify(password_hash, password)
    except (VerificationError, InvalidHashError):
        return False


def sha256_hex(value: str) -> str:
    return hashlib.sha256(value.encode()).hexdigest()


def random_token(prefix: str = "") -> str:
    return prefix + secrets.token_urlsafe(32)


def random_routed_token(db: Session, prefix: str) -> str:
    """Mint a credential embedding the active tenant's 8-char `tenant_key` (`cv<x>_<key>_<rand>`)."""
    ctx = get_current_tenant()
    if ctx is not None:
        if ctx.space_id is not None:
            tkey = db.scalar(select(Space.tenant_key).where(Space.id == ctx.space_id))
        elif ctx.user_id is not None:
            tkey = db.scalar(select(User.tenant_key).where(User.id == ctx.user_id))
        else:
            tkey = None
        if tkey:
            return f"{prefix}{tkey}_{secrets.token_urlsafe(32)}"
    return random_token(prefix)


def constant_time_eq(a: str, b: str) -> bool:
    return hmac.compare_digest(a.encode(), b.encode())


# ------------------------------------------------------------------ users


def ensure_admin(db: Session, username: str, password: str | None) -> User | None:
    """Create the initial admin user on first start if a password is configured."""
    existing = db.scalar(select(User).limit(1))
    if existing is not None:
        return existing
    if not password:
        return None
    now = clock.now()
    u = User(
        username=username,
        password_hash=hash_password(password),
        role="admin",
        status="active",
        tenant_schema="__pending__",
        tenant_key=new_tenant_key(),
        onboarding_completed_at=now,
        bot_risk_ack_at=now,
    )
    db.add(u)
    db.flush()
    u.tenant_schema = tenant_schema_for(u.id)
    u.legacy_tenant_owner = u.id == 1
    db.flush()
    return u


def revoke_user_download_grants(user_id: int, tenant_schema: str, status: str) -> None:
    """Revoke all live browser-issued DownloadGrants in the target user's tenant schema."""
    if status != "active":
        return
    from ..db import tenant_session

    now = clock.now()
    with tenant_session(user_id, tenant_schema) as tdb:
        tdb.execute(
            update(DownloadGrant)
            .where(DownloadGrant.issued_to_user_id == user_id, DownloadGrant.revoked_at.is_(None))
            .values(revoked_at=now)
        )


def set_password(db: Session, username: str, password: str, *, keep_session_id: str | None = None) -> User:
    """Set the password and end every other browser session and the download links they issued."""
    user = db.scalar(select(User).where(User.username == username))
    if user is None:
        user = User(
            username=username,
            password_hash=hash_password(password),
            role="admin" if db.scalar(select(User.id).limit(1)) is None else "user",
            status="active",
            tenant_schema="__pending__",
            tenant_key=new_tenant_key(),
        )
        db.add(user)
        db.flush()
        user.tenant_schema = tenant_schema_for(user.id)
    else:
        now = clock.now()
        user.password_hash = hash_password(password)
        user.has_password = True
        user.password_changed_at = now
        db.execute(
            update(WebSession)
            .where(WebSession.user_id == user.id, WebSession.revoked_at.is_(None), WebSession.id != (keep_session_id or ""))
            .values(revoked_at=now)
        )
        ctx = get_current_tenant()
        if ctx is not None and ctx.user_id == user.id:
            db.execute(
                update(DownloadGrant)
                .where(DownloadGrant.issued_to_user_id == user.id, DownloadGrant.revoked_at.is_(None))
                .values(revoked_at=now)
            )
    db.flush()
    return user


# ------------------------------------------------------------- API tokens


def create_api_token(
    db: Session,
    name: str,
    expires_at: datetime | None = None,
    *,
    conversation_ids: Iterable[str] = (),
    all_conversations: bool = False,
    permissions: Iterable[str] = ("read", "export"),
    all_but_private: bool = False,
) -> tuple[ApiToken, str]:
    """Scoped token for exactly `conversation_ids`, or (explicitly) an all-conversations token.
    A token that may create conversations can start with none."""
    from .permissions import WRITE, may_start_empty, normalize, in_shared_space, SHARED_SPACE_PERMISSIONS

    if in_shared_space():
        permissions = SHARED_SPACE_PERMISSIONS
        conversation_ids = ()
        all_conversations = all_but_private = False

    perms = normalize(permissions)
    ids = list(dict.fromkeys(conversation_ids))
    if all_conversations and set(perms) & set(WRITE):
        raise ValueError("all-conversation tokens cannot have write permissions")
    if all_conversations and all_but_private:
        raise ValueError("a legacy token is already broad")
    if not all_conversations and not ids and not (all_but_private or may_start_empty(perms)):
        raise ValueError("a scoped token needs at least one conversation")
    raw = random_routed_token(db, API_TOKEN_PREFIX)
    tok = ApiToken(name=name, token_hash=sha256_hex(raw), token_prefix=raw[:12], expires_at=expires_at,
                   all_conversations=all_conversations, scopes=perms, all_but_private=all_but_private)
    db.add(tok)
    db.flush()
    if not all_conversations:
        db.add_all([ApiTokenConversation(token_id=tok.id, conversation_id=cid) for cid in ids])
        db.flush()
    return tok, raw


def token_permissions(db: Session, tok: ApiToken) -> frozenset[str]:
    from ..services.agent_access import effective_permissions
    return effective_permissions(db, tok)


def broad_scope(tok: ApiToken) -> bool:
    """Reaches every conversation that is not private: legacy tokens and "all but private" ones."""
    return bool(tok.all_conversations or tok.all_but_private)


def live_grant():  # noqa: ANN201
    """SQL condition: an explicit grant that has not expired (invitation grants carry an expiry)."""
    return (ApiTokenConversation.expires_at.is_(None)) | (ApiTokenConversation.expires_at > clock.now())


def explicit_conversation_ids(db: Session, tok: ApiToken) -> frozenset[str]:
    """The conversations granted to this token one by one (its whole scope unless broad_scope)."""
    return frozenset(db.scalars(select(ApiTokenConversation.conversation_id)
                                .where(ApiTokenConversation.token_id == tok.id, live_grant())))


def token_conversation_ids(db: Session, tok: ApiToken) -> frozenset[str]:
    """The conversations a token may access, read fresh from the database on every request: its explicit
    grants and, for a broad token, every live conversation that is not private."""
    from .permissions import in_shared_space
    if (in_shared_space() or tok.legacy_space_scope or tok.token_prefix == "org-agent") and not token_permissions(db, tok):
        return frozenset()
    return _authorized_conversation_ids(db, tok)


def _authorized_conversation_ids(db: Session, tok: ApiToken) -> frozenset[str]:
    """Only for tokens whose permissions have just been resolved in this transaction."""
    from .permissions import in_shared_space
    if in_shared_space() and not tok.legacy_space_scope:
        from ..models import Conversation
        return frozenset(db.scalars(select(Conversation.id).where(Conversation.deleted_at.is_(None))))
    ids = explicit_conversation_ids(db, tok)
    if broad_scope(tok):
        from ..models import Conversation

        ids |= frozenset(db.scalars(select(Conversation.id).where(Conversation.deleted_at.is_(None),
                                                                    Conversation.private.is_(False))))
    return ids


def token_reaches(db: Session, tok: ApiToken, conversation_id: str) -> bool:
    """One conversation: explicitly granted, or (broad token) live and not private."""
    from .permissions import in_shared_space
    if in_shared_space() and not tok.legacy_space_scope:
        from ..models import Conversation
        if not token_permissions(db, tok):
            return False
        c = db.get(Conversation, conversation_id)
        return c is not None and c.deleted_at is None
    if (tok.legacy_space_scope or tok.token_prefix == "org-agent") and not token_permissions(db, tok):
        return False
    g = db.get(ApiTokenConversation, (tok.id, conversation_id))
    if g is not None and (g.expires_at is None or g.expires_at > clock.now()):
        return True
    if not broad_scope(tok):
        return False
    from ..models import Conversation

    c = db.get(Conversation, conversation_id)
    return c is not None and c.deleted_at is None and not c.private


def lock_token(db: Session, token_id: str, *, shared: bool = False) -> ApiToken | None:
    """Fence token authority for this transaction. Scope changes take the default exclusive
    lock; read-only authority checks may share a lock while still blocking those changes."""
    # A candidate may already be present in the identity map from before this lock.
    # Re-read committed revocation, expiry and scope changes after any lock wait.
    return db.scalar(select(ApiToken).where(ApiToken.id == token_id).with_for_update(read=shared)
                     .execution_options(populate_existing=True))


def set_token_conversations(db: Session, tok: ApiToken, conversation_ids: Iterable[str],
                            base_ids: Iterable[str] | None = None) -> None:
    """Replace a scoped token's conversation list (legacy all-conversations tokens are not converted).

    With `base_ids` (the list the editor started from) only the editor's own changes are applied:
    conversations granted meanwhile by someone else (another tab, the agent panel, a Recorder
    creating a conversation) are kept rather than silently removed."""
    ids = set(conversation_ids)
    if tok.all_conversations:
        raise ValueError("legacy all-conversations tokens keep their access; create a scoped replacement instead")
    # Expired invitation grants are gone for good: removed here so the editor can grant them again.
    db.execute(delete(ApiTokenConversation).where(ApiTokenConversation.token_id == tok.id,
                                                  ApiTokenConversation.expires_at <= clock.now()))
    current = set(explicit_conversation_ids(db, tok))
    if base_ids is not None:
        base = set(base_ids)
        ids = (current | (ids - base)) - (base - ids)
    from .permissions import may_start_empty

    if not ids and not (tok.all_but_private or may_start_empty(tok.scopes)):
        raise ValueError("a scoped token needs at least one conversation")
    if current - ids:
        db.execute(delete(ApiTokenConversation).where(ApiTokenConversation.token_id == tok.id,
                                                     ApiTokenConversation.conversation_id.in_(current - ids)))
    db.add_all([ApiTokenConversation(token_id=tok.id, conversation_id=cid) for cid in ids - current])
    tok.scope_updated_at = clock.now()
    db.flush()


def add_token_conversation(db: Session, tok: ApiToken, conversation_id: str, expires_at: datetime | None = None) -> bool:
    """Grant one more conversation to a scoped token (caller holds lock_token). Nothing else about the
    token changes. Returns False if it already had a live grant. `expires_at`: a grant that ends (from an
    invitation); a grant without it (the owner's) never shortens an existing one, and replaces an expiry."""
    g = db.get(ApiTokenConversation, (tok.id, conversation_id))
    if g is not None and (g.expires_at is None or g.expires_at > clock.now()):
        if expires_at is None and g.expires_at is not None:
            g.expires_at = None  # the owner grants it outright
            tok.scope_updated_at = clock.now()
            db.flush()
        return False
    if tok.all_conversations and expires_at is None:
        raise ValueError("legacy all-conversations tokens are not converted")
    if g is not None:  # an expired invitation grant: renewed
        g.expires_at = expires_at
        tok.scope_updated_at = clock.now()
        db.flush()
        return True
    db.add(ApiTokenConversation(token_id=tok.id, conversation_id=conversation_id, expires_at=expires_at))
    tok.scope_updated_at = clock.now()
    db.flush()
    return True


def remove_token_conversation(db: Session, tok: ApiToken, conversation_id: str) -> bool:
    """Withdraw one conversation from a scoped token (caller holds lock_token); its other conversations,
    permissions and expiry stay. Download links it issued for that conversation stop working."""
    if tok.all_conversations:
        raise ValueError("legacy all-conversations tokens are not converted")
    n = db.execute(delete(ApiTokenConversation).where(ApiTokenConversation.token_id == tok.id,
                                                      ApiTokenConversation.conversation_id == conversation_id)).rowcount
    if n:
        tok.scope_updated_at = clock.now()
        db.flush()
    return bool(n)


def verify_api_token(db: Session, raw: str, touch: bool = True) -> ApiToken | None:
    if not raw or not raw.startswith(API_TOKEN_PREFIX):
        return None
    digest = sha256_hex(raw)
    ctx = get_current_tenant()
    if ctx and ctx.is_space:
        scoped = "s8:" + base64.b64encode(bytes.fromhex(digest)).decode("ascii")
        tok = db.scalar(select(ApiToken).where(ApiToken.token_hash.in_((digest, scoped))))
        if tok and tok.legacy_space_scope != (tok.token_hash == scoped):
            return None
    else:
        tok = db.scalar(select(ApiToken).where(ApiToken.token_hash == digest))
    now = clock.now()
    if tok is None or tok.revoked_at is not None or (tok.expires_at and tok.expires_at <= now):
        return None
    if touch and (tok.last_used_at is None or (now - tok.last_used_at) > timedelta(seconds=60)):
        tok.last_used_at = now
    return tok


def revoke_api_token(db: Session, token_id: str) -> bool:
    tok = db.get(ApiToken, token_id)
    if tok is None or tok.revoked_at is not None:
        return False
    tok.revoked_at = clock.now()
    # Its unfinished uploads are cancelled (their staged bytes are removed by the worker sweep).
    from ..models import UploadSession

    db.execute(
        update(UploadSession)
        .where(UploadSession.token_id == token_id, UploadSession.status.in_(["pending", "uploading", "uploaded", "ready"]))
        .values(status="cancelled", error="token revoked")
    )
    # Grants minted for this token die with it.
    db.execute(
        update(DownloadGrant)
        .where(DownloadGrant.issued_to_token_id == token_id, DownloadGrant.revoked_at.is_(None))
        .values(revoked_at=clock.now())
    )
    return True


# --------------------------------------------------------- download grants


def _connection_version(db, token_id):
    from ..models import AgentCredential, ProjectAgent

    ctx = get_current_tenant()
    if not token_id or not ctx or not ctx.is_space:
        return None
    return db.scalar(select(AgentCredential.connection_version)
                     .join(ProjectAgent, ProjectAgent.agent_id == AgentCredential.agent_id)
                     .where(ProjectAgent.space_id == ctx.space_id, ProjectAgent.project_token_id == token_id))


def create_download_grant(
    db: Session,
    scope_kind: str,
    scope_id: str,
    ttl_seconds: int,
    *,
    token_id: str | None = None,
    user_id: int | None = None,
    not_after: datetime | None = None,
    prefix: str = GRANT_TOKEN_PREFIX,
) -> tuple[DownloadGrant, str]:
    """`not_after`: the issuing credential's own expiry; a link never outlives it."""
    raw = random_routed_token(db, prefix)
    expires_at = clock.now() + timedelta(seconds=ttl_seconds)
    if not_after is not None:
        expires_at = min(expires_at, not_after)
    g = DownloadGrant(
        token_hash=sha256_hex(raw),
        scope_kind=scope_kind,
        scope_id=scope_id,
        expires_at=expires_at,
        connection_version=_connection_version(db, token_id),
        issued_to_token_id=token_id,
        issued_to_user_id=user_id,
    )
    db.add(g)
    db.flush()
    return g, raw


def resolve_download_grant(db: Session, raw: str) -> DownloadGrant | None:
    """A live grant, if its issuing token (when there is one) is still valid. The caller must
    still check that the token's current conversation scope covers the object."""
    return _live_grant(db, raw, GRANT_TOKEN_PREFIX, lambda kind: kind != "upload")


def resolve_upload_grant(db: Session, raw: str, upload_id: str) -> DownloadGrant | None:
    """A live upload capability for exactly this upload session (see services/uploads.py)."""
    return _live_grant(db, raw, UPLOAD_GRANT_PREFIX, lambda kind: kind == "upload", upload_id)


def _live_grant(db: Session, raw: str, prefix: str, kind_ok, scope_id: str | None = None) -> DownloadGrant | None:  # noqa: ANN001
    ctx = get_current_tenant()
    if ctx is None or not raw.startswith(prefix):
        return None
    if ctx.is_space:
        space = db.get(Space, ctx.space_id)
        if space is None or space.status != "active":
            return None
    else:
        owner = db.get(User, ctx.user_id)
        if owner is None or owner.status != "active" or owner.disabled_at is not None:
            return None
    g = db.scalar(select(DownloadGrant).where(DownloadGrant.token_hash == sha256_hex(raw)))
    if g is None or not kind_ok(g.scope_kind) or g.revoked_at is not None or g.expires_at <= clock.now():
        return None
    if scope_id is not None and g.scope_id != scope_id:
        return None
    if g.issued_to_token_id is not None:
        if g.connection_version != _connection_version(db, g.issued_to_token_id):
            return None
        tok = db.get(ApiToken, g.issued_to_token_id)
        if not token_permissions(db, tok):
            return None
    if ctx.is_space and g.issued_to_user_id is None and g.issued_to_token_id is None:
        return None
    if g.issued_to_user_id is not None:
        if ctx.is_space:
            from ..models import SpaceMember
            sp = db.get(Space, ctx.space_id)
            member = db.get(SpaceMember, (ctx.space_id, g.issued_to_user_id))
            if (
                sp is None
                or member is None
                or member.joined_at > g.created_at
                or (member.role == "viewer" and g.scope_kind == "upload")
            ):
                return None
        u = db.get(User, g.issued_to_user_id)
        if (
            u is None
            or u.status != "active"
            or u.disabled_at is not None
            or (u.password_changed_at is not None and u.password_changed_at > g.created_at)
        ):
            return None
    g.use_count += 1
    g.last_used_at = clock.now()
    return g
