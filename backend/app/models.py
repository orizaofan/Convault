"""Database models.

Layout by concern:
  * auth: User, WebSession, ApiToken, ApiTokenConversation, DownloadGrant
  * conversations: Conversation, Message, Attachment
  * content index (derived, rebuildable): AttachmentContent, AttachmentTextChunk
  * exports: Export, ExportItem
  * work: WorkItem, WorkRun
  * jobs/worker: Job, WorkerHeartbeat
  * messaging adapters: ImConnection, ChatBinding, InboundEvent
  * temporary staging: StagedObject
  * file transfers (declared multi-file preservation): FileTransfer, FileTransferItem
"""

from __future__ import annotations

import secrets
import string
import uuid
from datetime import datetime
from typing import Any

from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Computed,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    LargeBinary,
    String,
    Text,
    UniqueConstraint,
)
from sqlalchemy import (
    text as sa_text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column, relationship

from . import clock


CORE_SCHEMA = "core"
_TENANT_KEY_ALPHABET = string.ascii_lowercase + string.digits


def new_id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


def new_tenant_key() -> str:
    """8-char opaque routing tag embedded in credentials (non-secret, non-sequential)."""
    return "".join(secrets.choice(_TENANT_KEY_ALPHABET) for _ in range(8))


def _now() -> datetime:
    return clock.now()


TS = DateTime(timezone=True)


class Base(DeclarativeBase):
    type_annotation_map = {dict[str, Any]: JSONB, list[Any]: JSONB}


# --------------------------------------------------------------------------- auth


class User(Base):
    __tablename__ = "users"
    __table_args__ = (
        Index("uq_legacy_tenant_owner", "legacy_tenant_owner", unique=True,
              postgresql_where=sa_text("legacy_tenant_owner")),
        Index("uq_users_google_sub", "google_sub", unique=True,
              postgresql_where=sa_text("google_sub IS NOT NULL")),
        {"schema": CORE_SCHEMA},
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    username: Mapped[str] = mapped_column(String(100), unique=True)
    password_hash: Mapped[str] = mapped_column(String(255))
    has_password: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    role: Mapped[str] = mapped_column(String(20), default="user", server_default="user")  # admin | user
    legacy_tenant_owner: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # provisioning -> active -> deleting (or failed)
    status: Mapped[str] = mapped_column(String(20), default="active", server_default="active")
    disabled_at: Mapped[datetime | None] = mapped_column(TS)
    tenant_schema: Mapped[str] = mapped_column(String(63), unique=True)
    tenant_key: Mapped[str] = mapped_column(String(16), unique=True, default=new_tenant_key)
    storage_quota_bytes: Mapped[int | None] = mapped_column(BigInteger)
    avatar_rev: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    avatar_source: Mapped[str | None] = mapped_column(String(20))  # custom | google | none | None
    google_sub: Mapped[str | None] = mapped_column(String(128))
    google_email: Mapped[str | None] = mapped_column(String(254))
    onboarding_completed_at: Mapped[datetime | None] = mapped_column(TS)
    bot_risk_ack_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    password_changed_at: Mapped[datetime] = mapped_column(TS, default=_now)


class SystemSetting(Base):
    __tablename__ = "system_settings"
    __table_args__ = {"schema": CORE_SCHEMA}
    key: Mapped[str] = mapped_column(String(64), primary_key=True)
    value: Mapped[dict[str, Any]] = mapped_column(JSONB)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)


class UserAvatar(Base):
    __tablename__ = "user_avatars"
    __table_args__ = {"schema": CORE_SCHEMA}
    user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"), primary_key=True)
    mime_type: Mapped[str] = mapped_column(String(32), default="image/webp", server_default="image/webp")
    data: Mapped[bytes] = mapped_column(LargeBinary)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)


class WebSession(Base):
    __tablename__ = "web_sessions"
    __table_args__ = {"schema": CORE_SCHEMA}
    # sha256(token) — the raw token only lives in the browser cookie.
    id: Mapped[str] = mapped_column(String(64), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    last_seen_at: Mapped[datetime] = mapped_column(TS, default=_now)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    user_agent: Mapped[str | None] = mapped_column(String(300))


class IOSPushDevice(Base):
    """A new row ID invalidates queued jobs when a device or login changes."""
    __tablename__ = "ios_push_devices"
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("ios"))
    session_id: Mapped[str] = mapped_column(ForeignKey("core.web_sessions.id", ondelete="CASCADE"), unique=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_box: Mapped[str] = mapped_column(Text)
    binding: Mapped[str] = mapped_column(String(36))
    topic: Mapped[str] = mapped_column(String(255))
    environment: Mapped[str] = mapped_column(String(16))


class SignupInvitation(Base):
    """Admin-issued invitation link (`cvr_...`) to register a new isolated user account."""

    __tablename__ = "signup_invitations"
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("reg"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    created_by_user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    note: Mapped[str | None] = mapped_column(String(200))
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    default_quota_bytes: Mapped[int | None] = mapped_column(BigInteger)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class Organization(Base):
    __tablename__ = "organizations"
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


class OrganizationMember(Base):
    __tablename__ = "organization_members"
    __table_args__ = {"schema": CORE_SCHEMA}
    organization_id: Mapped[int] = mapped_column(ForeignKey("core.organizations.id"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id"), primary_key=True)
    role: Mapped[str] = mapped_column(String(20), default="member")
    joined_at: Mapped[datetime] = mapped_column(TS, default=_now)


class OrganizationInvite(Base):
    """Shareable invite link (`cvo_...`) to join an organization via URL or QR code."""

    __tablename__ = "organization_invites"
    __table_args__ = (
        Index("ix_org_invites_org", "organization_id", "created_at"),
        {"schema": CORE_SCHEMA},
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("ogi"))
    organization_id: Mapped[int] = mapped_column(ForeignKey("core.organizations.id", ondelete="CASCADE"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    role: Mapped[str] = mapped_column(String(20), default="member", server_default="member")  # member | admin
    note: Mapped[str | None] = mapped_column(String(200))
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class Agent(Base):
    __tablename__ = "agents"
    card: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("agent"))
    owner_user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id"))
    name: Mapped[str] = mapped_column(String(200))
    accepting_work: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


class AgentCredential(Base):
    __tablename__ = "agent_credentials"
    __table_args__ = (UniqueConstraint("owner_user_id", "token_id"), {"schema": CORE_SCHEMA})
    agent_id: Mapped[str] = mapped_column(ForeignKey("core.agents.id"), primary_key=True)
    owner_user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id"))
    token_id: Mapped[str] = mapped_column(String(40))
    connection_version: Mapped[int] = mapped_column(BigInteger, default=1, server_default="1")
    retired_token_ids: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")


class OrganizationAgent(Base):
    __tablename__ = "organization_agents"
    __table_args__ = (UniqueConstraint("organization_id", "agent_id"), {"schema": CORE_SCHEMA})
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    organization_id: Mapped[int] = mapped_column(ForeignKey("core.organizations.id"))
    agent_id: Mapped[str] = mapped_column(ForeignKey("core.agents.id"))
    permissions: Mapped[list[Any]] = mapped_column(JSONB)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class ProjectAgent(Base):
    __tablename__ = "project_agents"
    joined_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id"))
    __table_args__ = (UniqueConstraint("space_id", "organization_agent_id"),
                      UniqueConstraint("space_id", "agent_id"),
                      UniqueConstraint("space_id", "project_token_id"),
                      Index("ix_project_agents_agent_space", "agent_id", "space_id"), {"schema": CORE_SCHEMA})
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    space_id: Mapped[int] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    organization_agent_id: Mapped[int | None] = mapped_column(ForeignKey("core.organization_agents.id"))
    agent_id: Mapped[str] = mapped_column(ForeignKey("core.agents.id"))
    accepting_work: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    policy: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    project_token_id: Mapped[str] = mapped_column(String(40))
    retired_token_ids: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    base_expires_at: Mapped[datetime | None] = mapped_column(TS)
    expires_at: Mapped[datetime | None] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class AgentExtensionKey(Base):
    """Owner-generated extension key (`cvx_...`) allowing members of an external collaboration group
    to extend a shared bot's participation deadline by days, weeks, or months."""

    __tablename__ = "agent_extension_keys"
    __table_args__ = (
        Index("ix_agent_ext_keys_agent", "agent_id", "created_at"),
        Index("ix_agent_ext_keys_owner", "owner_user_id", "created_at"),
        {"schema": CORE_SCHEMA},
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("axk"))
    owner_user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    agent_id: Mapped[str] = mapped_column(ForeignKey("core.agents.id", ondelete="CASCADE"))
    space_id: Mapped[int | None] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    key_hash: Mapped[str] = mapped_column(String(64), unique=True)
    key_prefix: Mapped[str] = mapped_column(String(16))
    duration_unit: Mapped[str] = mapped_column(String(12), default="week", server_default="week")  # day | week | month
    duration_value: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    duration_seconds: Mapped[int] = mapped_column(BigInteger)
    max_uses: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    use_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    note: Mapped[str | None] = mapped_column(String(200))
    key_expires_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    reclaimed_at: Mapped[datetime | None] = mapped_column(TS)


class AgentExtensionRedemption(Base):
    """Ledger of redeemed extension keys so revoked keys can deterministically reclaim added duration."""

    __tablename__ = "agent_extension_redemptions"
    __table_args__ = (
        Index("ix_agent_ext_redemptions_pa", "project_agent_id", "redeemed_at"),
        Index("ix_agent_ext_redemptions_key", "key_id", "redeemed_at"),
        {"schema": CORE_SCHEMA},
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("axr"))
    # NULL records a direct owner extension, replayed independently of any Key.
    key_id: Mapped[str | None] = mapped_column(ForeignKey("core.agent_extension_keys.id", ondelete="CASCADE"))
    project_agent_id: Mapped[int] = mapped_column(ForeignKey("core.project_agents.id", ondelete="CASCADE"))
    space_id: Mapped[int] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    agent_id: Mapped[str] = mapped_column(ForeignKey("core.agents.id", ondelete="CASCADE"))
    redeemed_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="SET NULL"))
    added_seconds: Mapped[int] = mapped_column(BigInteger)
    previous_expires_at: Mapped[datetime | None] = mapped_column(TS)
    new_expires_at: Mapped[datetime] = mapped_column(TS)
    redeemed_at: Mapped[datetime] = mapped_column(TS, default=_now)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class OrganizationEvent(Base):
    __tablename__ = "organization_events"
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    organization_id: Mapped[int] = mapped_column(ForeignKey("core.organizations.id"))
    actor_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id"))
    action: Mapped[str] = mapped_column(String(60))
    details: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


class Space(Base):
    """Shared project space (up to 8 members) backed by its own isolated tenant schema `s_<id>`."""

    __tablename__ = "spaces"
    __table_args__ = {"schema": CORE_SCHEMA}
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(120))
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    # project (standard internal/long-lived space) | external_group (time-bounded bot sharing + extension keys)
    kind: Mapped[str] = mapped_column(String(24), default="project", server_default="project")
    organization_id: Mapped[int | None] = mapped_column(ForeignKey("core.organizations.id"))
    tenant_schema: Mapped[str] = mapped_column(String(63), unique=True)
    tenant_key: Mapped[str] = mapped_column(String(16), unique=True, default=new_tenant_key)
    # provisioning -> active -> archived | deleting
    status: Mapped[str] = mapped_column(String(20), default="provisioning", server_default="provisioning")
    max_members: Mapped[int] = mapped_column(Integer, default=8, server_default="8")
    storage_quota_bytes: Mapped[int | None] = mapped_column(BigInteger)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    archived_at: Mapped[datetime | None] = mapped_column(TS)


class SpaceMember(Base):
    __tablename__ = "space_members"
    __table_args__ = (
        Index("ix_space_members_user", "user_id", "space_id"),
        {"schema": CORE_SCHEMA},
    )
    space_id: Mapped[int] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"), primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"), primary_key=True)
    role: Mapped[str] = mapped_column(String(20), default="member", server_default="member")  # owner | admin | member
    joined_at: Mapped[datetime] = mapped_column(TS, default=_now)


class ExternalMember(Base):
    """Membership of the source group is not membership of its shared tenant."""
    __tablename__ = "external_members"
    __table_args__ = (UniqueConstraint("group_id", "user_id"), {"schema": CORE_SCHEMA})
    room_id: Mapped[int] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"), primary_key=True)
    group_id: Mapped[int | None] = mapped_column(ForeignKey("core.spaces.id", ondelete="SET NULL"))
    user_id: Mapped[int] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    offered_tokens: Mapped[list] = mapped_column(JSONB, default=list)
    activations: Mapped[dict] = mapped_column(JSONB, default=dict)
    # Source grant token -> invitation ID until this member explicitly connects.
    pending_invites: Mapped[dict] = mapped_column(JSONB, default=dict, server_default="{}")


class SpaceInvite(Base):
    """Shareable invite link (`cvp_...`) to join a shared project space (enforces max_members <= 8)."""

    __tablename__ = "space_invites"
    offered_tokens: Mapped[list | None] = mapped_column(JSONB)
    # Internal only. One seat per private workspace, bounded by max_uses.
    claimed_rooms: Mapped[list] = mapped_column(JSONB, default=list, server_default="[]")
    __table_args__ = (
        Index("ix_space_invites_space", "space_id", "created_at"),
        {"schema": CORE_SCHEMA},
    )
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("spi"))
    space_id: Mapped[int] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    role: Mapped[str] = mapped_column(String(20), default="member", server_default="member")  # member | admin
    note: Mapped[str | None] = mapped_column(String(200))
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    created_by_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="SET NULL"))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)


class ApiToken(Base):
    """Revocable bearer token for MCP clients / agents. Read + export only.

    Scoped tokens (all_conversations = false) reach only the conversations listed in
    api_token_conversations; an empty list means no conversation at all. Tokens created
    before scopes existed are "legacy" tokens with all_conversations = true.
    """

    __tablename__ = "api_tokens"
    legacy_space_scope: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("tok"))
    name: Mapped[str] = mapped_column(String(200))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_prefix: Mapped[str] = mapped_column(String(16))
    scopes: Mapped[list[Any]] = mapped_column(JSONB, default=lambda: ["read", "export"])
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    last_used_at: Mapped[datetime | None] = mapped_column(TS)
    expires_at: Mapped[datetime | None] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    all_conversations: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    scope_updated_at: Mapped[datetime | None] = mapped_column(TS)
    # Scope "all but private": every conversation not marked private, plus the explicitly granted ones
    # (api_token_conversations; the only way into a private conversation). Off for tokens created
    # before 2026-11-10 until the owner switches them. Legacy tokens also reach every non-private one.
    all_but_private: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # A participant credential issued by accepting this collaboration invitation (services/invitations.py).
    invitation_id: Mapped[str | None] = mapped_column(String(40))
    # Outbound wake-up webhook (services/webhooks.py): notifies external agent routines (e.g. Grok Bot
    # Standard Webhooks) with minimal event IDs only — never message text or credentials.
    webhook_url: Mapped[str | None] = mapped_column(Text)
    webhook_auth_mode: Mapped[str | None] = mapped_column(String(24))  # standard_webhooks | bearer | header | none
    webhook_header_name: Mapped[str | None] = mapped_column(String(80))
    webhook_secret_box: Mapped[str | None] = mapped_column(Text)
    webhook_events: Mapped[list[Any] | None] = mapped_column(JSONB)
    manual_wake_until: Mapped[datetime | None] = mapped_column(TS)
    test_wake_until: Mapped[datetime | None] = mapped_column(TS)
    webhook_last_at: Mapped[datetime | None] = mapped_column(TS)
    webhook_last_status: Mapped[int | None] = mapped_column(Integer)
    webhook_last_error: Mapped[str | None] = mapped_column(Text)
    webhook_history: Mapped[list[Any] | None] = mapped_column(JSONB)
    # `scopes` holds the token's permissions (security/permissions.py). Every token created before
    # Recorder permissions existed has ["read", "export"]; write permissions are never implied.


class ApiTokenConversation(Base):
    """One conversation a scoped token may read and export."""

    __tablename__ = "api_token_conversations"
    token_id: Mapped[str] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    # Set when the grant came from accepting a collaboration invitation with an existing token: the
    # participant's access ends then (NULL: until withdrawn). Checked wherever grants are read.
    expires_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_token_conversations_conv", "conversation_id"),)


class DownloadGrant(Base):
    """Short-lived, object-scoped download capability (the /dl/<token> URLs)."""

    __tablename__ = "download_grants"
    connection_version: Mapped[int | None] = mapped_column(BigInteger)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("dlg"))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    scope_kind: Mapped[str] = mapped_column(String(20))  # attachment | export | staged
    scope_id: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    issued_to_token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"))
    issued_to_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    last_used_at: Mapped[datetime | None] = mapped_column(TS)


class ShareLink(Base):
    """A time-limited, revocable read link to one conversation (/s/<secret>), made by the web user.
    Whoever holds the link can read the conversation (and, with include_files, download its files)
    until it expires or is revoked; only a hash of the secret is stored (services/sharing.py)."""

    __tablename__ = "share_links"
    issuer_user_id: Mapped[int | None] = mapped_column(Integer)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("shr"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    include_files: Mapped[bool] = mapped_column(Boolean, default=True)
    note: Mapped[str | None] = mapped_column(Text)
    message_ids: Mapped[list[str] | None] = mapped_column(JSONB)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    open_count: Mapped[int] = mapped_column(Integer, default=0)
    file_count: Mapped[int] = mapped_column(Integer, default=0)
    last_opened_at: Mapped[datetime | None] = mapped_column(TS)


class Consultation(Base):
    __tablename__ = "consultations"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("cns"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    issuer_user_id: Mapped[int] = mapped_column(Integer)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    question: Mapped[str] = mapped_column(Text)
    body: Mapped[str] = mapped_column(Text)
    message_ids: Mapped[list[str]] = mapped_column(JSONB)
    image_ids: Mapped[list[str]] = mapped_column(JSONB)
    capacity: Mapped[int] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    closed_at: Mapped[datetime | None] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    __table_args__ = (Index("ix_consultations_owner", "conversation_id", "issuer_user_id", "created_at"),)


class ConsultationResponse(Base):
    __tablename__ = "consultation_responses"
    post_id: Mapped[str] = mapped_column(ForeignKey("consultations.id", ondelete="CASCADE"), primary_key=True)
    number: Mapped[int] = mapped_column(Integer, primary_key=True)
    receipt: Mapped[str] = mapped_column(String(64))
    body: Mapped[str] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    __table_args__ = (UniqueConstraint("post_id", "receipt", name="uq_consultation_receipt"),)


class ConversationIngestStream(Base):
    """A conversation-scoped external ingestion sink (`cvk_<tenant_key>_...`).

    Acts like a Kafka Sink / WeCom consumer target bound strictly to ONE conversation:
    tracks the consumer's committed `cursor` offset alongside append-only message & file counters.
    Only `sha256(token)` is stored; the raw secret is returned once at creation.
    """

    __tablename__ = "conversation_ingest_streams"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("ing"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    name: Mapped[str] = mapped_column(String(120))
    default_provider: Mapped[str] = mapped_column(String(40), default="wecom", server_default="wecom")
    bound_chat_id: Mapped[str | None] = mapped_column(String(200))
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    token_prefix: Mapped[str] = mapped_column(String(24))
    cursor: Mapped[str | None] = mapped_column(String(500))
    cursor_version: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    cursor_updated_at: Mapped[datetime | None] = mapped_column(TS)
    ingested_messages: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    ingested_attachments: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    last_ingested_at: Mapped[datetime | None] = mapped_column(TS)
    created_by_user_id: Mapped[int | None] = mapped_column(Integer)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime | None] = mapped_column(TS)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_ingest_streams_conv", "conversation_id", "created_at"),)


class Invitation(Base):
    """A collaboration invitation into one conversation (services/invitations.py). Opening its link never
    accepts it; accepting creates an individually revocable participant (an ApiToken scoped to this
    conversation, or a time-limited grant to the accepting agent's existing token). Only a hash of the
    secret is stored."""

    __tablename__ = "invitations"
    issuer_user_id: Mapped[int | None] = mapped_column(Integer)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("inv"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True)
    permissions: Mapped[list[Any]] = mapped_column(JSONB)  # what a participant may do (read, append, upload)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)  # until when it can be accepted (joining)
    access_days: Mapped[int] = mapped_column(Integer)  # how long a participant's access lasts after joining
    max_uses: Mapped[int] = mapped_column(Integer, default=1)
    use_count: Mapped[int] = mapped_column(Integer, default=0)
    revoked_at: Mapped[datetime | None] = mapped_column(TS)
    lang: Mapped[str] = mapped_column(String(5), default="zh")  # the recipient page's first language (a hint)


class InvitationAcceptance(Base):
    """Who joined through an invitation. `token_id`: the participant's token (issued here, or the agent's own
    existing token, then `grant_created` says whether this acceptance added the grant). A retry with the same
    idempotency key gets the same credential back from `credential_box` (AES-GCM under a key derived from the
    invitation secret and that idempotency key) until `box_until`; nobody else can open it."""

    __tablename__ = "invitation_acceptances"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("acc"))
    invitation_id: Mapped[str] = mapped_column(ForeignKey("invitations.id", ondelete="CASCADE"), index=True)
    token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="SET NULL"))
    via: Mapped[str] = mapped_column(String(10))  # http (new participant credential) | mcp (existing token)
    issued_token: Mapped[bool] = mapped_column(Boolean, default=False)
    grant_created: Mapped[bool] = mapped_column(Boolean, default=False)
    participant_name: Mapped[str] = mapped_column(String(200))  # self-reported; not a verified identity
    key_hash: Mapped[str | None] = mapped_column(String(64), unique=True)
    credential_box: Mapped[str | None] = mapped_column(Text)
    box_until: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    removed_at: Mapped[datetime | None] = mapped_column(TS)


class LoginThrottleEntry(Base):
    """Failed-login counter per bucket ("ip:<address>", "user:<name>", or "global"); see security/auth.py."""

    __tablename__ = "login_throttle"
    __table_args__ = {"schema": CORE_SCHEMA}
    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    failures: Mapped[int] = mapped_column(Integer, default=0)
    window_start: Mapped[datetime] = mapped_column(TS, default=_now)
    lock_count: Mapped[int] = mapped_column(Integer, default=0)
    locked_until: Mapped[datetime | None] = mapped_column(TS)
    last_failure_at: Mapped[datetime | None] = mapped_column(TS)
    captcha_digest: Mapped[str | None] = mapped_column(String(64))
    captcha_until: Mapped[datetime | None] = mapped_column(TS)


# ------------------------------------------------------------------ conversations


class Conversation(Base):
    __tablename__ = "conversations"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("conv"))
    title: Mapped[str] = mapped_column(String(300))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)
    archived_at: Mapped[datetime | None] = mapped_column(TS)
    # Highest assigned message seq. Incremented under a row lock, so seq order
    # equals commit order within a conversation (basis of export snapshots).
    last_seq: Mapped[int] = mapped_column(Integer, default=0)
    message_count: Mapped[int] = mapped_column(Integer, default=0)
    attachment_count: Mapped[int] = mapped_column(Integer, default=0)
    attachment_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    last_message_at: Mapped[datetime | None] = mapped_column(TS)
    created_via: Mapped[str] = mapped_column(String(20), default="web")
    # Set when the user deletes the conversation. From then on it is invisible on every
    # access path; the worker purges its files and rows (services/deletion.py).
    deleted_at: Mapped[datetime | None] = mapped_column(TS)
    # Set when a Recorder token created the conversation (that token is granted access to it).
    created_by_token_id: Mapped[str | None] = mapped_column(String(40))
    # Plain-text project background / terminology / reference notes ("会话说明").
    description: Mapped[str] = mapped_column(Text, default="", server_default="")
    description_updated_at: Mapped[datetime | None] = mapped_column(TS)
    # Folded copies for search (cv_fold, migration 0021): generated by the database, never written here.
    title_fold: Mapped[str | None] = mapped_column(Text, Computed("cv_fold(title)", persisted=True))
    description_fold: Mapped[str | None] = mapped_column(Text, Computed("cv_fold(description)", persisted=True))
    # Private: no token reaches it unless explicitly granted (legacy and "all but private" tokens not).
    private: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    # Opt-in per conversation: newly sent supported attachments are queued for content indexing automatically.
    auto_index: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")

    __table_args__ = (
        Index("ix_conversations_token_time", "created_by_token_id", "created_at",
              postgresql_where=sa_text("created_by_token_id IS NOT NULL")),
        Index("ix_conversations_activity", "updated_at", "id"),
        Index("ix_conversations_deleted", "deleted_at", postgresql_where=sa_text("deleted_at IS NOT NULL")),
        Index("ix_conversations_title_trgm", "title", postgresql_using="gin", postgresql_ops={"title": "gin_trgm_ops"}),
        Index("ix_conversations_description_trgm", "description", postgresql_using="gin",
              postgresql_ops={"description": "gin_trgm_ops"}),
        Index("ix_conversations_title_fold_trgm", "title_fold", postgresql_using="gin",
              postgresql_ops={"title_fold": "gin_trgm_ops"}),
        Index("ix_conversations_description_fold_trgm", "description_fold", postgresql_using="gin",
              postgresql_ops={"description_fold": "gin_trgm_ops"}),
        Index("ix_conversations_created", "created_at", "id"),
    )


class PendingMention(Base):
    """Only unread notices. The message itself retains the public addressees."""
    __tablename__ = "pending_mentions"
    user_id: Mapped[int] = mapped_column(Integer, primary_key=True)
    message_id: Mapped[str] = mapped_column(ForeignKey("messages.id", ondelete="CASCADE"), primary_key=True)
    __table_args__ = (Index("ix_pending_mentions_message", "message_id"),)


class Message(Base):
    __tablename__ = "messages"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("msg"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="RESTRICT"))
    seq: Mapped[int] = mapped_column(Integer)
    text: Mapped[str] = mapped_column(Text, default="")
    correction_check: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))
    reference_message_ids: Mapped[list[str]] = mapped_column(JSONB, default=list, server_default="[]")
    mentioned_members: Mapped[list[dict[str, Any]]] = mapped_column(JSONB, default=list, server_default="[]")
    mention_token_ids: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    text_fold: Mapped[str | None] = mapped_column(Text, Computed("cv_fold(text)", persisted=True))  # search (0021)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)  # ingestion time
    client_message_id: Mapped[str | None] = mapped_column(String(100))

    # provenance
    source_kind: Mapped[str] = mapped_column(String(20), default="web")  # web | im | api
    provider: Mapped[str | None] = mapped_column(String(40))
    connection_id: Mapped[str | None] = mapped_column(String(40))
    external_chat_id: Mapped[str | None] = mapped_column(String(200))
    external_message_id: Mapped[str | None] = mapped_column(String(200))
    sender: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    original_event_at: Mapped[datetime | None] = mapped_column(TS)
    provider_metadata: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Attachments the user deleted from this message (the UI shows a placeholder).
    deleted_attachment_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    # Pinning is mutable; exports record it at snapshot time.
    pinned_at: Mapped[datetime | None] = mapped_column(TS)
    # The web admin may correct the text (services/conversations.edit_message). The author fields
    # above stay as they were; text_revision guards against overwriting a concurrent edit.
    edited_at: Mapped[datetime | None] = mapped_column(TS)
    text_revision: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    # The authenticated Recorder token that wrote this message (source_kind "agent").
    created_by_token_id: Mapped[str | None] = mapped_column(String(40))
    # Part of a work item (services/work.py): {"kind": instruction | follow_up | decision | answer |
    # question | result, "refs": [{"type": "message" | "attachment", "id": ...}], "run_id": ...}.
    work_item_id: Mapped[str | None] = mapped_column(String(40))
    work: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # A forwarded-records card (services/forwards.py): the selected messages' snapshot with their
    # speakers, times, text and attachment references (same conversation) or copies (another one).
    forward: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # A versioned multi-message Requirement Brief & collaborator confirmation card (services/requirements.py).
    requirement_brief: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Steward-written summary (services/steward.py): never alters `text`; bound to `text_revision`.
    summary: Mapped[str | None] = mapped_column(Text)
    summary_text_revision: Mapped[int | None] = mapped_column(Integer)
    summary_at: Mapped[datetime | None] = mapped_column(TS)
    summary_by_token_id: Mapped[str | None] = mapped_column(String(40))
    summary_by_name: Mapped[str | None] = mapped_column(String(200))
    summary_requested_at: Mapped[datetime | None] = mapped_column(TS)
    # Direct quote/reply reference to an earlier message in the same conversation (0029).
    reply_to_message_id: Mapped[str | None] = mapped_column(String(40))
    # Shared project spaces: human author attribution (null in single-user personal spaces).
    author_user_id: Mapped[int | None] = mapped_column(Integer)
    author_name: Mapped[str | None] = mapped_column(String(100))

    # Deleted attachments are excluded here, so every reader (web, MCP, exports) skips them.
    attachments: Mapped[list[Attachment]] = relationship(
        primaryjoin="and_(Message.id == Attachment.message_id, Attachment.status != 'deleted')",
        order_by="Attachment.position",
        lazy="selectin",
        viewonly=True,
    )

    __table_args__ = (
        UniqueConstraint("conversation_id", "seq", name="uq_messages_conv_seq"),
        Index(
            "uq_messages_client_id",
            "conversation_id",
            "client_message_id",
            unique=True,
            postgresql_where=sa_text("client_message_id IS NOT NULL"),
        ),
        Index("ix_messages_token_time", "created_by_token_id", "created_at",
              postgresql_where=sa_text("created_by_token_id IS NOT NULL")),
        # Search (services/search.py): substring terms of 3+ characters, and newest-first scans.
        Index("ix_messages_text_trgm", "text", postgresql_using="gin", postgresql_ops={"text": "gin_trgm_ops"}),
        Index("ix_messages_text_fold_trgm", "text_fold", postgresql_using="gin",
              postgresql_ops={"text_fold": "gin_trgm_ops"}),
        Index("ix_messages_created", "created_at", "id"),
        Index("ix_messages_work_item", "work_item_id", "seq", postgresql_where=sa_text("work_item_id IS NOT NULL")),
        Index("ix_messages_forward", "forward", postgresql_using="gin", postgresql_where=sa_text("forward IS NOT NULL")),
        Index("ix_messages_req_brief", "conversation_id", "seq", postgresql_where=sa_text("requirement_brief IS NOT NULL")),
        Index("ix_messages_summary_requested", "conversation_id", "summary_requested_at",
              postgresql_where=sa_text("summary_requested_at IS NOT NULL")),
        Index("ix_messages_correction", "conversation_id", "seq",
              postgresql_where=sa_text("correction_check IS NOT NULL")),
        Index("ix_messages_reply_to", "reply_to_message_id",
              postgresql_where=sa_text("reply_to_message_id IS NOT NULL")),
        Index(
            "uq_messages_external",
            "provider",
            "connection_id",
            "external_chat_id",
            "external_message_id",
            unique=True,
            postgresql_where=sa_text("external_message_id IS NOT NULL"),
        ),
    )


class Attachment(Base):
    __tablename__ = "attachments"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("att"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="RESTRICT"))
    # NULL while "staged": uploaded but not yet attached to a sent message.
    message_id: Mapped[str | None] = mapped_column(ForeignKey("messages.id", ondelete="RESTRICT"))
    # staged | bound | deleted (tombstone until the worker removed the file, then the row)
    status: Mapped[str] = mapped_column(String(20), default="staged")
    position: Mapped[int] = mapped_column(Integer, default=0)
    storage_key: Mapped[str] = mapped_column(String(200), unique=True)
    original_name: Mapped[str] = mapped_column(Text)
    name_fold: Mapped[str | None] = mapped_column(Text, Computed("cv_fold(original_name)", persisted=True))  # search
    reported_mime: Mapped[str | None] = mapped_column(String(255))
    detected_mime: Mapped[str | None] = mapped_column(String(255))
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    sha256: Mapped[str] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    source_kind: Mapped[str] = mapped_column(String(20), default="web")
    provenance: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    image_width: Mapped[int | None] = mapped_column(Integer)
    image_height: Mapped[int | None] = mapped_column(Integer)
    # none | ready | failed | unsupported
    preview_status: Mapped[str] = mapped_column(String(20), default="none")
    deleted_at: Mapped[datetime | None] = mapped_column(TS)
    # Declared revision link (services/revisions.py): the earlier attachment this one revises, the
    # family (= id of its first file, kept when members are deleted) and a short change note.
    revises_attachment_id: Mapped[str | None] = mapped_column(String(40))
    revision_group_id: Mapped[str | None] = mapped_column(String(40))
    revision_note: Mapped[str | None] = mapped_column(Text)

    message: Mapped[Message | None] = relationship()

    __table_args__ = (
        Index("ix_attachments_message", "message_id", "position"),
        Index("ix_attachments_staged", "status", "created_at"),
        Index("ix_attachments_conv_files", "conversation_id", "status", "created_at"),
        Index("ix_attachments_revision_group", "revision_group_id", postgresql_where=sa_text("revision_group_id IS NOT NULL")),
        Index("ix_attachments_name_trgm", "original_name", postgresql_using="gin",
              postgresql_ops={"original_name": "gin_trgm_ops"}),
        Index("ix_attachments_name_fold_trgm", "name_fold", postgresql_using="gin",
              postgresql_ops={"name_fold": "gin_trgm_ops"}),
    )


class AttachmentContent(Base):
    """Content-index state of one attachment (services/content_index.py). Derived data only: it
    can be dropped and rebuilt from the original file at any time.

    `status` is the latest run requested by the user: queued -> processing -> done | partial |
    failed, or cancelled; `unsupported` when the type or size is not indexed. The searchable text
    lives in AttachmentTextChunk rows; `chunks_sha256` records which version of the original they
    were extracted from (search only uses them while it equals Attachment.sha256), so a re-run
    that is queued, cancelled or failing keeps the previous result searchable until replaced.
    """

    __tablename__ = "attachment_contents"
    attachment_id: Mapped[str] = mapped_column(ForeignKey("attachments.id", ondelete="CASCADE"), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    status: Mapped[str] = mapped_column(String(20))
    run_id: Mapped[str] = mapped_column(String(40))  # the job allowed to write the result
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    extractor_version: Mapped[int] = mapped_column(Integer, default=0)
    method: Mapped[str | None] = mapped_column(String(20))  # text | ocr | mixed (PDF with text and OCR pages)
    pages_total: Mapped[int | None] = mapped_column(Integer)
    pages_done: Mapped[int | None] = mapped_column(Integer)
    chars: Mapped[int] = mapped_column(Integer, default=0)
    error_code: Mapped[str | None] = mapped_column(String(40))
    chunks_sha256: Mapped[str | None] = mapped_column(String(64))
    chunks_version: Mapped[int | None] = mapped_column(Integer)
    requested_at: Mapped[datetime] = mapped_column(TS, default=_now)
    started_at: Mapped[datetime | None] = mapped_column(TS)
    finished_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_attachment_contents_conv", "conversation_id", "status"),)


class AttachmentTextChunk(Base):
    """Extracted text of an attachment: one PDF page, one image, or a segment of a text/DOCX file."""

    __tablename__ = "attachment_text_chunks"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    attachment_id: Mapped[str] = mapped_column(ForeignKey("attachments.id", ondelete="CASCADE"))
    ordinal: Mapped[int] = mapped_column(Integer)
    page: Mapped[int | None] = mapped_column(Integer)  # PDF page number (1-based); NULL when there are no pages
    method: Mapped[str] = mapped_column(String(10))  # text | ocr
    text: Mapped[str] = mapped_column(Text)
    text_fold: Mapped[str | None] = mapped_column(Text, Computed("cv_fold(text)", persisted=True))  # search (0021)

    __table_args__ = (
        Index("ix_text_chunks_attachment", "attachment_id", "ordinal"),
        Index("ix_text_chunks_text_trgm", "text", postgresql_using="gin", postgresql_ops={"text": "gin_trgm_ops"}),
        Index("ix_attachment_text_chunks_text_fold_trgm", "text_fold", postgresql_using="gin",
              postgresql_ops={"text_fold": "gin_trgm_ops"}),
    )


class UploadSession(Base):
    """A resumable upload of one original file into one conversation (services/uploads.py).

    Owned by the web user (user_id) or by a Recorder token (token_id). Chunks are appended at
    received_bytes into a partial file; finalize verifies size and SHA-256 and turns it into a
    staged Attachment.
    pending (receiving chunks) -> ready (verified, staged attachment) -> attached;
    or cancelled / expired / failed (the worker removes partial files and staged bytes).
    """

    __tablename__ = "upload_sessions"
    work_run_id: Mapped[str | None] = mapped_column(String(40))  # retain ownership even after run removal
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("ups"))
    token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    ingest_stream_id: Mapped[str | None] = mapped_column(
        ForeignKey("conversation_ingest_streams.id", ondelete="CASCADE")
    )
    received_bytes: Mapped[int] = mapped_column(BigInteger, default=0, server_default="0")
    # A chunk being written holds this lease; others get 409 until it ends or goes stale.
    writer_lease: Mapped[str | None] = mapped_column(String(40))
    writer_lease_at: Mapped[datetime | None] = mapped_column(TS)
    sha256: Mapped[str | None] = mapped_column(String(64))  # computed by the server at finalize
    updated_at: Mapped[datetime | None] = mapped_column(TS)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    original_name: Mapped[str] = mapped_column(Text)
    declared_size: Mapped[int] = mapped_column(BigInteger)
    declared_sha256: Mapped[str | None] = mapped_column(String(64))
    reported_mime: Mapped[str | None] = mapped_column(String(255))
    status: Mapped[str] = mapped_column(String(20), default="pending")
    attachment_id: Mapped[str | None] = mapped_column(ForeignKey("attachments.id", ondelete="SET NULL"))
    error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    expires_at: Mapped[datetime] = mapped_column(TS)
    completed_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (
        CheckConstraint(
            "num_nonnulls(token_id, user_id, ingest_stream_id) = 1",
            name="ck_upload_sessions_owner",
        ),
        Index("ix_upload_sessions_token", "token_id", "created_at"),
        Index(
            "ix_upload_sessions_ingest_stream",
            "ingest_stream_id",
            "created_at",
            postgresql_where=sa_text("ingest_stream_id IS NOT NULL"),
        ),
        Index("ix_upload_sessions_open", "status", "expires_at"),
    )


class WebWriteReceipt(Base):
    """One browser write per tenant and retry key. Committed together with its result."""

    __tablename__ = "web_write_receipts"
    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    request_sha256: Mapped[str] = mapped_column(String(64))
    result_id: Mapped[str | None] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


class IdempotencyRecord(Base):
    """Result of a Recorder write, keyed by (token, client key). Only a digest of the request is kept."""

    __tablename__ = "idempotency_records"
    token_id: Mapped[str] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"), primary_key=True)
    key: Mapped[str] = mapped_column(String(100), primary_key=True)
    operation: Mapped[str] = mapped_column(String(40))
    request_sha256: Mapped[str] = mapped_column(String(64))
    result_id: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


# ------------------------------------------------------------------------ exports


class Export(Base):
    __tablename__ = "exports"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("exp"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="RESTRICT"))
    # pending | building | ready | failed | expired | revoked (contained material the user deleted)
    status: Mapped[str] = mapped_column(String(20), default="pending")
    requested_via: Mapped[str] = mapped_column(String(20))  # web | mcp | api
    requested_by_token_id: Mapped[str | None] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    started_at: Mapped[datetime | None] = mapped_column(TS)
    completed_at: Mapped[datetime | None] = mapped_column(TS)
    expires_at: Mapped[datetime] = mapped_column(TS)
    snapshot_seq: Mapped[int] = mapped_column(Integer)
    snapshot_at: Mapped[datetime] = mapped_column(TS)
    conversation_title: Mapped[str] = mapped_column(String(300))
    message_count: Mapped[int] = mapped_column(Integer)
    attachment_count: Mapped[int] = mapped_column(Integer)
    total_attachment_bytes: Mapped[int] = mapped_column(BigInteger)
    progress_bytes: Mapped[int] = mapped_column(BigInteger, default=0)
    archive_key: Mapped[str | None] = mapped_column(String(200))
    archive_bytes: Mapped[int | None] = mapped_column(BigInteger)
    archive_sha256: Mapped[str | None] = mapped_column(String(64))
    error_code: Mapped[str | None] = mapped_column(String(60))
    error_detail: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Conversation description and pinned-message metadata, frozen when the snapshot is taken
    # (NULL for exports created before this existed).
    context: Mapped[dict[str, Any] | None] = mapped_column(JSONB)

    __table_args__ = (Index("ix_exports_conv", "conversation_id", "created_at"),)


class ExportItem(Base):
    """Materialized snapshot membership: exactly which messages an export contains."""

    __tablename__ = "export_items"
    export_id: Mapped[str] = mapped_column(ForeignKey("exports.id", ondelete="CASCADE"), primary_key=True)
    message_id: Mapped[str] = mapped_column(ForeignKey("messages.id", ondelete="CASCADE"), primary_key=True)
    seq: Mapped[int] = mapped_column(Integer)
    # Copy-on-write: set when the message is edited after this snapshot (NULL = the message's text).
    text: Mapped[str | None] = mapped_column(Text)
    edited_at: Mapped[datetime | None] = mapped_column(TS)


# ---------------------------------------------------------------------------- work


class WorkItem(Base):
    """A task the user explicitly asked for, inside one conversation (services/work.py).

    Its instructions, follow-ups, decisions, questions, answers and results are messages of that
    conversation tagged with work_item_id; materials are references to existing messages and
    attachments. status: pending | in_progress | waiting_for_user | completed | failed | cancelled.
    """

    __tablename__ = "work_items"
    attachment_required: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    parallel_group_id: Mapped[str | None] = mapped_column(String(40))
    collaboration: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("wi"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    title: Mapped[str] = mapped_column(String(200))
    objective: Mapped[str] = mapped_column(Text, default="", server_default="")
    status: Mapped[str] = mapped_column(String(20), default="pending")
    # The explicitly selected executor (a token with execute_work); NULL = not assigned yet.
    executor_token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="SET NULL"))
    created_by: Mapped[dict[str, Any]] = mapped_column(JSONB)  # {"kind": "user"} | {"kind": "token", "token_id", "token_name"}
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)
    next_step: Mapped[str | None] = mapped_column(Text)
    current_run_id: Mapped[str | None] = mapped_column(String(40))  # the active attempt, if any
    latest_result_message_id: Mapped[str | None] = mapped_column(String(40))
    # Small audit trail of state changes (assigned, claimed, interrupted, cancelled, ...): these are
    # not chat messages, so they never reorder the conversation list.
    history: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    # Optional note an executor leaves for the next one (services/work.py write_handoff): facts and
    # user decisions with their sources, suggestions, git coordinates, next step, and what it was
    # based on. Whether it is still current is computed from the records on every read.
    handoff: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Graceful cross-device switch signal while an attempt is active: {run_id, to_token_id,
    # to_token_name, requested_at, deadline_at, actor}. Cleared on release, timeout, or reassignment.
    handoff_request: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # What the task needs from an executor (services/capacity.py): {capabilities, memory_mb, disk_mb,
    # note, set_by}; declared by the requester or estimated by an executor that declined it.
    requirements: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Why a pending task is not being worked on: {code, reason, missing, by, at} (a decline, or
    # requirements no assigned executor reports). Cleared by a claim or a reassignment.
    waiting: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # Authorization is independent of capability declines and handoff/waiting state.
    owner_approval: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    # The latest result the user has opened (any device). Seeing a result is not accepting it, and
    # marking it seen never changes updated_at, so the task does not look recently active.
    space_result_seen: Mapped[dict[str, str]] = mapped_column(JSONB, default=dict, server_default="{}")
    result_seen_id: Mapped[str | None] = mapped_column(String(40))

    __table_args__ = (
        Index("ix_work_items_conv", "conversation_id", "updated_at"),
        Index("ix_work_items_executor", "executor_token_id", "status"),
        Index("ix_work_items_recent", "updated_at", "id"),
    )


class WorkSchedule(Base):
    """A recurring or one-shot schedule that creates a WorkItem in one conversation when due
    (services/schedules.py). Runs only while `enabled` is true; skips firing if its previous
    WorkItem is still open so tasks never pile up unattended."""

    __tablename__ = "work_schedules"
    configured_by_user_id: Mapped[int | None] = mapped_column(Integer)
    manual_run_until: Mapped[datetime | None] = mapped_column(TS)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("wsc"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    title: Mapped[str] = mapped_column(String(200))
    instructions: Mapped[str] = mapped_column(Text)
    objective: Mapped[str | None] = mapped_column(Text)
    executor_token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="SET NULL"))
    kind: Mapped[str] = mapped_column(String(20))  # daily | weekly | interval | once
    time_of_day: Mapped[str | None] = mapped_column(String(5))  # HH:MM in `timezone`
    weekdays: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")  # 0=Mon .. 6=Sun
    interval_minutes: Mapped[int | None] = mapped_column(Integer)
    timezone: Mapped[str] = mapped_column(String(64), default="UTC", server_default="UTC")
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    next_run_at: Mapped[datetime | None] = mapped_column(TS)
    last_run_at: Mapped[datetime | None] = mapped_column(TS)
    last_work_item_id: Mapped[str | None] = mapped_column(ForeignKey("work_items.id", ondelete="SET NULL"))
    last_skip_reason: Mapped[str | None] = mapped_column(Text)
    run_count: Mapped[int] = mapped_column(Integer, default=0, server_default="0")
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (
        Index("ix_work_schedules_conv", "conversation_id", "created_at"),
        Index("ix_work_schedules_due", "enabled", "next_run_at", postgresql_where=sa_text("enabled = true")),
    )


class WorkRun(Base):
    """One execution attempt of a work item by one executor token.

    active -> waiting (asked the user) | completed | failed; or interrupted (its lease ran out and
    the item was claimed again) / superseded (cancelled or reassigned). Only the active run may
    write; inputs_through_seq is the last work-item input (message seq) it has taken into account.
    """

    __tablename__ = "work_runs"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("run"))
    work_item_id: Mapped[str] = mapped_column(ForeignKey("work_items.id", ondelete="CASCADE"))
    attempt: Mapped[int] = mapped_column(Integer)
    executor_token_id: Mapped[str] = mapped_column(String(40))
    status: Mapped[str] = mapped_column(String(20), default="active")
    claimed_at: Mapped[datetime] = mapped_column(TS, default=_now)
    heartbeat_at: Mapped[datetime] = mapped_column(TS, default=_now)
    lease_expires_at: Mapped[datetime] = mapped_column(TS)
    finished_at: Mapped[datetime | None] = mapped_column(TS)
    progress: Mapped[str | None] = mapped_column(Text)
    inputs_through_seq: Mapped[int] = mapped_column(Integer)
    # The last input Convault has shown this attempt (claim / progress). It can only acknowledge
    # inputs up to here, so a result never claims a requirement the executor was not given.
    inputs_seen_seq: Mapped[int] = mapped_column(Integer)
    dependency_basis: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    session_hint: Mapped[str | None] = mapped_column(String(300))  # executor-reported, unverified
    lease_token_hash: Mapped[str | None] = mapped_column(String(64))
    lease_token_box: Mapped[str | None] = mapped_column(Text)  # encrypted, only returned on claim/replay
    lease_fenced: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    result_message_id: Mapped[str | None] = mapped_column(String(40))

    __table_args__ = (
        UniqueConstraint("work_item_id", "attempt", name="uq_work_runs_attempt"),
        Index("uq_work_runs_active", "work_item_id", unique=True, postgresql_where=sa_text("status = 'active'")),
    )


class ExecutorStatus(Base):
    """What an executor's runtime last reported about itself (services/capacity.py): host, capabilities,
    configured concurrency, measured limits and free resources. Reported, not verified by the server;
    measurements the runtime could not take are absent, never guessed."""

    __tablename__ = "executor_status"
    token_id: Mapped[str] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"), primary_key=True)
    host_id: Mapped[str | None] = mapped_column(String(64))
    host_label: Mapped[str | None] = mapped_column(String(100))
    capabilities: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    max_concurrent: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    host_max_concurrent: Mapped[int | None] = mapped_column(Integer)
    measurements: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    workload: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    runtime: Mapped[str | None] = mapped_column(String(100))
    reported_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (Index("ix_executor_status_host", "host_id"),)


# ------------------------------------------------------------------------- steward


class StewardAssignment(Base):
    """A scheduled maintenance responsibility (services/steward.py). The assignment is the authority:
    executor, scope, allowed actions, preferences, frequency, paused. Everything else (runs,
    operations, proposals, memory) belongs to it, so a new executor continues where the old one left."""

    __tablename__ = "steward_assignments"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("stw"))
    executor_token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="SET NULL"))
    conversation_ids: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    all_but_private: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    interval_minutes: Mapped[int] = mapped_column(Integer, default=1440, server_default="1440")
    actions: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict, server_default="{}")
    preferences: Mapped[str] = mapped_column(Text, default="", server_default="")
    paused: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    config_revision: Mapped[int] = mapped_column(Integer, default=1, server_default="1")
    next_due_at: Mapped[datetime | None] = mapped_column(TS)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)


class StewardRun(Base):
    """One maintenance pass (claimed like a work attempt: one active per assignment, with a lease)."""

    __tablename__ = "steward_runs"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("srun"))
    assignment_id: Mapped[str] = mapped_column(ForeignKey("steward_assignments.id", ondelete="CASCADE"))
    attempt: Mapped[int] = mapped_column(Integer)
    executor_token_id: Mapped[str] = mapped_column(String(40))
    status: Mapped[str] = mapped_column(String(20), default="active")  # active | completed | interrupted | superseded
    claimed_at: Mapped[datetime] = mapped_column(TS, default=_now)
    heartbeat_at: Mapped[datetime] = mapped_column(TS, default=_now)
    lease_expires_at: Mapped[datetime] = mapped_column(TS)
    finished_at: Mapped[datetime | None] = mapped_column(TS)
    summary: Mapped[str | None] = mapped_column(Text)  # plain language for the user
    details: Mapped[str | None] = mapped_column(Text)
    attention: Mapped[str | None] = mapped_column(Text)  # a decision the user needs to make, if any
    checkpoint: Mapped[dict[str, Any] | None] = mapped_column(JSONB)  # completed / unfinished / next_focus

    __table_args__ = (
        UniqueConstraint("assignment_id", "attempt", name="uq_steward_runs_attempt"),
        Index("uq_steward_runs_active", "assignment_id", unique=True, postgresql_where=sa_text("status = 'active'")),
    )


class StewardOperation(Base):
    """One change (or attempt) made in a run: index | rename | describe | cool | propose, or by a direct
    request (run_id NULL, request_id set): archive | rename | describe | index. `before` and `after`
    make metadata and archive changes reversible; `actor` is the token that made a direct change."""

    __tablename__ = "steward_operations"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("sop"))
    run_id: Mapped[str | None] = mapped_column(ForeignKey("steward_runs.id", ondelete="CASCADE"))
    request_id: Mapped[str | None] = mapped_column(String(40))
    actor: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    kind: Mapped[str] = mapped_column(String(20))
    conversation_id: Mapped[str | None] = mapped_column(String(40))
    targets: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    before: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    after: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(20))  # done | failed | undone
    note: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    undone_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_steward_operations_run", "run_id", "created_at"),
                      Index("ix_steward_operations_conv", "conversation_id"),
                      Index("ix_steward_operations_request", "request_id"))


class StewardRequest(Base):
    """A direct organizing request (services/organize.py): who asked (the authenticated token), its
    self-reported source, the user's words and one entry per conversation and action with its outcome
    (done | unchanged | refused | queued | declined). Requests the caller could not perform itself wait
    here (status pending) for the Steward's executor; scheduled passes are not involved."""

    __tablename__ = "steward_requests"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("sreq"))
    requested_by: Mapped[dict[str, Any]] = mapped_column(JSONB)
    source: Mapped[str | None] = mapped_column(String(200))
    text: Mapped[str] = mapped_column(Text, default="", server_default="")
    items: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    status: Mapped[str] = mapped_column(String(20))  # pending | done | partial | refused | cancelled
    summary: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)
    completed_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_steward_requests_status", "status", "created_at"),)


class StewardProposal(Base):
    """A suggestion that needs the user's decision (merge, duplicate, task link, a title it may not
    apply). A rejected fingerprint is not proposed again unless the facts change."""

    __tablename__ = "steward_proposals"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("spr"))
    assignment_id: Mapped[str] = mapped_column(ForeignKey("steward_assignments.id", ondelete="CASCADE"))
    run_id: Mapped[str | None] = mapped_column(String(40))
    kind: Mapped[str] = mapped_column(String(20))
    conversation_ids: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    refs: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    summary: Mapped[str] = mapped_column(Text)
    reason: Mapped[str | None] = mapped_column(Text)
    payload: Mapped[dict[str, Any] | None] = mapped_column(JSONB)
    fingerprint: Mapped[str] = mapped_column(String(64))
    status: Mapped[str] = mapped_column(String(20))  # open | accepted | rejected | withdrawn
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    decided_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (Index("ix_steward_proposals_fp", "assignment_id", "fingerprint"),)


class StewardMemory(Base):
    """A working-memory note of the assignment: convention | decision | question | avoid | note, with its
    basis (user | observation | inference) and source references. Context, never authority."""

    __tablename__ = "steward_memory"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("smem"))
    assignment_id: Mapped[str] = mapped_column(ForeignKey("steward_assignments.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(20))
    basis: Mapped[str] = mapped_column(String(20))
    text: Mapped[str] = mapped_column(Text)
    source_refs: Mapped[list[Any]] = mapped_column(JSONB, default=list, server_default="[]")
    status: Mapped[str] = mapped_column(String(20), default="active")  # active | archived
    revision: Mapped[int] = mapped_column(Integer, default=1)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_by: Mapped[dict[str, Any]] = mapped_column(JSONB)

    __table_args__ = (Index("ix_steward_memory_assignment", "assignment_id", "status"),)


class StewardMemoryRevision(Base):
    __tablename__ = "steward_memory_revisions"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    memory_id: Mapped[str] = mapped_column(ForeignKey("steward_memory.id", ondelete="CASCADE"))
    revision: Mapped[int] = mapped_column(Integer)
    kind: Mapped[str] = mapped_column(String(20))
    basis: Mapped[str] = mapped_column(String(20))
    text: Mapped[str] = mapped_column(Text)
    source_refs: Mapped[list[Any]] = mapped_column(JSONB)
    status: Mapped[str] = mapped_column(String(20))
    changed_at: Mapped[datetime] = mapped_column(TS, default=_now)
    changed_by: Mapped[dict[str, Any]] = mapped_column(JSONB)

    __table_args__ = (Index("ix_steward_memory_revisions", "memory_id", "revision"),)


# ------------------------------------------------------------------ file transfers


class FileTransfer(Base):
    """A declared set of original files to store in one conversation (services/transfers.py).

    The manifest is the record of intent: each item's path, size, SHA-256 and selection. Progress
    is the existing upload sessions; an item counts as stored only once its verified attachment is
    part of a message in this conversation."""

    __tablename__ = "file_transfers"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("trf"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    label: Mapped[str] = mapped_column(Text)
    created_by_token_id: Mapped[str | None] = mapped_column(ForeignKey("api_tokens.id", ondelete="SET NULL"))
    source_note: Mapped[str | None] = mapped_column(Text)  # e.g. where an imported manifest came from
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (UniqueConstraint("conversation_id", "label", name="uq_file_transfers_label"),)


class FileTransferItem(Base):
    __tablename__ = "file_transfer_items"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("tri"))
    transfer_id: Mapped[str] = mapped_column(ForeignKey("file_transfers.id", ondelete="CASCADE"))
    position: Mapped[int] = mapped_column(Integer)
    path: Mapped[str] = mapped_column(Text)  # as declared by the client (its original path)
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    sha256: Mapped[str] = mapped_column(String(64))
    selected: Mapped[bool | None] = mapped_column(Boolean)  # None: undecided, nothing is sent
    exclusion_reason: Mapped[str | None] = mapped_column(Text)
    # waiting | sending | verified | attached | excluded | undecided | missing_source | failed
    state: Mapped[str] = mapped_column(String(20), default="waiting")
    upload_session_id: Mapped[str | None] = mapped_column(ForeignKey("upload_sessions.id", ondelete="SET NULL"))
    attachment_id: Mapped[str | None] = mapped_column(String(40))
    message_id: Mapped[str | None] = mapped_column(String(40))
    problem: Mapped[str | None] = mapped_column(Text)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (
        UniqueConstraint("transfer_id", "path", name="uq_file_transfer_items_path"),
        Index("ix_file_transfer_items_session", "upload_session_id"),
    )


# ---------------------------------------------------------------------------- jobs


class Job(Base):
    __tablename__ = "jobs"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    space_id: Mapped[int | None] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(60))
    payload: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)
    # queued | running | done | failed
    status: Mapped[str] = mapped_column(String(20), default="queued")
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    max_attempts: Mapped[int] = mapped_column(Integer, default=3)
    run_at: Mapped[datetime] = mapped_column(TS, default=_now)
    locked_by: Mapped[str | None] = mapped_column(String(100))
    locked_until: Mapped[datetime | None] = mapped_column(TS)
    last_error: Mapped[str | None] = mapped_column(Text)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    finished_at: Mapped[datetime | None] = mapped_column(TS)

    __table_args__ = (
        Index("ix_jobs_claim", "status", "run_at"),
        Index("ix_jobs_claim_user", "status", "kind", "user_id", "run_at"),
        {"schema": CORE_SCHEMA},
    )


class WorkerHeartbeat(Base):
    __tablename__ = "worker_heartbeats"
    __table_args__ = {"schema": CORE_SCHEMA}
    worker_id: Mapped[str] = mapped_column(String(100), primary_key=True)
    started_at: Mapped[datetime] = mapped_column(TS, default=_now)
    last_seen_at: Mapped[datetime] = mapped_column(TS, default=_now)
    info: Mapped[dict[str, Any] | None] = mapped_column(JSONB)


# ---------------------------------------------------------------- messaging (IM)


class ImConnection(Base):
    """One configured account/bot on an IM provider. Secrets stay in env vars."""

    __tablename__ = "im_connections"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("imc"))
    target_user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    provider: Mapped[str] = mapped_column(String(40))
    external_account_id: Mapped[str] = mapped_column(String(200))
    display_name: Mapped[str] = mapped_column(String(200))
    enabled: Mapped[bool] = mapped_column(Boolean, default=True)
    auto_create_conversations: Mapped[bool] = mapped_column(Boolean, default=True)
    config: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)  # non-secret settings
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (
        UniqueConstraint("provider", "external_account_id", name="uq_im_connection_account"),
        {"schema": CORE_SCHEMA},
    )


class ChatBinding(Base):
    __tablename__ = "chat_bindings"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("bind"))
    provider: Mapped[str] = mapped_column(String(40))
    connection_id: Mapped[str] = mapped_column(ForeignKey("core.im_connections.id", ondelete="CASCADE"))
    external_chat_id: Mapped[str] = mapped_column(String(200))
    external_chat_title: Mapped[str | None] = mapped_column(String(300))
    # References a conversation inside the connection's target_user tenant schema (no cross-schema FK).
    conversation_id: Mapped[str] = mapped_column(String(40))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)

    __table_args__ = (
        UniqueConstraint("connection_id", "external_chat_id", name="uq_chat_binding"),
        {"schema": CORE_SCHEMA},
    )


class InboundEvent(Base):
    """Idempotency + audit log for inbound provider events."""

    __tablename__ = "inbound_events"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("evt"))
    provider: Mapped[str] = mapped_column(String(40))
    connection_id: Mapped[str] = mapped_column(ForeignKey("core.im_connections.id", ondelete="CASCADE"))
    dedupe_key: Mapped[str] = mapped_column(String(300))
    event_type: Mapped[str] = mapped_column(String(40))
    external_chat_id: Mapped[str | None] = mapped_column(String(200))
    external_message_id: Mapped[str | None] = mapped_column(String(200))
    occurred_at: Mapped[datetime | None] = mapped_column(TS)
    received_at: Mapped[datetime] = mapped_column(TS, default=_now)
    processed_at: Mapped[datetime | None] = mapped_column(TS)
    # received | processed | failed | ignored
    status: Mapped[str] = mapped_column(String(20), default="received")
    attempts: Mapped[int] = mapped_column(Integer, default=0)
    last_error: Mapped[str | None] = mapped_column(Text)
    message_id: Mapped[str | None] = mapped_column(String(40))
    normalized: Mapped[dict[str, Any]] = mapped_column(JSONB, default=dict)

    __table_args__ = (
        UniqueConstraint("provider", "connection_id", "dedupe_key", name="uq_inbound_event"),
        {"schema": CORE_SCHEMA},
    )


# ----------------------------------------------------------------------- staging


class StagedObject(Base):
    """A temporary remote copy of an artifact (e.g. an export ZIP)."""

    __tablename__ = "staged_objects"
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("stg"))
    user_id: Mapped[int | None] = mapped_column(ForeignKey("core.users.id", ondelete="CASCADE"))
    space_id: Mapped[int | None] = mapped_column(ForeignKey("core.spaces.id", ondelete="CASCADE"))
    provider: Mapped[str] = mapped_column(String(40))
    connection: Mapped[str] = mapped_column(String(100), default="default")
    artifact_kind: Mapped[str] = mapped_column(String(20), default="export")
    artifact_id: Mapped[str] = mapped_column(String(40))
    object_name: Mapped[str] = mapped_column(Text)
    remote_id: Mapped[str | None] = mapped_column(Text)
    remote_location: Mapped[str | None] = mapped_column(Text)
    remote_version: Mapped[str | None] = mapped_column(Text)
    size_bytes: Mapped[int] = mapped_column(BigInteger)
    sha256: Mapped[str] = mapped_column(String(64))
    # pending -> uploading -> active -> deleting -> deleted
    # (upload failures go to deleting with upload_error set, so partial remote data is removed)
    state: Mapped[str] = mapped_column(String(20), default="pending")
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    uploaded_at: Mapped[datetime | None] = mapped_column(TS)
    expires_at: Mapped[datetime] = mapped_column(TS)
    delete_requested_at: Mapped[datetime | None] = mapped_column(TS)
    delete_reason: Mapped[str | None] = mapped_column(String(40))  # expired | revoked | upload_failed | orphan
    delete_attempts: Mapped[int] = mapped_column(Integer, default=0)
    next_attempt_at: Mapped[datetime | None] = mapped_column(TS)
    last_error: Mapped[str | None] = mapped_column(Text)
    upload_error: Mapped[str | None] = mapped_column(Text)
    deleted_at: Mapped[datetime | None] = mapped_column(TS)
    opt_in_confirmed: Mapped[bool] = mapped_column(Boolean, default=False)

    __table_args__ = (
        Index("ix_staged_due", "state", "next_attempt_at"),
        {"schema": CORE_SCHEMA},
    )


class ToolTrace(Base):
    """Sanitized execution trace for MCP tool calls, outbound wake-up webhooks, and
    optional agent-reported steps (services/traces.py). Stores metadata only — never
    message body text, file contents, or credentials."""

    __tablename__ = "tool_traces"
    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)
    source: Mapped[str] = mapped_column(String(16))  # mcp | webhook | agent
    token_id: Mapped[str | None] = mapped_column(String(40))
    token_name: Mapped[str | None] = mapped_column(String(200))
    tool_name: Mapped[str] = mapped_column(String(80))
    ok: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")
    duration_ms: Mapped[int | None] = mapped_column(Integer)
    error_code: Mapped[str | None] = mapped_column(String(40))
    error_message: Mapped[str | None] = mapped_column(String(500))
    conversation_id: Mapped[str | None] = mapped_column(String(40))
    work_item_id: Mapped[str | None] = mapped_column(String(40))
    run_id: Mapped[str | None] = mapped_column(String(40))
    message_id: Mapped[str | None] = mapped_column(String(40))
    summary: Mapped[dict[str, Any] | None] = mapped_column(JSONB)

    __table_args__ = (
        Index("ix_tool_traces_created", "created_at", "id"),
        Index("ix_tool_traces_work_item", "work_item_id", "created_at", postgresql_where=sa_text("work_item_id IS NOT NULL")),
        Index("ix_tool_traces_token", "token_id", "created_at", postgresql_where=sa_text("token_id IS NOT NULL")),
        Index("ix_tool_traces_conv", "conversation_id", "created_at", postgresql_where=sa_text("conversation_id IS NOT NULL")),
    )


class AgentFollow(Base):
    __tablename__ = "agent_follows"
    __table_args__ = (Index("ix_agent_follows_conversation", "conversation_id", postgresql_where=sa_text("enabled")),)
    token_id: Mapped[str] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"), primary_key=True)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, server_default="true")


class AgentInbox(Base):
    __tablename__ = "agent_inbox"
    __table_args__ = (UniqueConstraint("token_id", "kind", "resource_id"),)
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("inbox"))
    token_id: Mapped[str] = mapped_column(ForeignKey("api_tokens.id", ondelete="CASCADE"))
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(20))
    resource_id: Mapped[str] = mapped_column(String(40))
    message_id: Mapped[str | None] = mapped_column(String(40))
    version: Mapped[int] = mapped_column(BigInteger, default=1)
    seen_version: Mapped[int] = mapped_column(BigInteger, default=0)
    updated_at: Mapped[datetime] = mapped_column(TS, default=_now)
    # Polling observes the wake as a unit, independently of later silent inbox changes.
    wake_at: Mapped[datetime | None] = mapped_column(TS)
    wake_xid: Mapped[int | None] = mapped_column(BigInteger)
    wake_version: Mapped[int | None] = mapped_column(BigInteger)
    wake_message_id: Mapped[str | None] = mapped_column(String(40))


class WorkLink(Base):
    __tablename__ = "work_links"
    __table_args__ = (UniqueConstraint("work_item_id", "source_work_item_id", "kind"),
                      Index("ix_work_links_source", "source_work_item_id"))
    id: Mapped[str] = mapped_column(String(40), primary_key=True, default=lambda: new_id("link"))
    work_item_id: Mapped[str] = mapped_column(ForeignKey("work_items.id", ondelete="CASCADE"))
    source_work_item_id: Mapped[str] = mapped_column(ForeignKey("work_items.id", ondelete="CASCADE"))
    kind: Mapped[str] = mapped_column(String(20))
    source_result_id: Mapped[str | None] = mapped_column(String(40))
    source_result_digest: Mapped[str | None] = mapped_column(String(64))
    created_at: Mapped[datetime] = mapped_column(TS, default=_now)


class BoardCommit(Base):
    """Minimal durable receipt, sufficient to retry after a lost acknowledgement."""

    __tablename__ = "board_commits"
    __table_args__ = (UniqueConstraint("conversation_id", "op_id"),)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    seq: Mapped[int] = mapped_column(BigInteger, primary_key=True)
    op_id: Mapped[str] = mapped_column(String(80))
    author_id: Mapped[int] = mapped_column(Integer)


class BoardElement(Base):
    """Latest value per object. A null value is a versioned deletion, not an unused id."""

    __tablename__ = "board_elements"
    __table_args__ = (Index("ix_board_changes", "conversation_id", "seq"),)
    conversation_id: Mapped[str] = mapped_column(ForeignKey("conversations.id", ondelete="CASCADE"), primary_key=True)
    element_id: Mapped[str] = mapped_column(String(80), primary_key=True)
    seq: Mapped[int] = mapped_column(BigInteger)
    revision: Mapped[str] = mapped_column(String(80))
    value: Mapped[dict[str, Any] | None] = mapped_column(JSONB(none_as_null=True))


CORE_TABLE_NAMES: tuple[str, ...] = tuple(
    t.name for t in Base.metadata.sorted_tables if t.schema == CORE_SCHEMA
)
TENANT_TABLE_NAMES: tuple[str, ...] = tuple(
    t.name for t in Base.metadata.sorted_tables if t.schema is None
)
